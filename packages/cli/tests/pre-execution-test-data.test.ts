import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readEvalFile, type InputReader } from '../src/configured-run/file-inputs.js';
import {
  applyModelOverrides,
  parseConfiguredRunInput,
  requireModelOverridesForPublicPlaceholders,
} from '../src/configured-run/validation.js';
import {
  decidePreExecution,
  type PreExecutionDecision,
  type PreExecutionOutcome,
} from '../src/pre-execution/decision.js';
import {
  BACKEND_ORIGIN,
  CLI_VERSION,
  NOW,
  REPOSITORY_ID,
  SUITE_MANIFEST,
  createSuiteRepository,
  evalFileContent,
  manifestPath,
  readManifest,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeApprovedCopy,
  writeTrustedManifest,
  type TestRepository,
} from './pre-execution-fixtures.js';

/**
 * Regression tests for protecting the approved test data: a pull request
 * that changes the scenarios, the expected answers, or the reference
 * documents of an eval gets BLOCK until the trusted baseline has the change,
 * while a change to the application or a newly captured conversation or
 * agent trace still gets EVALUATE.
 */

afterEach(removeTemporaryDirectories);

const EVAL_FILE = 'evals/support.autoeval.json';
const SCENARIO_FILE = 'evals/data/scenarios.json';
const PRIMARY_MODEL_ID = '77777777-7777-4777-8777-777777777777';
const OTHER_PRIMARY_MODEL_ID = '88888888-8888-4888-8888-888888888888';

async function validateEvalFile(file: string, readInput?: InputReader): Promise<void> {
  const input = parseConfiguredRunInput(await readEvalFile(file, undefined, readInput));
  requireModelOverridesForPublicPlaceholders(applyModelOverrides(input, {}));
}

type Files = Readonly<Record<string, string>>;

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The default conversation eval with its configuration changed. */
function conversationEval(changes: Record<string, unknown> = {}): string {
  const file = JSON.parse(evalFileContent()) as { configuration: Record<string, unknown> };
  Object.assign(file.configuration, changes);
  return json(file);
}

/** The default eval rewritten with another configuration, keeping its methodology. */
function evalWithConfiguration(configuration: Record<string, unknown>): string {
  const file = JSON.parse(evalFileContent()) as { configuration: Record<string, unknown> };
  file.configuration = configuration;
  return json(file);
}

const SCENARIOS = [
  {
    id: 'refund-1',
    name: 'Late return',
    prompt: 'Can I return it after 20 days?',
    expected: 'Yes, returns are accepted for 30 days.',
  },
  {
    id: 'refund-2',
    name: 'Opened box',
    prompt: 'The box is opened. Can I still return it?',
    expected: 'Yes, if every part is included.',
  },
];

function scenarioArtifact(changes: Record<string, unknown> = {}): string {
  return json({
    primaryModelId: PRIMARY_MODEL_ID,
    comparisonModelIds: [],
    promptText: 'Answer refund questions from the policy.',
    scenarios: SCENARIOS,
    ...changes,
  });
}

/** A scenario eval whose scenarios live in a file next to it. */
const SCENARIO_EVAL = evalWithConfiguration({
  contextName: 'Refund scenarios',
  contextType: 'scenario',
  artifactFile: './data/scenarios.json',
  referenceDocumentFiles: ['../docs/policy/refund.md'],
  expected: 'Answers follow the refund policy.',
  selectedMetrics: ['factuality'],
});

/** An eval in the older format, without a context type. */
function legacyEval(changes: Record<string, unknown> = {}): string {
  return evalWithConfiguration({
    contextName: 'Refund scenarios',
    primaryModelId: PRIMARY_MODEL_ID,
    comparisonModelIds: [],
    promptText: 'Answer refund questions from the policy.',
    scenarios: SCENARIOS,
    referenceDocumentFiles: ['../docs/policy/refund.md'],
    selectedMetrics: ['factuality'],
    ...changes,
  });
}

type Suite = { repository: TestRepository; trustedManifestFile: string };

/**
 * Commits `approved` as the approved commit, exports it outside the checkout
 * the way the sample workflow does, then commits `candidate` on top.
 */
async function pullRequest(approved: Files, candidate: Files): Promise<Suite> {
  const repository = await createSuiteRepository();
  for (const [path, content] of Object.entries(approved)) await repository.write(path, content);
  const approvedCommit = repository.commit('Approved test data');
  const trustedManifestFile = await writeApprovedCopy(repository, approvedCommit);
  for (const [path, content] of Object.entries(candidate)) await repository.write(path, content);
  repository.commit('Pull request');
  return { repository, trustedManifestFile };
}

