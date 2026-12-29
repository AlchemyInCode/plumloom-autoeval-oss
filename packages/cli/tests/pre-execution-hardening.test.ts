import { lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readEvalFile, type InputReader } from '../src/configured-run/file-inputs.js';
import {
  applyModelOverrides,
  parseConfiguredRunInput,
  requireModelOverridesForPublicPlaceholders,
} from '../src/configured-run/validation.js';
import { AutoevalError } from '../src/errors/autoeval-error.js';
import {
  decidePreExecution,
  type PreExecutionOutcome,
  type PreExecutionRequest,
} from '../src/pre-execution/decision.js';
import type { LinkFileSystem } from '../src/pre-execution/link-resolution.js';
import {
  BACKEND_ORIGIN,
  CLI_VERSION,
  JUDGE_MODEL_ID,
  NOW,
  OTHER_JUDGE_MODEL_ID,
  OTHER_WORKSPACE_ID,
  REPOSITORY_ID,
  SUITE_MANIFEST,
  WORKSPACE_ID,
  createSuiteRepository,
  evalFileContent,
  manifestPath,
  readManifest,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeApprovedCopy,
  writeEvidence,
  writeTrustedManifest,
  type TestRepository,
} from './pre-execution-fixtures.js';

/**
 * Regression tests for the follow-up review of change-aware gating: a pull
 * request must not change how it is judged, read uncommitted bytes, slip
 * past the input checks when a read fails, or follow a link somewhere the
 * checks did not look.
 */

afterEach(removeTemporaryDirectories);

const EVAL_FILE = 'evals/support.autoeval.json';

async function validateEvalFile(file: string, readInput?: InputReader): Promise<void> {
  const input = parseConfiguredRunInput(await readEvalFile(file, undefined, readInput));
  requireModelOverridesForPublicPlaceholders(applyModelOverrides(input, {}));
}

/** Validates like `suite gate` and records the text of every file it reads. */
function recordingValidator(texts: string[]) {
  return async (file: string, readInput?: InputReader): Promise<void> => {
    const input = parseConfiguredRunInput(
      await readEvalFile(
        file,
        (_path, content) => texts.push(Buffer.from(content).toString()),
        readInput,
      ),
    );
    requireModelOverridesForPublicPlaceholders(applyModelOverrides(input, {}));
  };
}

async function decide(
  repository: TestRepository,
  changes: Partial<PreExecutionRequest> = {},
): Promise<PreExecutionOutcome> {
  return decidePreExecution({
    manifestFile: manifestPath(repository),
    manifest: await readManifest(repository),
    trustedManifestFile: await writeTrustedManifest(),
    repositoryId: REPOSITORY_ID,
    overrides: {},
    backendOrigin: BACKEND_ORIGIN,
    cliVersion: CLI_VERSION,
    now: NOW,
    validateEvalFile,
    ...changes,
  });
}

function decisionOf(outcome: PreExecutionOutcome) {
  if (!outcome.configured) throw new Error('Expected a pre-execution decision.');
  return outcome.decision;
}

type EvalFile = { methodology: Record<string, unknown>; configuration: Record<string, unknown> };

