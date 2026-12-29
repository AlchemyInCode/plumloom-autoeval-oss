import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import {
  TestRepository,
  removeTemporaryDirectories,
  temporaryDirectory,
} from './pre-execution-fixtures.js';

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
  steps: { id?: string; name?: string; run?: string; uses?: string }[];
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

function step(workflow: Workflow, jobName: string, stepName: string): { run?: string } {
  const found = job(workflow, jobName).steps.find((entry) => entry.name === stepName);
  if (found === undefined) throw new Error(`The ${jobName} job has no step named ${stepName}.`);
  return found;
}

describe(
  'change-aware sample workflow: events, actions, and the approved commit',
  { timeout: 120_000 },
  () => {
    afterEach(removeTemporaryDirectories);

    it('pins every action to a full commit SHA', async () => {
      const workflow = await readWorkflow();
      const uses = Object.values(workflow.jobs).flatMap((entry) =>
        entry.steps.flatMap((item) => (item.uses === undefined ? [] : [item.uses])),
      );

      expect(uses.length).toBeGreaterThan(0);
      expect(uses.filter((value) => !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(value))).toEqual([]);
    });

    it('installs the CLI only with npm ci from the approved lockfile, in both jobs that run it', async () => {
      const workflow = await readWorkflow();
      for (const name of ['decide', 'evaluate']) {
        const steps = job(workflow, name).steps;
        const exported = steps.findIndex((item) => item.name === 'Export the approved commit');
        const installed = steps.findIndex(
          (item) => item.name === 'Install the CLI from the approved lockfile',
        );
        const install = steps[installed]?.run ?? '';

        expect(exported).toBeGreaterThanOrEqual(0);
        expect(installed).toBeGreaterThan(exported);
        expect(install).toContain('locked="$RUNNER_TEMP/approved/$CLI_LOCKFILE_DIRECTORY"');
        expect(install).toContain('npm ci --ignore-scripts');
        const runsCli = steps.filter((item) => item.run?.includes('"$autoeval" "${arguments[@]}"'));
        expect(runsCli).toHaveLength(1);
        expect(runsCli[0]?.run).toContain(
          'autoeval="$RUNNER_TEMP/autoeval-cli/node_modules/.bin/autoeval"',
        );
      }
      expect(await readFile(WORKFLOW, 'utf8')).not.toMatch(/npm (install|i) (-g|--global)|\bnpx\b/);
    });

    it('runs the same approved-commit step in both jobs', async () => {
      const workflow = await readWorkflow();

      expect(step(workflow, 'evaluate', 'Export the approved commit').run).toBe(
        step(workflow, 'decide', 'Export the approved commit').run,
      );
    });

    const bash = findBash();
    it.runIf(bash !== undefined)(
      'exports main for a push to main or a pull request into main, and rejects every other event',
      async () => {
        // Found by its id, which the step had before it checked the event too.
        const script =
          job(await readWorkflow(), 'decide').steps.find((item) => item.id === 'approved')?.run ??
          '';
        const repository = await TestRepository.create();
        await repository.write('evals/autoeval.suite.yaml', 'workspace: approved\n');
        await repository.write('evals/support.autoeval.json', '{ "approved": true }\n');
        await repository.write('.github/autoeval/package-lock.json', '{}\n');
        // Common in packages, and it must not leave anything out of the export.
        await repository.write('.gitattributes', '/.github export-ignore\n/evals export-ignore\n');
        const main = repository.commit('Approved');
        repository.git(['update-ref', 'refs/remotes/origin/main', main]);
        // A pull request that changes the eval file, merged the way GitHub merges
        // it into refs/pull/<number>/merge.
        repository.git(['checkout', '--quiet', '-b', 'feature']);
        await repository.write('evals/support.autoeval.json', '{ "approved": false }\n');
        repository.commit('Pull request');
        repository.git(['checkout', '--quiet', '--detach', main]);
        repository.git(['merge', '--quiet', '--no-ff', '--no-edit', 'feature']);
        const merge = repository.head();

        const runStep = async (environment: Record<string, string>, checkout: string) => {
          repository.git(['checkout', '--quiet', '--detach', checkout]);
          const runnerTemp = (await temporaryDirectory('autoeval-runner-')).split('\\').join('/');
          const output = join(runnerTemp, 'github-output.txt');
          await writeFile(output, '', 'utf8');
          const result = spawnSync(bash ?? 'bash', ['-c', script], {
            cwd: repository.root,
            encoding: 'utf8',
            env: {
              ...process.env,
              APPROVED_BRANCH: 'main',
              MANIFEST: 'evals/autoeval.suite.yaml',
              RUNNER_TEMP: runnerTemp,
              GITHUB_OUTPUT: output,
              GITHUB_REF: '',
              GITHUB_BASE_REF: '',
              ...environment,
            },
          });
          return { result, runnerTemp, output: await readFile(output, 'utf8') };
        };

        // Each with the commit GitHub checks out for it by default: main for
        // pull_request_target, workflow_dispatch, and schedule.
        const unsupported: [Record<string, string>, string][] = [
          [
            {
              GITHUB_EVENT_NAME: 'pull_request_target',
              GITHUB_REF: 'refs/heads/main',
              GITHUB_BASE_REF: 'main',
            },
            main,
          ],
          [
            {
              GITHUB_EVENT_NAME: 'merge_group',
              GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-7',
            },
            merge,
          ],
          [{ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }, main],
          [{ GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main' }, main],
          [{ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/release' }, main],
          [{ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/main' }, main],
          [
            {
              GITHUB_EVENT_NAME: 'pull_request',
              GITHUB_REF: 'refs/pull/7/merge',
              GITHUB_BASE_REF: 'release',
            },
            merge,
          ],
        ];
        for (const [environment, checkout] of unsupported) {
          const rejected = await runStep(environment, checkout);
          const label = JSON.stringify(environment);
          expect(rejected.result.status, label).not.toBe(0);
          expect(rejected.result.stdout, label).toContain('::error::');
          expect(rejected.output, label).toBe('');
          expect(existsSync(join(rejected.runnerTemp, 'approved')), label).toBe(false);
        }
        const push = await runStep(
          { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
          main,
        );
        expect(push.result.status, push.result.stdout + push.result.stderr).toBe(0);
        expect(push.output).toContain(`commit=${main}`);
        expect(push.output).toContain(
          `manifest=${push.runnerTemp}/approved/evals/autoeval.suite.yaml`,
        );

        const pullRequest = await runStep(
          {
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_REF: 'refs/pull/7/merge',
            GITHUB_BASE_REF: 'main',
          },
          merge,
        );
        expect(
          pullRequest.result.status,
          pullRequest.result.stdout + pullRequest.result.stderr,
        ).toBe(0);
        expect(pullRequest.output).toContain(`commit=${main}`);
        // The approved eval file is main's, not the pull request's.
        expect(
          await readFile(
            join(pullRequest.runnerTemp, 'approved/evals/support.autoeval.json'),
            'utf8',
          ),
        ).toBe('{ "approved": true }\n');
        expect(
          existsSync(join(pullRequest.runnerTemp, 'approved/.github/autoeval/package-lock.json')),
        ).toBe(true);

        expect(
          existsSync(join(push.runnerTemp, 'approved/.github/autoeval/package-lock.json')),
        ).toBe(true);
        expect(existsSync(join(push.runnerTemp, 'approved/evals/support.autoeval.json'))).toBe(
          true,
        );

        const mergeQueue = await runStep({ GITHUB_EVENT_NAME: 'merge_group' }, merge);
        expect(mergeQueue.result.stdout).toContain('Merge queues are not supported');
      },
    );
  },
);

describe('change-aware sample workflow: CLI version floor', { timeout: 60_000 }, () => {
  afterEach(removeTemporaryDirectories);

  const bash = findBash();
  it.runIf(bash !== undefined)(
    'refuses a locked CLI older than the first version with these checks',
    async () => {
      const workflow = await readWorkflow();
      const script = step(workflow, 'decide', 'Check the CLI version').run ?? '';
      expect(step(workflow, 'evaluate', 'Check the CLI version').run).toBe(script);

      const outcomes: Record<string, boolean> = {};
      for (const version of ['0.1.8', '0.1.9', '0.1.10', '0.2.0', '1.0.0']) {
        const runnerTemp = (await temporaryDirectory('autoeval-runner-')).split('\\').join('/');
        const cli = join(runnerTemp, 'autoeval-cli/node_modules/@plumloom/cli');
        await mkdir(cli, { recursive: true });
        await writeFile(join(cli, 'package.json'), JSON.stringify({ version }), 'utf8');
        const result = spawnSync(bash ?? 'bash', ['-c', script], {
          encoding: 'utf8',
          env: {
            ...process.env,
            RUNNER_TEMP: runnerTemp,
            APPROVED_BRANCH: 'main',
            CLI_LOCKFILE_DIRECTORY: '.github/autoeval',
          },
        });
        outcomes[version] = result.status === 0;
      }

      expect(outcomes).toEqual({
        '0.1.8': false,
        '0.1.9': true,
        '0.1.10': true,
        '0.2.0': true,
        '1.0.0': true,
      });
    },
  );
});