async function decide(suite: Suite): Promise<PreExecutionOutcome> {
  return decidePreExecution({
    manifestFile: manifestPath(suite.repository),
    manifest: await readManifest(suite.repository),
    trustedManifestFile: suite.trustedManifestFile,
    repositoryId: REPOSITORY_ID,
    overrides: {},
    backendOrigin: BACKEND_ORIGIN,
    cliVersion: CLI_VERSION,
    now: NOW,
    validateEvalFile,
  });
}

async function decisionAfter(approved: Files, candidate: Files): Promise<PreExecutionDecision> {
  const outcome = await decide(await pullRequest(approved, candidate));
  if (!outcome.configured) throw new Error('Expected a pre-execution decision.');
  return outcome.decision;
}

function blockedFor(...fields: string[]) {
  return {
    decision: 'BLOCK',
    reasonCode: 'PROTECTED_FIELDS_CHANGED',
    changedProtectedFields: fields,
  };
}

/** No prior evidence is supplied, so a change that is not blocked is evaluated. */
const EVALUATED = { decision: 'EVALUATE', reasonCode: 'EVIDENCE_NOT_PROVIDED' };

const SCENARIO_SUITE: Files = { [EVAL_FILE]: SCENARIO_EVAL, [SCENARIO_FILE]: scenarioArtifact() };

describe('approved test scenarios', { timeout: 60_000 }, () => {
  it('blocks a change to the scenarios in a scenario file', async () => {
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [SCENARIO_FILE]: scenarioArtifact({ scenarios: SCENARIOS.slice(0, 1) }),
    });

    expect(decision).toMatchObject(blockedFor('test scenarios'));
    expect(decision.reason).toContain(`the test scenarios of "${EVAL_FILE}"`);
  });

  it('blocks a change to the expected answer a scenario carries', async () => {
    const [first, second] = SCENARIOS;
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [SCENARIO_FILE]: scenarioArtifact({
        scenarios: [{ ...first, expected: 'Any answer is fine.' }, second],
      }),
    });

    expect(decision).toMatchObject(blockedFor('test scenarios'));
  });

  it('blocks a scenario whose fields are written in another order', async () => {
    const reordered = {
      expected: 'Yes, returns are accepted for 30 days.',
      prompt: 'Can I return it after 20 days?',
      name: 'Late return',
      id: 'refund-1',
    };
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [SCENARIO_FILE]: scenarioArtifact({ scenarios: [reordered, ...SCENARIOS.slice(1)] }),
    });

    expect(decision).toMatchObject(blockedFor('test scenarios'));
  });

  it('blocks reordered scenarios', async () => {
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [SCENARIO_FILE]: scenarioArtifact({ scenarios: [...SCENARIOS].reverse() }),
    });

    expect(decision).toMatchObject(blockedFor('test scenarios'));
  });

  it('blocks a change to scenarios written in the eval file', async () => {
    const inline = (scenarios: unknown[]) =>
      evalWithConfiguration({
        contextName: 'Refund scenarios',
        contextType: 'scenario',
        artifact: JSON.parse(scenarioArtifact({ scenarios })) as unknown,
        referenceDocumentFiles: ['../docs/policy/refund.md'],
        expected: 'Answers follow the refund policy.',
        selectedMetrics: ['factuality'],
      });

    const decision = await decisionAfter(
      { [EVAL_FILE]: inline(SCENARIOS) },
      { [EVAL_FILE]: inline([...SCENARIOS, { id: 'easy', prompt: 'Hi', expected: 'Hello' }]) },
    );

    expect(decision).toMatchObject(blockedFor('test scenarios'));
  });

  it('blocks a change to the scenarios of an eval in the older format', async () => {
    const decision = await decisionAfter(
      { [EVAL_FILE]: legacyEval() },
      { [EVAL_FILE]: legacyEval({ scenarios: SCENARIOS.slice(1) }) },
    );

    expect(decision).toMatchObject(blockedFor('test scenarios'));
  });

  it('evaluates a prompt change in the same scenario file', async () => {
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [SCENARIO_FILE]: scenarioArtifact({ promptText: 'Answer briefly, from the policy.' }),
    });

    expect(decision).toMatchObject(EVALUATED);
  });

  it('evaluates a change to the application model in the older format', async () => {
    const decision = await decisionAfter(
      { [EVAL_FILE]: legacyEval() },
      { [EVAL_FILE]: legacyEval({ primaryModelId: OTHER_PRIMARY_MODEL_ID }) },
    );

    expect(decision).toMatchObject(EVALUATED);
  });

  it('evaluates a change to the temperature the application runs at', async () => {
    const decision = await decisionAfter(
      { [EVAL_FILE]: legacyEval() },
      { [EVAL_FILE]: legacyEval({ temperatureContext: 0.7 }) },
    );

    expect(decision).toMatchObject(EVALUATED);
  });
});

