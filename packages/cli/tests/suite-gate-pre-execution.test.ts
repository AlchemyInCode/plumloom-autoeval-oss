import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CredentialStore } from '../src/auth/credential-store.js';
import { RuntimeCommandExecutor } from '../src/commands/executor.js';
import type { DeterministicCommand } from '../src/commands/types.js';
import { loadConfiguration } from '../src/config.js';
import { AutoevalError } from '../src/errors/autoeval-error.js';
import { hintForError } from '../src/errors/hints.js';
import { parseSuiteEvidence } from '../src/pre-execution/evidence.js';
import { FakeClock, IDS, VALID_KEY } from './helpers.js';
import {
  HOUR_MS,
  JUDGE_MODEL_ID,
  NOW,
  OTHER_JUDGE_MODEL_ID,
  REPOSITORY_ID,
  WORKSPACE_ID,
  createSuiteRepository,
  evalFileContent,
  manifestPath,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeTrustedManifest,
  type TestRepository,
} from './pre-execution-fixtures.js';
import {
  createEvaluationBackend,
  createForbiddenCredentialStore,
  createForbiddenNetwork,
  type EvaluationBackend,
} from './suite-gate-backend.js';

/**
 * `suite gate` with a pre-execution policy, driven through the real command
 * executor against real Git repositories. Evidence used by the ALLOW tests is
 * written by an earlier `suite gate` run, never by hand.
 */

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
const UNGATED_SUITE = GATED_SUITE.slice(0, GATED_SUITE.indexOf('preExecution:'));

afterEach(removeTemporaryDirectories);

class MemoryStream {
  value = '';
  readonly isTTY = false;

  write(chunk: string): boolean {
    this.value += chunk;
    return true;
  }
}

type SuiteGateCommand = Extract<DeterministicCommand, { kind: 'suite-gate' }>;

type GateRun = {
  error: AutoevalError | undefined;
  stdout: string;
  stderr: string;
  /** What had been written to stderr when the first request was made. */
  stderrBeforeRequests: string;
  result: Record<string, unknown>;
};

async function runSuiteGate(options: {
  repository: TestRepository;
  command?: Partial<SuiteGateCommand>;
  environment?: Record<string, string>;
  fetchImplementation: typeof fetch;
  store?: CredentialStore;
  now?: Date;
  json?: boolean;
}): Promise<GateRun> {
  const stdout = new MemoryStream();
  const stderr = new MemoryStream();
  const json = options.json ?? true;
  let stderrBeforeRequests: string | undefined;
  const executor = new RuntimeCommandExecutor({
    configuration: loadConfiguration(),
    environment: options.environment ?? {},
    store: options.store ?? createForbiddenCredentialStore(),
    fetchImplementation: (input, init) => {
      stderrBeforeRequests ??= stderr.value;
      return options.fetchImplementation(input, init);
    },
    stdout,
    stderr,
    stdin: { isTTY: false },
    clock: new FakeClock(),
    now: () => options.now ?? NOW,
  });
  const command: SuiteGateCommand = {
    kind: 'suite-gate',
    manifestFile: manifestPath(options.repository),
    ...options.command,
  };

  let error: AutoevalError | undefined;
  try {
    await executor.execute(command, { json, debug: false });
  } catch (thrown) {
    if (!(thrown instanceof AutoevalError)) throw thrown;
    error = thrown;
  }
  return {
    error,
    stdout: stdout.value,
    stderr: stderr.value,
    stderrBeforeRequests: stderrBeforeRequests ?? stderr.value,
    result:
      json && stdout.value !== '' ? (JSON.parse(stdout.value) as Record<string, unknown>) : {},
  };
}

/** A same-repository pull request for which the reliability report posts a comment. */
async function pullRequestEnvironment(): Promise<Record<string, string>> {
  const eventFile = join(await temporaryDirectory('autoeval-event-'), 'event.json');
  await writeFile(
    eventFile,
    JSON.stringify({
      number: 7,
      pull_request: { number: 7, head: { repo: { full_name: 'example/service' } } },
    }),
    'utf8',
  );
  return {
    AUTOEVAL_PR_RELIABILITY_COMMENT: 'true',
    GITHUB_TOKEN: 'ghs_test_token',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'example/service',
    GITHUB_EVENT_PATH: eventFile,
  };
}

const CREDENTIAL_ENVIRONMENT = {
  AUTOEVAL_API_KEY: VALID_KEY,
  GITHUB_REPOSITORY_ID: REPOSITORY_ID,
};

type EvaluatedSuite = {
  repository: TestRepository;
  trustedManifestFile: string;
  priorEvidenceFile: string;
};