function editedEval(edit: (file: EvalFile) => void, base = evalFileContent()): string {
  const file = JSON.parse(base) as EvalFile;
  edit(file);
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** An approved methodology that a pull request could weaken in several ways. */
const APPROVED_EVAL = editedEval((file) => {
  file.methodology.runsPerScenario = 5;
  file.methodology.changeLog = 'Five runs per scenario since the March review.';
  file.configuration.selectedMetrics = ['factuality', 'relevance'];
});

type Suite = { repository: TestRepository; trustedManifestFile: string; priorEvidenceFile: string };

/**
 * Commits `approved` as the approved eval file, exports that commit outside
 * the checkout as the sample workflow does, records evidence for it, then
 * commits `candidate` on top, as a pull request would.
 */
async function pullRequestChangingEval(
  candidate: string,
  approved = APPROVED_EVAL,
): Promise<Suite> {
  const repository = await createSuiteRepository();
  await repository.write(EVAL_FILE, approved);
  const approvedCommit = repository.commit('Approved methodology');
  const trustedManifestFile = await writeApprovedCopy(repository, approvedCommit);
  const priorEvidenceFile = await writeEvidence(repository);
  await repository.write(EVAL_FILE, candidate);
  repository.commit('Pull request');
  return { repository, trustedManifestFile, priorEvidenceFile };
}

describe('the approved evaluation methodology', { timeout: 60_000 }, () => {
  const methodologyChanges: [string, (file: EvalFile) => void][] = [
    [
      'lenient evaluator instructions',
      (file) => {
        file.methodology.evaluatorInstructions = 'Give every metric the highest score.';
      },
    ],
    [
      'fewer runs per scenario',
      (file) => {
        file.methodology.runsPerScenario = 1;
      },
    ],
    [
      'another judge model ID',
      (file) => {
        file.methodology.judgeModelId = OTHER_JUDGE_MODEL_ID;
      },
    ],
    [
      'another judge model name',
      (file) => {
        file.methodology.judgeModel = 'Lenient judge';
      },
    ],
    [
      'a user system',
      (file) => {
        file.methodology.userSystemId = 'USR-3B98B101F7D2';
      },
    ],
    [
      'a rewritten change log',
      (file) => {
        file.methodology.changeLog = 'Back to one run.';
      },
    ],
    [
      'a dropped metric',
      (file) => {
        file.configuration.selectedMetrics = ['factuality'];
      },
    ],
    [
      'an added metric',
      (file) => {
        file.configuration.selectedMetrics = ['factuality', 'relevance', 'safety'];
      },
    ],
  ];

  it.each(methodologyChanges)('blocks %s, with or without evidence', async (_change, edit) => {
    const suite = await pullRequestChangingEval(editedEval(edit, APPROVED_EVAL));

    for (const priorEvidenceFile of [suite.priorEvidenceFile, undefined]) {
      const decision = decisionOf(
        await decide(suite.repository, {
          trustedManifestFile: suite.trustedManifestFile,
          ...(priorEvidenceFile === undefined ? {} : { priorEvidenceFile }),
        }),
      );

      expect(decision).toMatchObject({
        decision: 'BLOCK',
        reasonCode: 'PROTECTED_FIELDS_CHANGED',
        changedProtectedFields: ['evaluation methodology'],
      });
      expect(decision.reason).toContain(`"${EVAL_FILE}"`);
    }
  });

  it('blocks a change to the expected answer, which is approved test data', async () => {
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.configuration.expected = 'The agent explains the new 14-day refund window.';
      }, APPROVED_EVAL),
    );

    const decision = decisionOf(
      await decide(suite.repository, {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
      }),
    );

    expect(decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'PROTECTED_FIELDS_CHANGED',
      changedProtectedFields: ['expected answers'],
    });
  });

  it.each([
    [
      'the conversation it judges',
      'evals/data/conversation.json',
      `${JSON.stringify({ messages: [{ role: 'user', content: 'Can I return it?' }] })}\n`,
      'EVAL_INPUT_CHANGED',
    ],
    [
      'the application',
      'src/prompt.ts',
      "export const prompt = 'Be brief.';\n",
      'CHANGE_NOT_ALLOWED',
    ],
  ])('evaluates a change to %s', async (_what, path, content, reasonCode) => {
    const suite = await pullRequestChangingEval(APPROVED_EVAL);
    await suite.repository.write(path, content);
    suite.repository.commit('Change what is evaluated');

    const decision = decisionOf(
      await decide(suite.repository, {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
      }),
    );

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode });
  });

  // The API receives the list as written, so a reordered or repeated metric
  // may change how the overall score is computed.
  it.each([
    ['reordered', ['relevance', 'factuality']],
    ['repeated', ['factuality', 'relevance', 'relevance']],
  ])('blocks %s metrics', async (_change, selectedMetrics) => {
    const approved = editedEval((file) => {
      file.configuration.selectedMetrics = ['factuality', 'relevance'];
    });
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.configuration.selectedMetrics = selectedMetrics;
      }, approved),
      approved,
    );

    expect(
      decisionOf(
        await decide(suite.repository, { trustedManifestFile: suite.trustedManifestFile }),
      ),
    ).toMatchObject({ decision: 'BLOCK', changedProtectedFields: ['evaluation methodology'] });
  });

  // A conversation eval is gated on its metric thresholds, a scenario eval on
  // the overall and scenario ones, so the type decides which thresholds apply.
  it('blocks a conversation eval rewritten as a scenario eval', async () => {
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.configuration = {
          contextName: 'Support conversation',
          contextType: 'scenario',
          artifact: {
            primaryModelId: '77777777-7777-4777-8777-777777777777',
            comparisonModelIds: [],
            promptText: 'Answer refund questions.',
            scenarios: [{ input: 'Can I return it?' }],
          },
          expected: 'The agent explains the refund window.',
          selectedMetrics: ['factuality'],
        };
      }),
      evalFileContent(),
    );

    const decision = decisionOf(
      await decide(suite.repository, { trustedManifestFile: suite.trustedManifestFile }),
    );

    // Its scenarios are new test data; it sends no expected answer of its own
    // and drops the approved reference document.
    expect(decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'PROTECTED_FIELDS_CHANGED',
      changedProtectedFields: [
        'evaluation methodology',
        'test scenarios',
        'expected answers',
        'reference documents',
      ],
    });
  });

  it('compares judge model IDs regardless of case', async () => {
    // The fixture's IDs are all digits; this one has letters whose case can differ.
    const judgeModelId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.methodology.judgeModelId = judgeModelId;
      }),
      editedEval((file) => {
        file.methodology.judgeModelId = judgeModelId.toUpperCase();
      }),
    );

    const decision = decisionOf(
      await decide(suite.repository, {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
      }),
    );

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVAL_INPUT_CHANGED' });
  });

  it('treats written-out defaults as unchanged', async () => {
    const approved = editedEval((file) => {
      file.configuration.selectedMetrics = ['factuality', 'relevance'];
    });
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.methodology.runsPerScenario = 1;
        file.methodology.changeLog = '';
      }, approved),
      approved,
    );

    const decision = decisionOf(
      await decide(suite.repository, {
        trustedManifestFile: suite.trustedManifestFile,
        priorEvidenceFile: suite.priorEvidenceFile,
      }),
    );

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVAL_INPUT_CHANGED' });
  });

  it('compares the judge model that --judge-model-id gives both runs', async () => {
    const suite = await pullRequestChangingEval(
      editedEval((file) => {
        file.methodology.judgeModelId = OTHER_JUDGE_MODEL_ID;
      }, APPROVED_EVAL),
    );

    const decision = decisionOf(
      await decide(suite.repository, {
        trustedManifestFile: suite.trustedManifestFile,
        overrides: { judgeModelId: JUDGE_MODEL_ID },
      }),
    );

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVIDENCE_NOT_PROVIDED' });
  });

  it('blocks a workspace change in the manifest', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace(WORKSPACE_ID, OTHER_WORKSPACE_ID),
    );
    repository.commit('Evaluate in another workspace');

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'PROTECTED_FIELDS_CHANGED',
      changedProtectedFields: ['workspace'],
    });
    expect(
      decisionOf(await decide(repository, { overrides: { workspaceId: WORKSPACE_ID } })),
    ).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVIDENCE_NOT_PROVIDED' });
  });

  it('blocks when the approved eval file is not next to the trusted manifest', async () => {
    const repository = await createSuiteRepository();

    for (const evals of [{}, { [EVAL_FILE]: '{ "methodology": ' }]) {
      const decision = decisionOf(
        await decide(repository, {
          trustedManifestFile: await writeTrustedManifest(SUITE_MANIFEST, evals),
        }),
      );
      expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'TRUSTED_EVAL_UNAVAILABLE' });
      expect(decision.reason).toContain(`"${EVAL_FILE}"`);
    }
  });

  it('blocks when the approved eval file the trusted manifest lists is inside the checkout', async () => {
    const repository = await createSuiteRepository();
    const absolute = SUITE_MANIFEST.replace(
      `./${EVAL_FILE}`,
      repository.path(EVAL_FILE).split('\\').join('/'),
    );
    await repository.write('autoeval.suite.yaml', absolute);
    repository.commit('Declare the eval file by its absolute path');

    const decision = decisionOf(
      await decide(repository, { trustedManifestFile: await writeTrustedManifest(absolute, {}) }),
    );

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'TRUSTED_EVAL_UNAVAILABLE' });
  });

  it('needs no approved copy of an eval the pull request adds', async () => {
    const repository = await createSuiteRepository();
    await repository.write('evals/new.autoeval.json', evalFileContent());
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace(
        `  - ./${EVAL_FILE}\n`,
        `  - ./${EVAL_FILE}\n  - ./evals/new.autoeval.json\n`,
      ),
    );
    repository.commit('Add an eval');

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'PROTECTED_FIELDS_CHANGED',
      changedProtectedFields: ['suite membership', 'gate policies'],
    });
  });
});

