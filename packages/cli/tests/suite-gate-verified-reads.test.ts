import type * as FsPromises from 'node:fs/promises';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RuntimeCommandExecutor } from '../src/commands/executor.js';
import { loadConfiguration } from '../src/config.js';
import { FakeClock, VALID_KEY } from './helpers.js';
import {
  NOW,
  REPOSITORY_ID,
  WORKSPACE_ID,
  createSuiteRepository,
  manifestPath,
  removeTemporaryDirectories,
  writeTrustedManifest,
} from './pre-execution-fixtures.js';
import { createEvaluationBackend, createForbiddenCredentialStore } from './suite-gate-backend.js';

/**
 * `suite gate` through the real command executor, with every `readFile` call
 * recorded. The pre-execution check reads each eval input once, through a
 * handle it checked; validation and the evaluations then use those bytes, so
 * nothing reads an eval input from disk again.
 */

const { pathsRead } = vi.hoisted(() => ({ pathsRead: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const readFile = (...args: Parameters<typeof actual.readFile>) => {
    const [path] = args;
    if (typeof path === 'string') pathsRead.push(path);
    else if (path instanceof URL) pathsRead.push(fileURLToPath(path));
    return actual.readFile(...args);
  };
  return { ...actual, readFile };
});

afterEach(removeTemporaryDirectories);

const GATED_SUITE = `workspace: ${WORKSPACE_ID}
gate:
  metrics:
    factuality: 4
evals:
  - ./evals/support.autoeval.json
preExecution:
  allowPaths:
    - README.md
    - docs/**
  evidenceMaxAgeHours: 24
`;

class MemoryStream {
  value = '';
  readonly isTTY = false;

  write(chunk: string): boolean {
    this.value += chunk;
    return true;
  }
}

describe('a gated run after the pre-execution check', { timeout: 60_000 }, () => {
  it('reads no eval input from disk again: validation and the upload use the verified bytes', async () => {
    const repository = await createSuiteRepository();
    await repository.write('autoeval.suite.yaml', GATED_SUITE);
    repository.commit('Gate the suite on conversation metrics');
    const inputs = await Promise.all(
      ['evals/support.autoeval.json', 'evals/data/conversation.json', 'docs/policy/refund.md'].map(
        (path) => realpath(repository.path(path)),
      ),
    );
    const trustedManifestFile = await writeTrustedManifest(GATED_SUITE);
    const backend = createEvaluationBackend({ score: 4.5 });
    const stdout = new MemoryStream();
    const executor = new RuntimeCommandExecutor({
      configuration: loadConfiguration(),
      environment: { AUTOEVAL_API_KEY: VALID_KEY, GITHUB_REPOSITORY_ID: REPOSITORY_ID },
      store: createForbiddenCredentialStore(),
      fetchImplementation: backend.fetchImplementation,
      stdout,
      stderr: new MemoryStream(),
      stdin: { isTTY: false },
      clock: new FakeClock(),
      now: () => NOW,
    });
    pathsRead.length = 0;

    await executor.execute(
      { kind: 'suite-gate', manifestFile: manifestPath(repository), trustedManifestFile },
      { json: true, debug: false },
    );

    expect(JSON.parse(stdout.value)).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      suiteDecision: 'PASS',
    });
    expect(backend.submittedRuns()).toBe(1);
    const read = await Promise.all(pathsRead.map((path) => realpath(path).catch(() => path)));
    expect(read.filter((path) => inputs.includes(path))).toEqual([]);
  });
});