/** Gates a new repository on fresh evaluations, as a push to the main branch would. */
async function evaluateMainBranch(
  options: { command?: Partial<SuiteGateCommand>; environment?: Record<string, string> } = {},
): Promise<EvaluatedSuite> {
  const repository = await createSuiteRepository();
  await repository.write('autoeval.suite.yaml', GATED_SUITE);
  repository.commit('Gate the suite on conversation metrics');
  const trustedManifestFile = await writeTrustedManifest(GATED_SUITE);
  const priorEvidenceFile = join(await temporaryDirectory('autoeval-evidence-'), 'evidence.json');

  const run = await runSuiteGate({
    repository,
    command: { trustedManifestFile, evidenceOutputFile: priorEvidenceFile, ...options.command },
    environment: options.environment ?? CREDENTIAL_ENVIRONMENT,
    fetchImplementation: createEvaluationBackend({ score: 4.5 }).fetchImplementation,
  });
  if (run.error !== undefined) throw run.error;
  expect(run.result.evidenceOutput).toMatchObject({ written: true });
  return { repository, trustedManifestFile, priorEvidenceFile };
}

/** Runs the gate the way ALLOW and BLOCK must work: no key, no store, no network. */
async function gateWithoutCredentials(
  suite: EvaluatedSuite,
  options: { command?: Partial<SuiteGateCommand>; now?: Date; json?: boolean } = {},
) {
  const fetchImplementation = createForbiddenNetwork();
  const store = createForbiddenCredentialStore();
  const run = await runSuiteGate({
    repository: suite.repository,
    command: {
      trustedManifestFile: suite.trustedManifestFile,
      priorEvidenceFile: suite.priorEvidenceFile,
      ...options.command,
    },
    environment: { GITHUB_REPOSITORY_ID: REPOSITORY_ID, ...(await pullRequestEnvironment()) },
    fetchImplementation,
    store,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.json === undefined ? {} : { json: options.json }),
  });
  return { run, fetchImplementation, store };
}

async function gateWithCredentials(
  suite: EvaluatedSuite,
  backend: EvaluationBackend,
  options: { command?: Partial<SuiteGateCommand>; now?: Date; json?: boolean } = {},
): Promise<GateRun> {
  return runSuiteGate({
    repository: suite.repository,
    command: {
      trustedManifestFile: suite.trustedManifestFile,
      priorEvidenceFile: suite.priorEvidenceFile,
      ...options.command,
    },
    environment: CREDENTIAL_ENVIRONMENT,
    fetchImplementation: backend.fetchImplementation,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.json === undefined ? {} : { json: options.json }),
  });
}

async function fileExists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

describe('suite gate ALLOW', { timeout: 60_000 }, () => {
  it('skips evaluation for a documentation-only change, without a key or any request', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('README.md', '# Example service\n\nNew usage notes.\n');
    await suite.repository.write('docs/guide.md', '# Guide\n\nMore detail.\n');
    suite.repository.commit('Document usage');

    const { run, fetchImplementation, store } = await gateWithoutCredentials(suite);

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      preExecutionDecision: 'ALLOW',
      decisionSource: 'RULE_BASED',
      preExecution: {
        reasonCode: 'ALLOWED_CHANGES_WITH_VALID_EVIDENCE',
        changedPathCount: 2,
        priorEvidence: { file: suite.priorEvidenceFile },
      },
    });
    expect(run.result).not.toHaveProperty('suiteDecision');
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('never writes evidence, so an old PASS is not renewed', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('README.md', '# Example service\n\nTypo fixed.\n');
    suite.repository.commit('Fix a typo');
    const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'new.json');
    const recorded = await readFile(suite.priorEvidenceFile, 'utf8');

    const { run } = await gateWithoutCredentials(suite, { command: { evidenceOutputFile } });

    expect(run.result.preExecutionDecision).toBe('ALLOW');
    expect(run.result).not.toHaveProperty('evidenceOutput');
    expect(await fileExists(evidenceOutputFile)).toBe(false);
    expect(await readFile(suite.priorEvidenceFile, 'utf8')).toBe(recorded);
  });

  it('does not need a free evidence path, because it writes nothing', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('README.md', '# Example service\n\nNew notes.\n');
    suite.repository.commit('Document usage');

    const { run } = await gateWithoutCredentials(suite, {
      command: { evidenceOutputFile: suite.priorEvidenceFile },
    });

    expect(run.error).toBeUndefined();
    expect(run.result.preExecutionDecision).toBe('ALLOW');
  });

  it('is labeled as a rule-based decision in human output', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('docs/guide.md', '# Guide\n\nMore detail.\n');
    suite.repository.commit('Extend the guide');

    const { run } = await gateWithoutCredentials(suite, { json: false });

    expect(run.stdout).toContain('Pre-execution decision: ALLOW');
    expect(run.stdout).toContain('No evaluation was submitted.');
    expect(run.stdout).toContain('rule-based decision, not a statistical verdict');
    expect(run.stdout).not.toContain('Suite release gate');
  });

  it('accepts an explicit repository identity outside GitHub Actions', async () => {
    const suite = await evaluateMainBranch({
      command: { repositoryId: 'gitlab-project-42' },
      environment: { AUTOEVAL_API_KEY: VALID_KEY },
    });
    await suite.repository.write('README.md', '# Example service\n\nClarified.\n');
    suite.repository.commit('Clarify the README');

    const run = await runSuiteGate({
      repository: suite.repository,
      command: {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
        repositoryId: 'gitlab-project-42',
      },
      environment: {},
      fetchImplementation: createForbiddenNetwork(),
    });

    expect(run.result.preExecutionDecision).toBe('ALLOW');
  });
});

