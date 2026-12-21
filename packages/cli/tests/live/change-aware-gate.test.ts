import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { validateCliKey } from '../../src/auth/credentials.js';
import { RuntimeCommandExecutor } from '../../src/commands/executor.js';
import { loadConfiguration } from '../../src/config.js';
import { AutoevalError } from '../../src/errors/autoeval-error.js';
import { parseSuiteEvidence } from '../../src/pre-execution/evidence.js';
import { createApiActionContext } from '../../src/runtime/action-context.js';
import {
  TestRepository,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeTrustedManifest,
} from '../pre-execution-fixtures.js';
import { createForbiddenCredentialStore, createForbiddenNetwork } from '../suite-gate-backend.js';

/**
 * Submits one real conversation evaluation, records its PASS, and then proves
 * that a documentation-only commit reuses it: ALLOW, with no key available and
 * no request made. The eval is a public example and the threshold is the lowest
 * score, because the judge's opinion is not what this test is about.
 */

const apiKey = process.env.AUTOEVAL_API_KEY?.trim() ?? '';
const workspaceId = process.env.AUTOEVAL_LIVE_WORKSPACE_ID?.trim() ?? '';
const judgeModelId = process.env.AUTOEVAL_LIVE_JUDGE_MODEL_ID?.trim() ?? '';
const LIVE_TIMEOUT_MS = 15 * 60_000;
const EXAMPLE_EVAL = new URL(
  '../../../../examples/evals/conversation-success.json',
  import.meta.url,
);
const REPOSITORY_IDENTITY = { GITHUB_REPOSITORY_ID: 'autoeval-live-smoke' };

class MemoryStream {
  value = '';
  readonly isTTY = false;

  write(chunk: string): boolean {
    this.value += chunk;
    return true;
  }
}

/** An eval file names its judge by display name as well as by ID, so the real name is looked up. */
async function judgeDisplayName(): Promise<string> {
  const { api } = createApiActionContext({
    configuration: loadConfiguration(),
    apiKey: validateCliKey(apiKey),
  });
  const judge = (await api.getModels()).find((model) => model.id === judgeModelId);
  if (judge === undefined) {
    throw new Error('AUTOEVAL_LIVE_JUDGE_MODEL_ID is not a model enabled for this account.');
  }
  return judge.displayName;
}

async function createLiveSuite(): Promise<{ repository: TestRepository; manifest: string }> {
  const manifest = `workspace: ${workspaceId}
gate:
  metrics:
    factuality: 1
evals:
  - ./booking-change.autoeval.json
preExecution:
  allowPaths:
    - README.md
    - docs/**
  evidenceMaxAgeHours: 1
`;
  const example = JSON.parse(await readFile(EXAMPLE_EVAL, 'utf8')) as {
    methodology: Record<string, unknown>;
  };
  const judgeModel = await judgeDisplayName();
  const evalFile = {
    ...example,
    methodology: { ...example.methodology, judgeModel, judgeModelId },
  };
  const repository = await TestRepository.create();
  await repository.write('autoeval.suite.yaml', manifest);
  await repository.write('README.md', '# Live smoke suite\n');
  await repository.write('booking-change.autoeval.json', `${JSON.stringify(evalFile, null, 2)}\n`);
  repository.commit('Live smoke suite');
  return { repository, manifest };
}

type GateOutcome = { error: AutoevalError | undefined; result: Record<string, unknown> };

/** What the gate did, one line per step, so that a failed run shows the API's reason. */
function describeOutcome({ error, result }: GateOutcome): string[] {
  const { preExecutionDecision, preExecution, perEvalDecisions, evidenceOutput } = result as {
    preExecutionDecision: string;
    preExecution?: { reason: string };
    perEvalDecisions?: readonly { decision: string; reason: string }[];
    evidenceOutput?: { written: boolean; reason: string };
  };
  return [
    ...(preExecution === undefined ? [] : [`${preExecutionDecision}: ${preExecution.reason}`]),
    ...(perEvalDecisions ?? []).map(({ decision, reason }) => `${decision}: ${reason}`),
    ...(evidenceOutput?.written === false ? [`No evidence: ${evidenceOutput.reason}`] : []),
    ...(error === undefined ? [] : [`${error.code}: ${error.message}`]),
  ];
}

async function gate(
  input: Parameters<RuntimeCommandExecutor['execute']>[0],
  environment: Record<string, string>,
  fetchImplementation: typeof fetch,
): Promise<GateOutcome> {
  const stdout = new MemoryStream();
  const executor = new RuntimeCommandExecutor({
    configuration: loadConfiguration(),
    environment,
    // The environment is the only credential source here; nothing is read from or saved to a store.
    store: createForbiddenCredentialStore(),
    fetchImplementation,
    stdout,
    stderr: new MemoryStream(),
    stdin: { isTTY: false },
  });
  let error: AutoevalError | undefined;
  try {
    await executor.execute(input, { json: true, debug: false });
  } catch (thrown) {
    if (!(thrown instanceof AutoevalError)) throw thrown;
    error = thrown;
  }
  return {
    error,
    result: stdout.value === '' ? {} : (JSON.parse(stdout.value) as Record<string, unknown>),
  };
}

afterEach(removeTemporaryDirectories);

describe.runIf(apiKey !== '' && workspaceId !== '' && judgeModelId !== '')(
  'change-aware suite gate against the live API',
  () => {
    it(
      'allows a documentation-only change without submitting a fresh evaluation',
      async () => {
        const { repository, manifest } = await createLiveSuite();
        const manifestFile = repository.path('autoeval.suite.yaml');
        const trustedManifestFile = await writeTrustedManifest(manifest);
        const evidenceFile = join(await temporaryDirectory('autoeval-live-evidence-'), 'pass.json');

        const requests: string[] = [];
        const evaluated = await gate(
          {
            kind: 'suite-gate',
            manifestFile,
            trustedManifestFile,
            evidenceOutputFile: evidenceFile,
          },
          { AUTOEVAL_API_KEY: validateCliKey(apiKey), ...REPOSITORY_IDENTITY },
          (request, init) => {
            const url = new URL(request instanceof Request ? request.url : request);
            requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
            return fetch(request, init);
          },
        );
        expect(describeOutcome(evaluated)).toEqual([
          expect.stringMatching(/^EVALUATE: /u),
          expect.stringMatching(/^PASS: /u),
        ]);
        expect(evaluated.result).toMatchObject({
          suiteDecision: 'PASS',
          evidenceOutput: { written: true },
        });
        expect(requests.filter((entry) => /^POST .*\/runs$/u.test(entry))).toHaveLength(1);
        const evidence = parseSuiteEvidence(await readFile(evidenceFile, 'utf8'));
        expect(evidence).toMatchObject({
          status: 'valid',
          evidence: { commit: repository.head(), workspaceId },
        });

        await repository.write('README.md', '# Live smoke suite\n\nDocumentation only.\n');
        repository.commit('Document the live smoke suite');
        const network = createForbiddenNetwork();
        const allowed = await gate(
          {
            kind: 'suite-gate',
            manifestFile,
            trustedManifestFile,
            priorEvidenceFile: evidenceFile,
          },
          REPOSITORY_IDENTITY,
          network,
        );

        expect(describeOutcome(allowed)).toEqual([expect.stringMatching(/^ALLOW: /u)]);
        expect(allowed.result).toMatchObject({
          decisionSource: 'RULE_BASED',
          preExecution: { changedPathCount: 1 },
        });
        expect(network).not.toHaveBeenCalled();
      },
      LIVE_TIMEOUT_MS,
    );
  },
);