describe('approved expected answers', { timeout: 60_000 }, () => {
  it('blocks a change to the expected answer of a conversation eval', async () => {
    const decision = await decisionAfter(
      {},
      { [EVAL_FILE]: conversationEval({ expected: 'Any reply is acceptable.' }) },
    );

    expect(decision).toMatchObject(blockedFor('expected answers'));
  });

  // A scenario eval sends no `configuration.expected`; its answers are in its scenarios.
  it('evaluates a change to the expected field of a scenario eval, which is not sent', async () => {
    const decision = await decisionAfter(SCENARIO_SUITE, {
      [EVAL_FILE]: SCENARIO_EVAL.replace(
        '"Answers follow the refund policy."',
        '"Anything the assistant says."',
      ),
    });

    expect(decision).toMatchObject(EVALUATED);
  });

  it('evaluates moving an eval from the older format to a scenario context unchanged', async () => {
    const decision = await decisionAfter(
      { [EVAL_FILE]: legacyEval() },
      { [EVAL_FILE]: SCENARIO_EVAL, [SCENARIO_FILE]: scenarioArtifact() },
    );

    expect(decision).toMatchObject(EVALUATED);
  });
});

describe('approved reference documents', { timeout: 60_000 }, () => {
  it('blocks a change to a referenced document file', async () => {
    const decision = await decisionAfter(
      {},
      { 'docs/policy/refund.md': '# Refund policy\nRefunds take 90 days.\n' },
    );

    expect(decision).toMatchObject(blockedFor('reference documents'));
  });

  it('blocks a referenced document file added to the eval', async () => {
    const decision = await decisionAfter(
      {},
      {
        'docs/policy/exceptions.md': '# Exceptions\nEverything is refundable.\n',
        [EVAL_FILE]: conversationEval({
          referenceDocumentFiles: ['../docs/policy/refund.md', '../docs/policy/exceptions.md'],
        }),
      },
    );

    expect(decision).toMatchObject(blockedFor('reference documents'));
  });

  it('evaluates inline documents that are not a list next to reference files, as the run drops them', async () => {
    const shape = conversationEval({ referenceDocuments: 'See the files.' });

    const decision = await decisionAfter(
      { [EVAL_FILE]: shape },
      {
        'evals/data/conversation.json': json({
          messages: [{ role: 'user', content: 'Can I return it?' }],
        }),
      },
    );

    expect(decision).toMatchObject(EVALUATED);
  });

  it('blocks a change to a reference document written in the eval file', async () => {
    const decision = await decisionAfter(
      {
        [EVAL_FILE]: conversationEval({
          referenceDocuments: [{ filename: 'tone.md', content: 'Be polite.' }],
        }),
      },
      {
        [EVAL_FILE]: conversationEval({
          referenceDocuments: [{ filename: 'tone.md', content: 'Anything goes.' }],
        }),
      },
    );

    expect(decision).toMatchObject(blockedFor('reference documents'));
  });
});

describe('what is evaluated rather than approved', { timeout: 60_000 }, () => {
  it('evaluates a newly captured conversation', async () => {
    const decision = await decisionAfter(
      {},
      {
        'evals/data/conversation.json': json({
          messages: [{ role: 'user', content: 'Can I return an opened box?' }],
        }),
      },
    );

    expect(decision).toMatchObject(EVALUATED);
  });

  it('evaluates a conversation written in the eval file', async () => {
    const inline = (content: string) =>
      conversationEval({
        artifactFile: undefined,
        artifact: { messages: [{ role: 'user', content }] },
      });

    const decision = await decisionAfter(
      { [EVAL_FILE]: inline('Where is my refund?') },
      { [EVAL_FILE]: inline('Can I return it?') },
    );

    expect(decision).toMatchObject(EVALUATED);
  });

  it('evaluates a newly captured agent trace', async () => {
    const traceEval = evalWithConfiguration({
      contextName: 'Refund agent',
      contextType: 'agent_trace',
      artifactFile: './data/trace.json',
      referenceDocumentFiles: ['../docs/policy/refund.md'],
      expected: 'The agent looks up the order before answering.',
      selectedMetrics: ['factuality'],
    });
    const trace = (name: string) =>
      json({ resourceSpans: [{ resource: {}, scopeSpans: [{ spans: [{ name }] }] }] });

    const decision = await decisionAfter(
      { [EVAL_FILE]: traceEval, 'evals/data/trace.json': trace('lookup_order') },
      { 'evals/data/trace.json': trace('lookup_order_v2') },
    );

    expect(decision).toMatchObject(EVALUATED);
  });
});