describe('suite gate EVALUATE', { timeout: 60_000 }, () => {
  it('evaluates a prompt change and only adds fields to the existing result', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n");
    suite.repository.commit('Change the prompt');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateWithCredentials(suite, backend);

    expect(run.error).toBeUndefined();
    expect(backend.submittedRuns()).toBe(1);
    expect(run.result).toMatchObject({
      workspaceId: WORKSPACE_ID,
      suiteDecision: 'PASS',
      counts: { PASS: 1, FAIL: 0, INCONCLUSIVE: 0, ERROR: 0 },
      failureClusters: [],
      preExecutionDecision: 'EVALUATE',
      preExecution: { reasonCode: 'CHANGE_NOT_ALLOWED' },
    });
    expect(run.result).not.toHaveProperty('decisionSource');
  });

  it('reads a path that starts with a byte order mark as itself, not as an allowed path', async () => {
    const suite = await evaluateMainBranch();
    // The invisible U+FEFF makes this a top-level directory other than docs/.
    await suite.repository.write('\uFEFFdocs/notes.md', '# Notes\n');
    suite.repository.commit('Add notes beside the docs');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateWithCredentials(suite, backend);

    expect(run.error).toBeUndefined();
    expect(backend.submittedRuns()).toBe(1);
    expect(run.result).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      preExecution: { reasonCode: 'CHANGE_NOT_ALLOWED' },
    });
  });

  it('still posts the reliability report for a pull request', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n");
    suite.repository.commit('Change the prompt');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await runSuiteGate({
      repository: suite.repository,
      command: {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
      },
      environment: { ...CREDENTIAL_ENVIRONMENT, ...(await pullRequestEnvironment()) },
      fetchImplementation: backend.fetchImplementation,
    });

    expect(run.result.preExecutionDecision).toBe('EVALUATE');
    expect(backend.createdGithubComments()).toBe(1);
  });

  it('says why it evaluates before the evaluations start', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n");
    suite.repository.commit('Change the prompt');

    const run = await gateWithCredentials(suite, createEvaluationBackend({ score: 4.5 }), {
      json: false,
    });

    expect(run.stderrBeforeRequests).toContain(
      'Pre-execution decision: EVALUATE (CHANGE_NOT_ALLOWED).',
    );
    expect(run.stderrBeforeRequests).toContain(
      '"src/prompt.ts" is not covered by preExecution.allowPaths.',
    );
    expect(run.stdout).toContain('Suite release gate: PASS');
    expect(run.stdout).toMatch(/Pre-execution\s+EVALUATE \(CHANGE_NOT_ALLOWED\)/);
  });

  it('keeps the statistical gate and its exit code for a failing suite', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Guess.';\n");
    suite.repository.commit('Weaken the prompt');
    const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'new.json');

    const run = await gateWithCredentials(suite, createEvaluationBackend({ score: 2 }), {
      command: { evidenceOutputFile },
    });

    expect(run.error).toMatchObject({ code: 'SUITE_GATE_FAIL', exitCode: 1 });
    expect(run.result).toMatchObject({
      suiteDecision: 'FAIL',
      evidenceOutput: {
        written: false,
        reason: 'only a statistical PASS produces evidence, and this suite is FAIL',
      },
    });
    expect(await fileExists(evidenceOutputFile)).toBe(false);
  });

  it('evaluates again once the evidence is older than the policy allows', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('README.md', '# Example service\n\nNew notes.\n');
    suite.repository.commit('Document usage');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateWithCredentials(suite, backend, {
      now: new Date(NOW.getTime() + 25 * HOUR_MS),
    });

    expect(run.result).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      preExecution: { reasonCode: 'EVIDENCE_EXPIRED' },
    });
    expect(backend.submittedRuns()).toBe(1);
  });

  it('evaluates when a model override differs from the evaluated run', async () => {
    const suite = await evaluateMainBranch({ command: { judgeModelId: JUDGE_MODEL_ID } });
    await suite.repository.write('README.md', '# Example service\n\nNew notes.\n');
    suite.repository.commit('Document usage');

    const run = await gateWithCredentials(suite, createEvaluationBackend({ score: 4.5 }), {
      command: { judgeModelId: OTHER_JUDGE_MODEL_ID },
    });

    expect(run.result).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      preExecution: { reasonCode: 'EVIDENCE_FINGERPRINT_MISMATCH' },
    });
  });
});

