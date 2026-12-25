import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The change-aware sample workflow: which job can reach the API key, and
 * whether its required check can pass without a gate that really passed.
 */

const WORKFLOW = fileURLToPath(
  new URL('../../../.github/workflows/autoeval-change-aware-gate.yml.example', import.meta.url),
);
const RESULTS = ['success', 'failure', 'cancelled', 'skipped'];

type Job = {
  needs?: string | string[];
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  steps: { run?: string }[];
};
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };

async function readWorkflow(): Promise<Workflow> {
  return parse(await readFile(WORKFLOW, 'utf8')) as Workflow;
}

function job(workflow: Workflow, name: string): Job {
  const found = workflow.jobs[name];
  if (found === undefined) throw new Error(`The sample workflow has no ${name} job.`);
  return found;
}

/** Git Bash on Windows, because `bash` there can resolve to WSL. */
function findBash(): string | undefined {
  const candidate =
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : '/bin/bash';
  return existsSync(candidate) ? candidate : undefined;
}

describe('change-aware sample workflow', { timeout: 60_000 }, () => {
  it('reads the API key only in the evaluate job, from a GitHub environment', async () => {
    const workflow = await readWorkflow();
    const jobsWithKey = Object.entries(workflow.jobs)
      .filter(([, entry]) => JSON.stringify(entry).includes('secrets.AUTOEVAL_API_KEY'))
      .map(([name]) => name);

    expect(jobsWithKey).toEqual(['evaluate']);
    expect(job(workflow, 'evaluate').environment).toBe(
      "${{ github.event_name == 'push' && 'autoeval-main' || 'autoeval-pull-request' }}",
    );
    expect(job(workflow, 'evaluate').if).toContain("needs.decide.outputs.decision == 'EVALUATE'");
    expect(workflow.permissions).toEqual({});
  });

  it('decides with --decision-only and a read-only token', async () => {
    const decide = job(await readWorkflow(), 'decide');

    expect(decide.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(JSON.stringify(decide)).toContain('--decision-only');
  });

  it('has a release-gate job that always runs after the other two', async () => {
    expect(job(await readWorkflow(), 'release-gate')).toMatchObject({
      needs: ['decide', 'evaluate'],
      if: 'always()',
    });
  });

  const bash = findBash();
  it.runIf(bash !== undefined)('passes release-gate only when the gate really passed', async () => {
    const script = job(await readWorkflow(), 'release-gate').steps[0]?.run ?? '';
    const wrong: string[] = [];
    for (const decide of RESULTS) {
      for (const decision of ['ALLOW', 'EVALUATE', 'BLOCK', '']) {
        for (const evaluate of RESULTS) {
          for (const fromFork of ['true', 'false']) {
            const run = spawnSync(bash ?? 'bash', ['-c', script], {
              encoding: 'utf8',
              env: {
                ...process.env,
                DECIDE_RESULT: decide,
                DECISION: decision,
                REASON_CODE: decision === 'EVALUATE' ? 'CHANGE_NOT_ALLOWED' : '',
                EVALUATE_RESULT: evaluate,
                FROM_FORK: fromFork,
              },
            });
            const shouldPass =
              decide === 'success' &&
              (decision === 'ALLOW' || (decision === 'EVALUATE' && evaluate === 'success'));
            if ((run.status === 0) !== shouldPass) {
              wrong.push(`decide ${decide}, ${decision || 'no decision'}, evaluate ${evaluate}`);
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