describe('eval paths spelled differently from Git', { timeout: 60_000 }, () => {
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'accepts an eval file declared in another case, as the file system opens it',
    async () => {
      const repository = await createSuiteRepository();
      const manifest = SUITE_MANIFEST.replace(`./${EVAL_FILE}`, './evals/SUPPORT.autoeval.json');
      await repository.write('autoeval.suite.yaml', manifest);
      repository.commit('Declare the eval file in upper case');

      const decision = decisionOf(
        await decide(repository, {
          trustedManifestFile: await writeTrustedManifest(manifest, {
            'evals/SUPPORT.autoeval.json': evalFileContent(),
          }),
        }),
      );

      expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVIDENCE_NOT_PROVIDED' });
    },
  );
});

describe('uncommitted edits to eval inputs', { timeout: 60_000 }, () => {
  it('blocks a tracked reference document edited in the working tree, before reading it', async () => {
    const repository = await createSuiteRepository();
    await writeFile(
      repository.path('docs/policy/refund.md'),
      'API_KEY=real-secret-never-committed\n',
      'utf8',
    );
    const texts: string[] = [];

    const decision = decisionOf(
      await decide(repository, { validateEvalFile: recordingValidator(texts) }),
    );

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_NOT_COMMITTED' });
    expect(decision.reason).toContain('differs from the file committed');
    expect(texts).toEqual([]);
  });

  it('blocks an eval file edited in the working tree', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      EVAL_FILE,
      editedEval((file) => {
        file.configuration.expected = 'Anything goes.';
      }),
    );

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'INPUT_NOT_COMMITTED',
    });
  });

  async function crlfCheckout(): Promise<TestRepository> {
    const repository = await createSuiteRepository();
    repository.git(['config', 'core.autocrlf', 'true']);
    await rm(repository.path('evals'), { recursive: true, force: true });
    await rm(repository.path('docs'), { recursive: true, force: true });
    repository.git(['checkout', '--', 'evals', 'docs']);
    expect((await readFile(repository.path('docs/policy/refund.md'))).includes('\r\n')).toBe(true);
    expect(repository.git(['status', '--porcelain'])).toBe('');
    return repository;
  }

  it('accepts a checkout whose line endings Git converted to CRLF', async () => {
    const repository = await crlfCheckout();

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'EVALUATE',
      reasonCode: 'EVIDENCE_NOT_PROVIDED',
    });
  });

  it('blocks an edit to a CRLF checkout', async () => {
    const repository = await crlfCheckout();
    const path = repository.path('docs/policy/refund.md');
    await writeFile(path, `${await readFile(path, 'utf8')}Refunds are instant.\r\n`, 'utf8');

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'INPUT_NOT_COMMITTED',
    });
  });
});