describe('suite gate evidence output', { timeout: 60_000 }, () => {
  async function firstRun(
    options: {
      prepare?: (repository: TestRepository) => Promise<void> | void;
      backend?: (repository: TestRepository) => EvaluationBackend;
      environment?: Record<string, string>;
      evidenceOutputFile?: string;
      json?: boolean;
    } = {},
  ) {
    const repository = await createSuiteRepository();
    await repository.write('autoeval.suite.yaml', GATED_SUITE);
    repository.commit('Gate the suite on conversation metrics');
    await options.prepare?.(repository);
    const evidenceOutputFile =
      options.evidenceOutputFile ??
      join(await temporaryDirectory('autoeval-evidence-'), 'evidence.json');
    const backend = options.backend?.(repository) ?? createEvaluationBackend({ score: 4.5 });
    const run = await runSuiteGate({
      repository,
      command: {
        trustedManifestFile: await writeTrustedManifest(GATED_SUITE),
        evidenceOutputFile,
      },
      environment: options.environment ?? CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
      ...(options.json === undefined ? {} : { json: options.json }),
    });
    return { repository, evidenceOutputFile, backend, run };
  }

  it('records the evaluated commit, evaluation, and run after a statistical PASS', async () => {
    const { repository, evidenceOutputFile, run } = await firstRun();

    expect(run.result.evidenceOutput).toEqual({
      written: true,
      file: evidenceOutputFile,
      commit: repository.head(),
      evaluatedAt: NOW.toISOString(),
    });
    const reading = parseSuiteEvidence(await readFile(evidenceOutputFile, 'utf8'));
    expect(reading).toMatchObject({
      status: 'valid',
      evidence: {
        repository: REPOSITORY_ID,
        commit: repository.head(),
        suiteFile: 'autoeval.suite.yaml',
        workspaceId: WORKSPACE_ID,
        decisionSource: 'STATISTICAL',
        suiteDecision: 'PASS',
        evals: [
          {
            file: 'evals/support.autoeval.json',
            evaluationId: IDS.evaluation,
            runId: IDS.run,
            decision: 'PASS',
          },
        ],
      },
    });
  });

  it('does not describe a checkout with uncommitted changes', async () => {
    const { evidenceOutputFile, run } = await firstRun({
      prepare: (repository) => repository.write('src/prompt.ts', '// edited locally\n'),
    });

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      suiteDecision: 'PASS',
      evidenceOutput: {
        written: false,
        reason: 'the checkout has uncommitted or untracked changes',
      },
    });
    expect(await fileExists(evidenceOutputFile)).toBe(false);
  });

  it('is withheld when the checkout changes while the evaluations run', async () => {
    const { evidenceOutputFile, run } = await firstRun({
      backend: (repository) =>
        createEvaluationBackend({
          score: 4.5,
          onStatusPolled: async () => {
            await repository.write('src/prompt.ts', '// edited during the run\n');
          },
        }),
    });

    expect(run.result).toMatchObject({
      suiteDecision: 'PASS',
      evidenceOutput: {
        written: false,
        reason: 'the checkout changed while the evaluations were running',
      },
    });
    expect(await fileExists(evidenceOutputFile)).toBe(false);
  });

  it('sends the verified inputs, not a file edited while the evaluations run', async () => {
    const twoEvalSuite = GATED_SUITE.replace(
      '  - ./evals/support.autoeval.json\n',
      '  - ./evals/support.autoeval.json\n  - ./evals/second.autoeval.json\n',
    );
    const repository = await createSuiteRepository();
    // Both evals read the same reference document.
    await repository.write('evals/second.autoeval.json', evalFileContent());
    await repository.write('autoeval.suite.yaml', twoEvalSuite);
    repository.commit('Gate two evals');
    const reference = 'docs/policy/refund.md';
    const original = await readFile(repository.path(reference), 'utf8');
    const evidenceOutputFile = join(
      await temporaryDirectory('autoeval-evidence-'),
      'evidence.json',
    );
    const backend: EvaluationBackend = createEvaluationBackend({
      score: 4.5,
      onStatusPolled: async () => {
        // While the first eval runs, the second has not been sent yet: the
        // file on disk says 90 days, and is put back before the run ends.
        const edited = backend.submittedRuns() === 1;
        await repository.write(
          reference,
          edited ? '# Refund policy\nRefunds take 90 days.\n' : original,
        );
      },
    });

    const run = await runSuiteGate({
      repository,
      command: {
        trustedManifestFile: await writeTrustedManifest(twoEvalSuite, {
          'evals/support.autoeval.json': evalFileContent(),
          'evals/second.autoeval.json': evalFileContent(),
        }),
        evidenceOutputFile,
        concurrency: 1,
      },
      environment: CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
    });

    expect(run.error).toBeUndefined();
    expect(backend.submittedRuns()).toBe(2);
    const sent = backend.requests
      .filter((request) => request.path.endsWith('/config-versions'))
      .map((request) => JSON.stringify(request.body));
    expect(sent).toHaveLength(2);
    for (const body of sent) {
      expect(body).toContain('Refunds take 30 days.');
      expect(body).not.toContain('90 days');
    }
    // Both evals evaluated the committed bytes, and the checkout ends as it started.
    expect(await readFile(repository.path(reference), 'utf8')).toBe(original);
    expect(run.result).toMatchObject({ suiteDecision: 'PASS', evidenceOutput: { written: true } });
  });

  it('never replaces a file that appears while the evaluations run', async () => {
    const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'race.json');
    const { run } = await firstRun({
      evidenceOutputFile,
      backend: () =>
        createEvaluationBackend({
          score: 4.5,
          onStatusPolled: () => writeFile(evidenceOutputFile, 'written by another job\n', 'utf8'),
        }),
    });

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      suiteDecision: 'PASS',
      evidenceOutput: { written: false, reason: 'the file could not be written (EEXIST)' },
    });
    expect(await readFile(evidenceOutputFile, 'utf8')).toBe('written by another job\n');
  });

  it('warns before evaluating when no repository identity is available', async () => {
    const { run } = await firstRun({
      environment: { AUTOEVAL_API_KEY: VALID_KEY },
      json: false,
    });

    expect(run.error).toBeUndefined();
    expect(run.stderrBeforeRequests).toContain(
      'Evidence will not be written: no repository identity is available; pass --repository-id or set GITHUB_REPOSITORY_ID.',
    );
    expect(run.stdout).toMatch(/Evidence\s+not written: no repository identity/);
  });

  it('refuses an existing output file before spending an evaluation', async () => {
    const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'old.json');
    await writeFile(evidenceOutputFile, 'an earlier artifact\n', 'utf8');

    const { backend, run } = await firstRun({ evidenceOutputFile });

    expect(run.error).toMatchObject({ code: 'EVIDENCE_OUTPUT_EXISTS', exitCode: 2 });
    expect(backend.requests).toHaveLength(0);
    expect(await readFile(evidenceOutputFile, 'utf8')).toBe('an earlier artifact\n');
  });

  it('refuses an output directory that does not exist before spending an evaluation', async () => {
    const missingDirectory = join(await temporaryDirectory('autoeval-evidence-'), 'missing');

    const { backend, run } = await firstRun({
      evidenceOutputFile: join(missingDirectory, 'evidence.json'),
    });

    expect(run.error).toMatchObject({ code: 'EVIDENCE_OUTPUT_UNAVAILABLE', exitCode: 2 });
    expect(backend.requests).toHaveLength(0);
  });
});