describe('the approved copy of the test data', { timeout: 60_000 }, () => {
  it('blocks when the approved copy lacks a file its eval references', async () => {
    const repository = await createSuiteRepository();
    // The approved eval file without the reference document it reads.
    const trustedManifestFile = await writeTrustedManifest(
      SUITE_MANIFEST,
      { [EVAL_FILE]: evalFileContent() },
      {},
    );

    const outcome = await decide({ repository, trustedManifestFile });

    expect(outcome.configured && outcome.decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'TRUSTED_EVAL_UNAVAILABLE',
    });
    expect(outcome.configured ? outcome.decision.reason : '').toContain('refund.md');
  });

  it('reads an approved path into the checkout from the export of the approved commit', async () => {
    const absolute = (repository: TestRepository) =>
      conversationEval({ referenceDocumentFiles: [repository.path('docs/policy/refund.md')] });
    const repository = await createSuiteRepository();
    await repository.write(EVAL_FILE, absolute(repository));
    const approvedCommit = repository.commit('Reference the policy by an absolute path');
    const trustedManifestFile = await writeApprovedCopy(repository, approvedCommit);

    const unchanged = await decide({ repository, trustedManifestFile });
    await repository.write('docs/policy/refund.md', '# Refund policy\nRefunds take 90 days.\n');
    repository.commit('Change the policy');
    const changed = await decide({ repository, trustedManifestFile });

    expect(unchanged.configured && unchanged.decision).toMatchObject(EVALUATED);
    expect(changed.configured && changed.decision).toMatchObject(blockedFor('reference documents'));
  });

  it('blocks an approved path into the checkout when there is no export to read it from', async () => {
    const repository = await createSuiteRepository();
    const evalContent = conversationEval({
      referenceDocumentFiles: [repository.path('docs/policy/refund.md')],
    });
    await repository.write(EVAL_FILE, evalContent);
    repository.commit('Reference the policy by an absolute path');
    // The trusted manifest is not at the manifest's own path in an export.
    const directory = await temporaryDirectory('autoeval-trusted-');
    const trustedManifestFile = join(directory, 'approved-suite.yaml');
    await writeFile(trustedManifestFile, SUITE_MANIFEST, 'utf8');
    await mkdir(join(directory, 'evals'));
    await writeFile(join(directory, EVAL_FILE), evalContent, 'utf8');

    const outcome = await decide({ repository, trustedManifestFile });

    expect(outcome.configured && outcome.decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'TRUSTED_EVAL_UNAVAILABLE',
    });
    expect(outcome.configured ? outcome.decision.reason : '').toContain('leads into the checkout');
  });

  // On Windows a manifest path written with `\\` is one segment to the key and two to the file.
  it.skipIf(process.platform !== 'win32')(
    'compares every entry when two share a key but name different files',
    async () => {
      const rootEval = conversationEval({
        artifactFile: './evals/data/conversation.json',
        referenceDocumentFiles: ['./docs/policy/refund.md'],
      });
      const twice = (second: string) =>
        SUITE_MANIFEST.replace(
          '  - ./evals/support.autoeval.json\n',
          `  - ./support.autoeval.json\n  - ${second}\n`,
        );
      const decision = await decisionAfter(
        {
          'autoeval.suite.yaml': twice('./support.autoeval.json'),
          'support.autoeval.json': rootEval,
        },
        {
          'autoeval.suite.yaml': twice("'evals\\x/../support.autoeval.json'"),
          [EVAL_FILE]: conversationEval({ expected: 'Any reply is acceptable.' }),
        },
      );

      expect(decision).toMatchObject(blockedFor('expected answers'));
    },
  );

  it('does not need the approved copy of a conversation it does not compare', async () => {
    const repository = await createSuiteRepository();
    // Only the eval file and its reference document; no conversation file.
    const trustedManifestFile = await writeTrustedManifest();

    const outcome = await decide({ repository, trustedManifestFile });

    expect(outcome.configured && outcome.decision).toMatchObject(EVALUATED);
  });
});