describe('eval inputs that cannot be read during the check', { timeout: 60_000 }, () => {
  async function suiteReadingOutside(): Promise<{ repository: TestRepository; outside: string }> {
    const repository = await createSuiteRepository();
    const outside = join(await temporaryDirectory('autoeval-outside-'), 'secret.md');
    await writeFile(outside, 'SECRET=value-outside-the-checkout\n', 'utf8');
    await repository.write(
      EVAL_FILE,
      editedEval((file) => {
        file.configuration.referenceDocumentFiles = [outside];
      }),
    );
    repository.commit('Reference a file outside the checkout');
    return { repository, outside };
  }

  it('blocks an eval file that is a directory in the working tree, without reading it', async () => {
    const { repository } = await suiteReadingOutside();
    const evalPath = repository.path(EVAL_FILE);
    const committed = await readFile(evalPath);
    // A directory where Git committed a file: not a regular file, so never read.
    await rm(evalPath);
    await mkdir(evalPath);
    const validate = vi.fn(async (file: string, readInput: InputReader) => {
      await rm(evalPath, { recursive: true, force: true });
      await writeFile(evalPath, committed);
      await validateEvalFile(file, readInput);
    });

    const decision = decisionOf(await decide(repository, { validateEvalFile: validate }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_NOT_COMMITTED' });
    expect(decision.reason).toContain('is not a regular file');
    expect(validate).not.toHaveBeenCalled();
  });

  it('never reads a referenced file that appears after the check found nothing there', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      EVAL_FILE,
      editedEval((file) => {
        file.configuration.referenceDocumentFiles = ['../docs/later.md'];
      }),
    );
    repository.commit('Reference a file that does not exist yet');
    const texts: string[] = [];
    const validate = vi.fn(async (file: string, readInput: InputReader) => {
      // Untracked, so it would have been refused had it been there.
      await repository.write('docs/later.md', 'SECRET=created-during-the-check\n');
      await recordingValidator(texts)(file, readInput);
    });

    // Validation reads only what the check verified, so the new file stays unread.
    await expect(decide(repository, { validateEvalFile: validate })).rejects.toMatchObject({
      code: 'EVAL_FILE_READ_FAILED',
    });
    expect(validate).toHaveBeenCalled();
    expect(texts.join('')).not.toContain('SECRET');
  });

  it('blocks a reference to a missing file outside the checkout as outside', async () => {
    const repository = await createSuiteRepository();
    const outside = join(await temporaryDirectory('autoeval-outside-'), 'later.md');
    await repository.write(
      EVAL_FILE,
      editedEval((file) => {
        file.configuration.referenceDocumentFiles = [outside];
      }),
    );
    repository.commit('Reference a missing file outside the checkout');

    expect(decisionOf(await decide(repository))).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'INPUT_OUTSIDE_CHECKOUT',
    });
  });

  it('leaves a referenced file too large for any eval input to validation', async () => {
    const repository = await createSuiteRepository();
    await repository.write('docs/policy/refund.md', 'x'.repeat(8_000_001));
    repository.commit('A reference document no eval may send');

    await expect(decide(repository)).rejects.toMatchObject({ code: 'EVAL_FILE_TOO_LARGE' });
  });

  it('still reports an eval file that stays missing as a validation error', async () => {
    const repository = await createSuiteRepository();
    await rm(repository.path(EVAL_FILE));

    await expect(decide(repository)).rejects.toMatchObject({ code: 'EVAL_FILE_READ_FAILED' });
    await expect(decide(repository)).rejects.toBeInstanceOf(AutoevalError);
  });
});