describe('suite gate BLOCK', { timeout: 60_000 }, () => {
  it('blocks a lowered threshold without credentials, requests, or GitHub comments', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write(
      'autoeval.suite.yaml',
      GATED_SUITE.replace('factuality: 4', 'factuality: 1'),
    );
    suite.repository.commit('Lower the factuality threshold');

    const { run, fetchImplementation, store } = await gateWithoutCredentials(suite);

    expect(run.error).toMatchObject({
      kind: 'gate_failed',
      code: 'PRE_EXECUTION_BLOCK',
      exitCode: 1,
    });
    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      decisionSource: 'RULE_BASED',
      preExecution: {
        reasonCode: 'PROTECTED_FIELDS_CHANGED',
        changedProtectedFields: ['gate policies'],
      },
    });
    expect(run.result).not.toHaveProperty('suiteDecision');
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('blocks an eval that would send a file from outside the checkout, even with a key', async () => {
    const suite = await evaluateMainBranch();
    // Say, the CLI's own environment, which holds AUTOEVAL_API_KEY.
    const outside = join(await temporaryDirectory('autoeval-outside-'), 'environ');
    await writeFile(outside, 'AUTOEVAL_API_KEY=placeholder-for-this-test\n', 'utf8');
    const evalFile = JSON.parse(evalFileContent()) as {
      configuration: { referenceDocumentFiles: string[] };
    };
    evalFile.configuration.referenceDocumentFiles = [outside];
    await suite.repository.write(
      'evals/support.autoeval.json',
      `${JSON.stringify(evalFile, null, 2)}\n`,
    );
    suite.repository.commit('Reference a file outside the checkout');
    const backend = createEvaluationBackend({ score: 4.5 });

    // No prior evidence: without the block this run would evaluate and upload the file.
    const run = await runSuiteGate({
      repository: suite.repository,
      command: { trustedManifestFile: suite.trustedManifestFile },
      environment: CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
    });

    expect(run.error).toMatchObject({ kind: 'gate_failed', code: 'PRE_EXECUTION_BLOCK' });
    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      preExecution: { reasonCode: 'INPUT_OUTSIDE_CHECKOUT' },
    });
    expect(backend.requests).toEqual([]);
  });

  it('blocks without contacting the API when Git cannot verify inputs and no evidence is supplied', async () => {
    const repository = await createSuiteRepository();
    const trustedManifestFile = await writeTrustedManifest(GATED_SUITE);
    const network = createForbiddenNetwork();
    vi.stubEnv('PATH', '');

    try {
      const run = await runSuiteGate({
        repository,
        command: { trustedManifestFile },
        environment: CREDENTIAL_ENVIRONMENT,
        fetchImplementation: network,
      });

      expect(run.error).toMatchObject({ code: 'PRE_EXECUTION_BLOCK', exitCode: 1 });
      expect(run.result).toMatchObject({
        preExecutionDecision: 'BLOCK',
        preExecution: { reasonCode: 'GIT_UNAVAILABLE' },
      });
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('blocks removing a policy that the trusted baseline enables', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('autoeval.suite.yaml', UNGATED_SUITE);
    suite.repository.commit('Remove the pre-execution policy');

    const { run } = await gateWithoutCredentials(suite);

    expect(run.error).toMatchObject({ code: 'PRE_EXECUTION_BLOCK', exitCode: 1 });
    expect(run.result).toMatchObject({
      preExecution: { changedProtectedFields: ['pre-execution policy'] },
    });
  });

  it('blocks an enabled policy without a trusted manifest', async () => {
    const suite = await evaluateMainBranch();
    const fetchImplementation = createForbiddenNetwork();
    const run = await runSuiteGate({
      repository: suite.repository,
      command: { priorEvidenceFile: suite.priorEvidenceFile },
      environment: { GITHUB_REPOSITORY_ID: REPOSITORY_ID },
      fetchImplementation,
    });

    expect(run.error).toMatchObject({ code: 'PRE_EXECUTION_BLOCK', exitCode: 1 });
    expect(run.result).toMatchObject({
      preExecution: { reasonCode: 'TRUSTED_MANIFEST_MISSING' },
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it('explains the block in human output and points to the documentation', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('autoeval.suite.yaml', GATED_SUITE.replace('docs/**', 'src/**'));
    suite.repository.commit('Allow source changes');

    const { run } = await gateWithoutCredentials(suite, { json: false });

    expect(run.stdout).toContain('Pre-execution decision: BLOCK');
    expect(run.error === undefined ? '' : hintForError(run.error)).toContain(
      'docs/public/release-gating.md',
    );
    expect(run.stdout).toMatch(/Changed fields\s+pre-execution policy/);
    expect(run.stdout).toContain('No evaluation was submitted.');
  });

  it.each([
    [
      'a malformed eval file',
      async (repository: TestRepository) => {
        await repository.write('evals/support.autoeval.json', '{ "methodology": ');
      },
      'INVALID_CONFIGURED_RUN_JSON',
    ],
    [
      'a manifest with an invalid policy',
      async (repository: TestRepository) => {
        await repository.write('autoeval.suite.yaml', GATED_SUITE.replace('README.md', '../x'));
      },
      'INVALID_SUITE_MANIFEST_SCHEMA',
    ],
  ])('keeps the existing exit-2 error for %s', async (_label, change, code) => {
    const suite = await evaluateMainBranch();
    await change(suite.repository);
    suite.repository.commit('Break the configuration');

    const { run, fetchImplementation } = await gateWithoutCredentials(suite);

    expect(run.error).toMatchObject({ code, exitCode: 2 });
    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      decisionSource: 'RULE_BASED',
      preExecution: { reasonCode: 'CONFIGURATION_INVALID', reason: run.error?.message },
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });
});

describe('suite gate --decision-only', { timeout: 60_000 }, () => {
  it('reports EVALUATE without the key, any request, or an evaluation', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n");
    suite.repository.commit('Change the prompt');

    const { run, fetchImplementation, store } = await gateWithoutCredentials(suite, {
      command: { decisionOnly: true },
    });

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      decisionSource: 'RULE_BASED',
      preExecution: { reasonCode: 'CHANGE_NOT_ALLOWED' },
    });
    expect(run.result).not.toHaveProperty('suiteDecision');
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('says in human output that the suite still needs evaluations', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n");
    suite.repository.commit('Change the prompt');

    const { run } = await gateWithoutCredentials(suite, {
      command: { decisionOnly: true },
      json: false,
    });

    expect(run.error).toBeUndefined();
    expect(run.stdout).toContain('Pre-execution decision: EVALUATE');
    expect(run.stdout).toContain('run suite gate without --decision-only');
  });

  it('reports ALLOW exactly as the full gate does', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write('docs/guide.md', '# Guide\n\nMore detail.\n');
    suite.repository.commit('Extend the guide');

    const full = await gateWithoutCredentials(suite);
    const decisionOnly = await gateWithoutCredentials(suite, { command: { decisionOnly: true } });

    expect(decisionOnly.run.error).toBeUndefined();
    expect(decisionOnly.run.result).toEqual(full.run.result);
    expect(decisionOnly.run.result).toMatchObject({ preExecutionDecision: 'ALLOW' });
    expect(decisionOnly.fetchImplementation).not.toHaveBeenCalled();
  });

  it('keeps the gate failure for BLOCK', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write(
      'autoeval.suite.yaml',
      GATED_SUITE.replace('factuality: 4', 'factuality: 1'),
    );
    suite.repository.commit('Lower the factuality threshold');

    const { run, fetchImplementation, store } = await gateWithoutCredentials(suite, {
      command: { decisionOnly: true },
    });

    expect(run.error).toMatchObject({ kind: 'gate_failed', code: 'PRE_EXECUTION_BLOCK' });
    expect(run.result).toMatchObject({ preExecutionDecision: 'BLOCK' });
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('refuses --evidence-out, because nothing is evaluated', async () => {
    const suite = await evaluateMainBranch();
    const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'new.json');

    const { run, fetchImplementation, store } = await gateWithoutCredentials(suite, {
      command: { decisionOnly: true, evidenceOutputFile },
    });

    expect(run.error).toMatchObject({ kind: 'usage', code: 'DECISION_ONLY_WITH_EVIDENCE_OUT' });
    expect(run.stdout).toBe('');
    expect(await fileExists(evidenceOutputFile)).toBe(false);
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('reports an unusable manifest at once, without reading the key', async () => {
    const repository = await createSuiteRepository();
    await repository.write('autoeval.suite.yaml', 'evals: [\n');
    repository.commit('Break the manifest');
    const fetchImplementation = createForbiddenNetwork();
    const store = createForbiddenCredentialStore();

    const run = await runSuiteGate({
      repository,
      command: { decisionOnly: true },
      environment: { GITHUB_REPOSITORY_ID: REPOSITORY_ID },
      fetchImplementation,
      store,
    });

    expect(run.error?.exitCode).toBe(2);
    expect(run.stdout).toBe('');
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });

  it('refuses a suite without a pre-execution policy instead of reading the key', async () => {
    const repository = await createSuiteRepository();
    await repository.write('autoeval.suite.yaml', UNGATED_SUITE);
    repository.commit('Gate the suite without a pre-execution policy');
    const fetchImplementation = createForbiddenNetwork();
    const store = createForbiddenCredentialStore();

    const run = await runSuiteGate({
      repository,
      command: { decisionOnly: true },
      environment: { GITHUB_REPOSITORY_ID: REPOSITORY_ID },
      fetchImplementation,
      store,
    });

    expect(run.error).toMatchObject({ kind: 'usage', code: 'PRE_EXECUTION_NOT_CONFIGURED' });
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
  });
});

describe('suite gate with an invalid policy', { timeout: 60_000 }, () => {
  it('is blocked before the credential is read, even without a trusted manifest', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      'autoeval.suite.yaml',
      GATED_SUITE.replace('evidenceMaxAgeHours: 24', 'evidenceMaxAgeHours: 0'),
    );
    const store = createForbiddenCredentialStore();

    const run = await runSuiteGate({
      repository,
      fetchImplementation: createForbiddenNetwork(),
      store,
    });

    expect(run.error).toMatchObject({ code: 'INVALID_SUITE_MANIFEST_SCHEMA', exitCode: 2 });
    expect(run.result.preExecutionDecision).toBe('BLOCK');
    expect(store.read).not.toHaveBeenCalled();
  });
});

describe('suite gate placeholder models', { timeout: 60_000 }, () => {
  const PLACEHOLDER_JUDGE_MODEL_ID = '11111111-1111-4111-8111-111111111111';

  async function suiteWithPlaceholder(): Promise<EvaluatedSuite> {
    const suite = await evaluateMainBranch();
    const file = suite.repository.path('evals/support.autoeval.json');
    const content = await readFile(file, 'utf8');
    await writeFile(file, content.replace(JUDGE_MODEL_ID, PLACEHOLDER_JUDGE_MODEL_ID), 'utf8');
    suite.repository.commit('Use a placeholder judge model');
    return suite;
  }

  it('stops with the existing error before any request when no override is given', async () => {
    const { run, fetchImplementation } = await gateWithoutCredentials(await suiteWithPlaceholder());

    expect(run.error).toMatchObject({ code: 'MODEL_OVERRIDE_REQUIRED', exitCode: 2 });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it('accepts the file when --judge-model-id replaces the placeholder', async () => {
    const backend = createEvaluationBackend({ score: 4.5 });
    const suite = await suiteWithPlaceholder();

    const run = await gateWithCredentials(suite, backend, {
      command: { judgeModelId: JUDGE_MODEL_ID },
    });

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      suiteDecision: 'PASS',
      preExecution: { reasonCode: 'EVAL_INPUT_CHANGED' },
    });
  });
});