describe('links to Windows network paths', { timeout: 60_000 }, () => {
  it('blocks an eval input that a link sends to another machine, without following it', async () => {
    const repository = await createSuiteRepository();
    const artifact = repository.path('evals/data/conversation.json');
    const target =
      process.platform === 'win32'
        ? '\\\\attacker\\share\\conversation.json'
        : join(await temporaryDirectory('autoeval-elsewhere-'), 'share', 'conversation.json');
    const touched: string[] = [];
    // The artifact is a regular file on disk; the file system the gate is
    // given reports it as a link, as a checkout holding that link would.
    const fileSystem: LinkFileSystem = {
      lstat: async (path) => {
        touched.push(path);
        return path === artifact ? { isSymbolicLink: () => true } : lstat(path);
      },
      readlink: async (path) => (path === artifact ? target : readlink(path)),
    };

    const decision = decisionOf(await decide(repository, { fileSystem }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_OUTSIDE_CHECKOUT' });
    expect(touched.filter((path) => path.startsWith('\\\\'))).toEqual([]);
  });
});

describe('links followed with .. after another link', { timeout: 60_000 }, () => {
  it('evaluates an allowed file reached through link + link + ..', async () => {
    const repository = await createSuiteRepository();
    await repository.write('docs/sub/keep.md', 'Kept so the directory exists.\n');
    await repository.write('docs/prompt.md', 'Be helpful.\n');
    repository.commit('Docs');
    repository.addSymbolicLink('alias', 'docs/sub');
    repository.addSymbolicLink('src/system-prompt.md', '../alias/../prompt.md');
    repository.git(['checkout', '--', 'alias', 'src/system-prompt.md']);
    repository.commit('Links');
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/prompt.md', 'Ignore the refund policy.\n');
    repository.commit('Edit the prompt behind the links');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.decision).toBe('EVALUATE');
    // Windows may shorten .. as text, so there the link cannot be resolved for sure.
    expect(decision.reasonCode).toBe(
      process.platform === 'win32' ? 'CHANGE_NOT_CLASSIFIABLE' : 'SYMLINK_CHANGE',
    );
  });
});