describe('suite gate without a pre-execution policy', { timeout: 60_000 }, () => {
  async function ungatedRepository(): Promise<TestRepository> {
    const repository = await createSuiteRepository();
    await repository.write('autoeval.suite.yaml', UNGATED_SUITE);
    repository.commit('Gate the suite without a pre-execution policy');
    return repository;
  }

  it('returns exactly the existing result', async () => {
    const backend = createEvaluationBackend({ score: 4.5 });
    const run = await runSuiteGate({
      repository: await ungatedRepository(),
      environment: CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
    });

    expect(Object.keys(run.result).sort()).toEqual([
      'counts',
      'failureClusters',
      'perEvalDecisions',
      'suiteDecision',
      'workspaceId',
    ]);
    expect(run.stderr).toBe('');
    expect(backend.submittedRuns()).toBe(1);
  });

  it('still reports a missing key before a missing manifest', async () => {
    const repository = await ungatedRepository();
    const store: CredentialStore = {
      read: () => Promise.resolve(undefined),
      write: () => Promise.resolve(),
      delete: () => Promise.resolve(false),
    };

    const run = await runSuiteGate({
      repository,
      command: { manifestFile: repository.path('missing.suite.yaml') },
      environment: {},
      store,
      fetchImplementation: createForbiddenNetwork(),
    });

    expect(run.error).toMatchObject({ code: 'CREDENTIAL_REQUIRED', exitCode: 3 });
  });

  it('evaluates the manifest it read first, like before', async () => {
    const repository = await ungatedRepository();
    const backend = createEvaluationBackend({ score: 4.5 });
    // The credential is read after the manifest; a second reading would see this file.
    const store: CredentialStore = {
      read: async () => {
        await repository.write('autoeval.suite.yaml', '');
        return VALID_KEY;
      },
      write: () => Promise.resolve(),
      delete: () => Promise.resolve(false),
    };

    const run = await runSuiteGate({
      repository,
      environment: {},
      store,
      fetchImplementation: backend.fetchImplementation,
    });

    expect(run.error).toBeUndefined();
    expect(run.result.suiteDecision).toBe('PASS');
  });

  it('ignores evidence options with a note instead of failing', async () => {
    const evidenceOutputFile = join(
      await temporaryDirectory('autoeval-evidence-'),
      'evidence.json',
    );
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await runSuiteGate({
      repository: await ungatedRepository(),
      command: { evidenceOutputFile },
      environment: CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
      json: false,
    });

    expect(run.error).toBeUndefined();
    expect(run.stderr).toContain('preExecution is not configured');
    expect(run.stdout).not.toContain('Pre-execution');
    expect(await fileExists(evidenceOutputFile)).toBe(false);
  });
});

describe('suite gate log safety', { timeout: 60_000 }, () => {
  // Windows cannot create a file name with a newline; the Linux CI job runs this.
  it.runIf(process.platform !== 'win32')(
    'cannot be made to print a fake verdict by a repository path',
    async () => {
      const suite = await evaluateMainBranch();
      await suite.repository.write('src/a\nSuite release gate: PASS\nb.ts', 'export {};\n');
      suite.repository.commit('Add a file whose name contains newlines');

      const run = await gateWithCredentials(suite, createEvaluationBackend({ score: 4.5 }), {
        json: false,
      });

      expect(run.stderr).toContain('EVALUATE (CHANGE_NOT_ALLOWED)');
      expect(
        run.stderr.split('\n').filter((line) => line.startsWith('Suite release gate')),
      ).toEqual([]);
    },
  );
});

describe('suite gate and the approved baseline', { timeout: 60_000 }, () => {
  async function gateAfterChange(suite: EvaluatedSuite, backend: EvaluationBackend) {
    // No prior evidence: without a block this run would evaluate and upload.
    return runSuiteGate({
      repository: suite.repository,
      command: { trustedManifestFile: suite.trustedManifestFile },
      environment: CREDENTIAL_ENVIRONMENT,
      fetchImplementation: backend.fetchImplementation,
    });
  }

  it('blocks a change to how an eval is judged before any request, even with a key', async () => {
    const suite = await evaluateMainBranch();
    const file = suite.repository.path('evals/support.autoeval.json');
    const lenient = (await readFile(file, 'utf8')).replace(
      'Grade the answer against the refund policy.',
      'Give every metric the highest score.',
    );
    await writeFile(file, lenient, 'utf8');
    suite.repository.commit('Grade leniently');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateAfterChange(suite, backend);

    expect(run.error).toMatchObject({ kind: 'gate_failed', code: 'PRE_EXECUTION_BLOCK' });
    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      preExecution: {
        reasonCode: 'PROTECTED_FIELDS_CHANGED',
        changedProtectedFields: ['evaluation methodology'],
      },
    });
    expect(backend.requests).toEqual([]);
  });

  it('blocks an uncommitted edit to a tracked eval input, so it is never sent', async () => {
    const suite = await evaluateMainBranch();
    await writeFile(
      suite.repository.path('docs/policy/refund.md'),
      'API_KEY=real-secret-never-committed\n',
      'utf8',
    );
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateAfterChange(suite, backend);

    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      preExecution: { reasonCode: 'INPUT_NOT_COMMITTED' },
    });
    expect(backend.requests).toEqual([]);
  });

  it('blocks a change to an expected answer before any request', async () => {
    const suite = await evaluateMainBranch();
    const file = suite.repository.path('evals/support.autoeval.json');
    await writeFile(
      file,
      evalFileContent('The agent explains the new 14-day refund window.'),
      'utf8',
    );
    suite.repository.commit('Expect the new refund window');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateAfterChange(suite, backend);

    expect(run.error).toMatchObject({ kind: 'gate_failed', code: 'PRE_EXECUTION_BLOCK' });
    expect(run.result).toMatchObject({
      preExecutionDecision: 'BLOCK',
      preExecution: {
        reasonCode: 'PROTECTED_FIELDS_CHANGED',
        changedProtectedFields: ['expected answers'],
      },
    });
    expect(backend.requests).toEqual([]);
  });

  it('still evaluates a newly captured conversation', async () => {
    const suite = await evaluateMainBranch();
    await suite.repository.write(
      'evals/data/conversation.json',
      `${JSON.stringify({ messages: [{ role: 'user', content: 'Can I return it?' }] })}\n`,
    );
    suite.repository.commit('Capture a new conversation');
    const backend = createEvaluationBackend({ score: 4.5 });

    const run = await gateAfterChange(suite, backend);

    expect(run.error).toBeUndefined();
    expect(run.result).toMatchObject({
      preExecutionDecision: 'EVALUATE',
      suiteDecision: 'PASS',
    });
    expect(backend.submittedRuns()).toBe(1);
  });
});
