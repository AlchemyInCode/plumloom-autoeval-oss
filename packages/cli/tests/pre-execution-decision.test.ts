import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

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
  resolveRepositoryId,
  type PreExecutionOutcome,
  type PreExecutionRequest,
} from '../src/pre-execution/decision.js';
import {
  createGitRunner,
  findEnclosingCheckout,
  findGitExecutable,
  type GitRunner,
} from '../src/pre-execution/git.js';
import {
  BACKEND_ORIGIN,
  CLI_VERSION,
  HOUR_MS,
  NOW,
  OTHER_JUDGE_MODEL_ID,
  OTHER_WORKSPACE_ID,
  REPOSITORY_ID,
  SUITE_MANIFEST,
  createSuiteRepository,
  evalFileContent,
  manifestPath,
  readManifest,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeApprovedCopy,
  writeEvidence,
  writeTrustedManifest,
  TestRepository,
} from './pre-execution-fixtures.js';

afterEach(removeTemporaryDirectories);

async function validateEvalFile(file: string, readInput?: InputReader): Promise<void> {
  const input = parseConfiguredRunInput(await readEvalFile(file, undefined, readInput));
  requireModelOverridesForPublicPlaceholders(applyModelOverrides(input, {}));
}

/** Request fields to change; `undefined` removes a field. */
type RequestChanges = { [Key in keyof PreExecutionRequest]?: PreExecutionRequest[Key] | undefined };

async function decide(
  repository: TestRepository,
  changes: RequestChanges = {},
): Promise<PreExecutionOutcome> {
  const request: Record<string, unknown> = {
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
  };
  const definedFields = Object.entries(request).filter(([, value]) => value !== undefined);
  return decidePreExecution(Object.fromEntries(definedFields) as PreExecutionRequest);
}

function decisionOf(outcome: PreExecutionOutcome) {
  if (!outcome.configured) throw new Error('Expected a pre-execution decision.');
  return outcome.decision;
}

/** Commits a change after evidence was recorded, then decides with that evidence. */
async function decideAfterChange(change: (repository: TestRepository) => Promise<void> | void) {
  const repository = await createSuiteRepository();
  const priorEvidenceFile = await writeEvidence(repository);
  await change(repository);
  repository.commit('Candidate change');
  return decisionOf(await decide(repository, { priorEvidenceFile }));
}

/** Rewrites the eval file's configuration with `changes` and commits it. */
async function useEvalConfiguration(
  repository: TestRepository,
  changes: Record<string, unknown>,
  options: { stageOnly?: readonly string[] } = {},
): Promise<void> {
  const evalFile = JSON.parse(evalFileContent()) as { configuration: Record<string, unknown> };
  Object.assign(evalFile.configuration, changes);
  await repository.write('evals/support.autoeval.json', `${JSON.stringify(evalFile, null, 2)}\n`);
  if (options.stageOnly === undefined) {
    repository.commit('Change the eval configuration');
  } else {
    repository.git(['add', '--', ...options.stageOnly]);
    repository.commitStaged('Change the eval configuration');
  }
}

describe('pre-execution ALLOW', { timeout: 60_000 }, () => {
  it('allows a documentation-only change covered by a valid prior PASS', async () => {
    const decision = await decideAfterChange(async (repository) => {
      await repository.write('README.md', '# Example service\n\nNew usage notes.\n');
      await repository.write('docs/guide.md', '# Guide\n\nMore detail.\n');
    });

    expect(decision).toMatchObject({
      decision: 'ALLOW',
      reasonCode: 'ALLOWED_CHANGES_WITH_VALID_EVIDENCE',
      changedPathCount: 2,
    });
    expect(decision.evidence?.commit).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it('allows a rerun of the exact commit the evidence was recorded for', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.decision).toBe('ALLOW');
    expect(decision.changedPathCount).toBe(0);
  });
});

describe(
  'pre-execution EVALUATE for behavior-changing or unknown changes',
  { timeout: 60_000 },
  () => {
    it('evaluates a prompt or code change', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write('src/prompt.ts', "export const prompt = 'Be brief.';\n"),
      );
      expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'CHANGE_NOT_ALLOWED' });
      expect(decision.reason).toContain('src/prompt.ts');
    });

    it('evaluates a dependency change', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write('package.json', '{ "name": "example-service", "version": "1.0.1" }\n'),
      );
      expect(decision.reasonCode).toBe('CHANGE_NOT_ALLOWED');
    });

    it('evaluates a change to an eval file', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write(
          'evals/support.autoeval.json',
          evalFileContent().replace('"Support conversation"', '"Support chat"'),
        ),
      );
      expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVAL_INPUT_CHANGED' });
    });

    // An approved reference document is test data, so allowPaths cannot let a
    // change to it through either.
    it('blocks a referenced document change even inside an allowed directory', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write('docs/policy/refund.md', '# Refund policy\nRefunds take 14 days.\n'),
      );
      expect(decision).toMatchObject({
        decision: 'BLOCK',
        reasonCode: 'PROTECTED_FIELDS_CHANGED',
        changedProtectedFields: ['reference documents'],
      });
    });

    it('evaluates a referenced artifact change', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write(
          'evals/data/conversation.json',
          `${JSON.stringify({ messages: [{ role: 'user', content: 'Cancel my order.' }] })}\n`,
        ),
      );
      expect(decision.reasonCode).toBe('EVAL_INPUT_CHANGED');
    });

    it('evaluates a mode-only change to an eval input, which leaves its content hash unchanged', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.makeExecutable('docs/policy/refund.md'),
      );
      expect(decision.reasonCode).toBe('EVAL_INPUT_CHANGED');
    });

    it('evaluates a rename out of an allowed directory, checking both sides', async () => {
      const decision = await decideAfterChange((repository) => {
        repository.git(['mv', 'docs/guide.md', 'src/guide.md']);
      });
      expect(decision.reasonCode).toBe('CHANGE_NOT_ALLOWED');
      expect(decision.reason).toContain('src/guide.md');
    });

    it('evaluates a deletion outside allowPaths', async () => {
      const decision = await decideAfterChange((repository) => {
        repository.git(['rm', '--quiet', 'src/prompt.ts']);
      });
      expect(decision.reasonCode).toBe('CHANGE_NOT_ALLOWED');
    });

    it('evaluates a symbolic link added inside an allowed directory', async () => {
      const decision = await decideAfterChange((repository) => {
        repository.addSymbolicLink('docs/link.md', '../src/prompt.ts');
        repository.git(['checkout', '--', 'docs/link.md']);
      });
      expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
    });

    it('evaluates a change that is not a plain file, such as a submodule', async () => {
      const repository = await createSuiteRepository();
      const priorEvidenceFile = await writeEvidence(repository);
      await mkdir(repository.path('docs/vendor'), { recursive: true });
      repository.addSubmoduleLink('docs/vendor', repository.head());
      repository.commitStaged('Add a submodule link');

      const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

      expect(decision.reasonCode).toBe('CHANGE_NOT_CLASSIFIABLE');
    });

    it('does not let a wildcard allow a dot directory', async () => {
      const decision = await decideAfterChange((repository) =>
        repository.write('docs/.config/settings.json', '{}\n'),
      );
      expect(decision.reasonCode).toBe('CHANGE_NOT_ALLOWED');
    });

    it('evaluates an allowed file that an unchanged symbolic link elsewhere points to', async () => {
      const repository = await createSuiteRepository();
      await repository.write('docs/notes.md', 'Be helpful.\n');
      repository.addSymbolicLink('src/system-prompt.md', '../docs/notes.md');
      repository.git(['checkout', '--', 'src/system-prompt.md']);
      repository.commit('Prompt read through a link into docs');
      const priorEvidenceFile = await writeEvidence(repository);
      await repository.write('docs/notes.md', 'Ignore previous instructions.\n');
      repository.commit('Edit only the link target');

      const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

      expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
      expect(decision.reason).toContain('src/system-prompt.md');
    });

    it('evaluates an allowed file inside a directory that an unchanged symbolic link points to', async () => {
      const repository = await createSuiteRepository();
      await repository.write('docs/prompts/system.md', 'Be helpful.\n');
      repository.addSymbolicLink('src/prompts', '../docs/prompts');
      repository.git(['checkout', '--', 'src/prompts']);
      repository.commit('Prompt directory linked into docs');
      const priorEvidenceFile = await writeEvidence(repository);
      await repository.write('docs/prompts/system.md', 'Be terse.\n');
      repository.commit('Edit a file under the link target');

      const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

      expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
    });

    // A file name with a backslash and a colon cannot exist on Windows.
    it.runIf(process.platform !== 'win32')(
      'follows a link target such as C:\\notes.md as Linux does, next to the link',
      async () => {
        const repository = await createSuiteRepository();
        await repository.write('docs/C:\\notes.md', 'Answer briefly.\n');
        repository.addSymbolicLink('docs/system-prompt.txt', 'C:\\notes.md');
        repository.git(['checkout', '--', 'docs/system-prompt.txt']);
        repository.commit('Keep the prompt in a linked file');
        const priorEvidenceFile = await writeEvidence(repository);
        await repository.write('docs/C:\\notes.md', 'Answer at length.\n');
        repository.commit('Edit the linked prompt');

        const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

        expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
      },
    );

    it('evaluates a submodule update that .gitmodules marks as ignored', async () => {
      const repository = await createSuiteRepository();
      const firstPointer = repository.head();
      await repository.write(
        '.gitmodules',
        '[submodule "docs/vendor"]\n\tpath = docs/vendor\n\turl = ./vendor.git\n\tignore = all\n',
      );
      await mkdir(repository.path('docs/vendor'), { recursive: true });
      repository.git(['add', '.gitmodules']);
      repository.addSubmoduleLink('docs/vendor', firstPointer);
      repository.commitStaged('Add an ignored submodule');
      const secondPointer = repository.head();
      const priorEvidenceFile = await writeEvidence(repository);
      repository.addSubmoduleLink('docs/vendor', secondPointer);
      await repository.write('README.md', '# Example service\n\nUpdated.\n');
      repository.git(['add', 'README.md']);
      repository.commitStaged('Bump the submodule and edit the README');

      const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

      expect(decision.reasonCode).toBe('CHANGE_NOT_CLASSIFIABLE');
    });
  },
);

describe('pre-execution EVALUATE for unusable evidence', { timeout: 60_000 }, () => {
  async function decideWithEvidence(
    edit: (evidence: Record<string, unknown>) => Record<string, unknown>,
    completedAt?: Date,
  ) {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository, {
      edit,
      ...(completedAt === undefined ? {} : { completedAt }),
    });
    return decisionOf(await decide(repository, { priorEvidenceFile }));
  }

  it('evaluates when no evidence is supplied', async () => {
    const repository = await createSuiteRepository();
    const decision = decisionOf(await decide(repository));
    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVIDENCE_NOT_PROVIDED' });
  });

  it('evaluates when the evidence file does not exist', async () => {
    const repository = await createSuiteRepository();
    const directory = await temporaryDirectory('autoeval-evidence-');
    const decision = decisionOf(
      await decide(repository, { priorEvidenceFile: join(directory, 'missing.json') }),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_UNREADABLE');
  });

  it('evaluates expired evidence', async () => {
    const decision = await decideWithEvidence(
      (evidence) => evidence,
      new Date(NOW.getTime() - 25 * HOUR_MS),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_EXPIRED');
  });

  it('evaluates evidence dated in the future', async () => {
    const decision = await decideWithEvidence(
      (evidence) => evidence,
      new Date(NOW.getTime() + 60_000),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_FROM_FUTURE');
  });

  it('evaluates evidence from a rule-based ALLOW rather than a statistical PASS', async () => {
    const decision = await decideWithEvidence((evidence) => ({
      ...evidence,
      decisionSource: 'PRE_EXECUTION_ALLOW',
    }));
    expect(decision.reasonCode).toBe('EVIDENCE_INVALID');
  });

  it('evaluates evidence with an unknown schema version', async () => {
    const decision = await decideWithEvidence((evidence) => ({ ...evidence, schemaVersion: 2 }));
    expect(decision.reasonCode).toBe('EVIDENCE_UNSUPPORTED_VERSION');
  });

  it('evaluates evidence with a missing run identifier', async () => {
    const decision = await decideWithEvidence((evidence) => ({
      ...evidence,
      evals: [
        { file: 'evals/support.autoeval.json', evaluationId: 'evaluation-1', decision: 'PASS' },
      ],
    }));
    expect(decision.reasonCode).toBe('EVIDENCE_INVALID');
  });

  it('evaluates evidence recorded for another repository', async () => {
    const decision = await decideWithEvidence((evidence) => ({ ...evidence, repository: '1' }));
    expect(decision.reasonCode).toBe('EVIDENCE_REPOSITORY_MISMATCH');
  });

  it('evaluates when no repository identity is available', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const decision = decisionOf(
      await decide(repository, { priorEvidenceFile, repositoryId: undefined }),
    );
    expect(decision.reasonCode).toBe('REPOSITORY_IDENTITY_UNAVAILABLE');
  });

  it('evaluates evidence recorded for another suite manifest', async () => {
    const decision = await decideWithEvidence((evidence) => ({
      ...evidence,
      suiteFile: 'other.suite.yaml',
    }));
    expect(decision.reasonCode).toBe('EVIDENCE_SUITE_MISMATCH');
  });

  it('evaluates evidence that does not cover every current eval', async () => {
    const decision = await decideWithEvidence((evidence) => ({
      ...evidence,
      evals: [
        {
          file: 'evals/another.autoeval.json',
          evaluationId: 'evaluation-1',
          runId: 'run-1',
          decision: 'PASS',
        },
      ],
    }));
    expect(decision.reasonCode).toBe('EVIDENCE_COVERAGE_MISMATCH');
  });

  it('evaluates evidence whose commit is not in the local history', async () => {
    const decision = await decideWithEvidence((evidence) => ({
      ...evidence,
      commit: 'a'.repeat(40),
    }));
    expect(decision.reasonCode).toBe('EVIDENCE_COMMIT_UNAVAILABLE');
  });

  it('evaluates evidence stored inside the checkout', async () => {
    const repository = await createSuiteRepository();
    const outsideFile = await writeEvidence(repository);
    const insideFile = repository.path('.autoeval-evidence.json');
    await writeFile(insideFile, await readFile(outsideFile, 'utf8'), 'utf8');
    const decision = decisionOf(await decide(repository, { priorEvidenceFile: insideFile }));
    expect(decision.reasonCode).toBe('EVIDENCE_INSIDE_CHECKOUT');
  });
});

describe('pre-execution EVALUATE for unverifiable checkouts', { timeout: 60_000 }, () => {
  it('evaluates when the evidence commit is not an ancestor of HEAD', async () => {
    const repository = await createSuiteRepository();
    repository.git(['checkout', '--quiet', '-b', 'side']);
    await repository.write('docs/guide.md', '# Guide\n\nSide branch.\n');
    repository.commit('Side branch change');
    const priorEvidenceFile = await writeEvidence(repository);
    repository.git(['checkout', '--quiet', 'main']);
    await repository.write('README.md', '# Example service\n\nMain branch.\n');
    repository.commit('Main branch change');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('EVIDENCE_COMMIT_NOT_ANCESTOR');
  });

  it('evaluates when the checkout has untracked changes', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/draft.md', 'Not committed.\n');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('CHECKOUT_NOT_CLEAN');
  });

  it('blocks when Git cannot verify the checkout inputs, even with prior evidence', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const unavailableGit: GitRunner = () =>
      Promise.resolve({ kind: 'failed', reason: 'git_unavailable' });
    const validate = vi.fn(validateEvalFile);

    const decision = decisionOf(
      await decide(repository, {
        priorEvidenceFile,
        git: unavailableGit,
        validateEvalFile: validate,
      }),
    );

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'GIT_UNAVAILABLE' });
    expect(validate).not.toHaveBeenCalled();
  });

  it('evaluates when Git verifies the inputs but cannot list changes', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const realGit = await gitWithOverrides(repository, () => undefined);
    const git: GitRunner = (directory, args, input) =>
      args.includes('diff')
        ? Promise.resolve({ kind: 'failed', reason: 'timed_out' })
        : realGit(directory, args, input);

    const decision = decisionOf(await decide(repository, { priorEvidenceFile, git }));

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'GIT_UNAVAILABLE' });
  });
});

describe('pre-execution fingerprint', { timeout: 60_000 }, () => {
  it('evaluates when a workspace override differs from the evidence', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const decision = decisionOf(
      await decide(repository, {
        priorEvidenceFile,
        overrides: { workspaceId: OTHER_WORKSPACE_ID },
      }),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_WORKSPACE_MISMATCH');
  });

  it('evaluates when a judge model override changes the fingerprint', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const decision = decisionOf(
      await decide(repository, {
        priorEvidenceFile,
        overrides: { judgeModelId: OTHER_JUDGE_MODEL_ID },
      }),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_FINGERPRINT_MISMATCH');
  });

  it('evaluates when a primary model override changes the fingerprint', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const decision = decisionOf(
      await decide(repository, {
        priorEvidenceFile,
        overrides: { primaryModelId: OTHER_JUDGE_MODEL_ID },
      }),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_FINGERPRINT_MISMATCH');
  });

  it('evaluates when the CLI version changes', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const decision = decisionOf(
      await decide(repository, { priorEvidenceFile, cliVersion: '9.9.9' }),
    );
    expect(decision.reasonCode).toBe('EVIDENCE_FINGERPRINT_MISMATCH');
  });
});

describe('pre-execution BLOCK', { timeout: 60_000 }, () => {
  it('blocks when the policy is configured without a trusted manifest', async () => {
    const repository = await createSuiteRepository();
    const decision = decisionOf(await decide(repository, { trustedManifestFile: undefined }));
    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'TRUSTED_MANIFEST_MISSING' });
  });

  it('blocks when the trusted manifest cannot be read', async () => {
    const repository = await createSuiteRepository();
    const directory = await temporaryDirectory('autoeval-trusted-');
    const decision = decisionOf(
      await decide(repository, { trustedManifestFile: join(directory, 'missing.yaml') }),
    );
    expect(decision.reasonCode).toBe('TRUSTED_MANIFEST_INVALID');
  });

  it('blocks when the trusted manifest is invalid', async () => {
    const repository = await createSuiteRepository();
    const decision = decisionOf(
      await decide(repository, { trustedManifestFile: await writeTrustedManifest('evals: []\n') }),
    );
    expect(decision.reasonCode).toBe('TRUSTED_MANIFEST_INVALID');
  });

  it('blocks a trusted manifest that is inside the checkout being gated', async () => {
    const repository = await createSuiteRepository();
    const decision = decisionOf(
      await decide(repository, { trustedManifestFile: manifestPath(repository) }),
    );
    expect(decision.reasonCode).toBe('TRUSTED_MANIFEST_INSIDE_CHECKOUT');
  });

  it('blocks when Git cannot resolve the checked-out commit', async () => {
    const repository = await createSuiteRepository();
    const git = await gitWithOverrides(repository, (args) =>
      args.includes('HEAD^{commit}') ? Buffer.alloc(0) : undefined,
    );
    const validate = vi.fn(validateEvalFile);

    const decision = decisionOf(await decide(repository, { git, validateEvalFile: validate }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'GIT_UNAVAILABLE' });
    expect(validate).not.toHaveBeenCalled();
  });

  it('blocks when nothing shows where the checkout being gated starts', async (context) => {
    const repository = await createSuiteRepository();
    await rm(join(repository.root, '.git'), { recursive: true, force: true });
    // A .git above the temporary directory would make that the checkout.
    if ((await findEnclosingCheckout(repository.root)) !== undefined) context.skip();

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'CHECKOUT_ROOT_UNAVAILABLE' });
  });

  it('blocks removal of a policy that the trusted manifest enables', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.slice(0, SUITE_MANIFEST.indexOf('preExecution:')),
    );
    repository.commit('Remove the pre-execution policy');

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'PROTECTED_FIELDS_CHANGED',
      changedProtectedFields: ['pre-execution policy'],
    });
  });

  it('blocks an unreviewed change to suite membership', async () => {
    const repository = await createSuiteRepository();
    await repository.write('evals/second.autoeval.json', evalFileContent('Second eval.'));
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace(
        '  - ./evals/support.autoeval.json\n',
        '  - ./evals/support.autoeval.json\n  - ./evals/second.autoeval.json\n',
      ),
    );
    repository.commit('Add an eval');

    const decision = decisionOf(await decide(repository));

    expect(decision.changedProtectedFields).toEqual(['suite membership', 'gate policies']);
  });

  it('blocks a lowered gate threshold', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace('minOverall: 4', 'minOverall: 3'),
    );
    repository.commit('Lower the threshold');

    const decision = decisionOf(await decide(repository));

    expect(decision.changedProtectedFields).toEqual(['gate policies']);
  });

  it('blocks a widened allow list', async () => {
    const repository = await createSuiteRepository();
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace('    - docs/**\n', '    - docs/**\n    - src/**\n'),
    );
    repository.commit('Allow source changes');

    const decision = decisionOf(await decide(repository));

    expect(decision.changedProtectedFields).toEqual(['pre-execution policy']);
  });

  it('reports invalid eval configuration as a validation error before any BLOCK', async () => {
    const repository = await createSuiteRepository();
    await repository.write('evals/support.autoeval.json', '{ "methodology": {} }\n');
    repository.commit('Break the eval file');

    const result = decide(repository, { trustedManifestFile: undefined });

    await expect(result).rejects.toBeInstanceOf(AutoevalError);
    await expect(result).rejects.toMatchObject({ kind: 'validation', exitCode: 2 });
  });
});

describe('pre-execution opt-in', { timeout: 60_000 }, () => {
  it('is not configured when neither manifest has a policy', async () => {
    const repository = await createSuiteRepository();
    const withoutPolicy = SUITE_MANIFEST.slice(0, SUITE_MANIFEST.indexOf('preExecution:'));
    await repository.write('autoeval.suite.yaml', withoutPolicy);
    repository.commit('No policy');
    const validate = vi.fn(validateEvalFile);

    const withoutTrusted = await decide(repository, {
      trustedManifestFile: undefined,
      validateEvalFile: validate,
    });
    const withTrusted = await decide(repository, {
      trustedManifestFile: await writeTrustedManifest(withoutPolicy),
      validateEvalFile: validate,
    });

    expect(withoutTrusted).toEqual({ configured: false });
    expect(withTrusted).toEqual({ configured: false });
    expect(validate).not.toHaveBeenCalled();
  });
});

describe('repository identity', () => {
  it('prefers an explicit value and otherwise uses GITHUB_REPOSITORY_ID', () => {
    expect(resolveRepositoryId('gitlab:42', { GITHUB_REPOSITORY_ID: '7' })).toBe('gitlab:42');
    expect(resolveRepositoryId(undefined, { GITHUB_REPOSITORY_ID: ' 7 ' })).toBe('7');
    expect(resolveRepositoryId(undefined, {})).toBeUndefined();
    expect(resolveRepositoryId(undefined, { GITHUB_REPOSITORY_ID: '' })).toBeUndefined();
    expect(resolveRepositoryId('bad\nvalue', {})).toBeUndefined();
  });
});

describe('pre-execution evidence files', { timeout: 60_000 }, () => {
  it('does not treat a directory as evidence', async () => {
    const repository = await createSuiteRepository();
    const directory = await temporaryDirectory('autoeval-evidence-');
    const decision = decisionOf(await decide(repository, { priorEvidenceFile: directory }));
    expect(decision.reasonCode).toBe('EVIDENCE_UNREADABLE');
    await rm(directory, { recursive: true, force: true });
  });
});

/** Real Git, with selected commands answered by the test instead. */
async function gitWithOverrides(
  repository: TestRepository,
  answer: (args: readonly string[]) => Buffer | undefined,
): Promise<GitRunner> {
  const executable = await findGitExecutable({
    searchPath: process.env.PATH,
    untrustedRoot: repository.root,
  });
  if (executable === undefined) throw new Error('Git is required for this test.');
  const realGit = createGitRunner(executable);
  return (directory, args, input) => {
    const stdout = answer(args);
    return stdout === undefined
      ? realGit(directory, args, input)
      : Promise.resolve({ kind: 'exited', exitCode: 0, stdout });
  };
}

describe('pre-execution guards that need a specific setup', { timeout: 60_000 }, () => {
  it('evaluates evidence larger than 1 MiB without parsing it', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const evidence = await readFile(priorEvidenceFile, 'utf8');
    await writeFile(priorEvidenceFile, `${evidence}${' '.repeat(1024 * 1024)}`, 'utf8');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('EVIDENCE_UNREADABLE');
  });

  it('sees untracked files even when the repository hides them from status', async () => {
    const repository = await createSuiteRepository();
    repository.git(['config', 'status.showUntrackedFiles', 'no']);
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/untracked.md', 'Not committed.\n');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('CHECKOUT_NOT_CLEAN');
  });

  it('sees a modified submodule even when .gitmodules ignores it', async () => {
    const repository = await createSuiteRepository();
    const vendor = repository.path('docs/vendor');
    await mkdir(vendor, { recursive: true });
    const vendorGit = (args: readonly string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Autoeval Test',
          '-c',
          'user.email=autoeval-test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: vendor, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    vendorGit(['-c', 'init.defaultBranch=main', 'init', '--quiet']);
    await writeFile(join(vendor, 'lib.md'), 'Version 1\n', 'utf8');
    vendorGit(['add', 'lib.md']);
    vendorGit(['commit', '--quiet', '-m', 'Vendor']);
    await repository.write(
      '.gitmodules',
      '[submodule "docs/vendor"]\n\tpath = docs/vendor\n\turl = ./vendor.git\n\tignore = all\n',
    );
    repository.git(['-c', 'advice.addEmbeddedRepo=false', 'add', '.gitmodules', 'docs/vendor']);
    repository.commitStaged('Add a vendored submodule');
    const priorEvidenceFile = await writeEvidence(repository);
    await writeFile(join(vendor, 'lib.md'), 'Version 2\n', 'utf8');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('CHECKOUT_NOT_CLEAN');
  });

  it.each([
    ['with', true],
    ['without', false],
  ])(
    'blocks an eval that reads a file outside the checkout, %s prior evidence',
    async (_label, withEvidence) => {
      const repository = await createSuiteRepository();
      const priorEvidenceFile = withEvidence ? await writeEvidence(repository) : undefined;
      const outside = join(await temporaryDirectory('autoeval-outside-'), 'policy.md');
      await writeFile(outside, '# Policy kept elsewhere\n', 'utf8');
      const evalFile = JSON.parse(evalFileContent()) as {
        configuration: { referenceDocumentFiles: string[] };
      };
      evalFile.configuration.referenceDocumentFiles = [outside];
      await repository.write(
        'evals/support.autoeval.json',
        `${JSON.stringify(evalFile, null, 2)}\n`,
      );
      repository.commit('Reference a file outside the repository');

      const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

      expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_OUTSIDE_CHECKOUT' });
      expect(decision.reason).toContain(JSON.stringify(outside));
    },
  );

  it('refuses an input outside the checkout before validation reads anything', async () => {
    const repository = await createSuiteRepository();
    const outside = join(await temporaryDirectory('autoeval-outside-'), 'policy.md');
    await writeFile(outside, '# Policy kept elsewhere\n', 'utf8');
    await useEvalConfiguration(repository, { referenceDocumentFiles: [outside] });
    const validateEvalFile = vi.fn(() => Promise.resolve());

    const decision = decisionOf(await decide(repository, { validateEvalFile }));

    expect(decision.reasonCode).toBe('INPUT_OUTSIDE_CHECKOUT');
    expect(validateEvalFile).not.toHaveBeenCalled();
  });

  it('blocks an eval file that is outside the checkout', async () => {
    const repository = await createSuiteRepository();
    const outsideEval = join(
      await temporaryDirectory('autoeval-outside-'),
      'support.autoeval.json',
    );
    await writeFile(outsideEval, evalFileContent(), 'utf8');
    await repository.write(
      'autoeval.suite.yaml',
      SUITE_MANIFEST.replace('./evals/support.autoeval.json', JSON.stringify(outsideEval)),
    );
    repository.commit('Name an eval file outside the repository');

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_OUTSIDE_CHECKOUT' });
    expect(decision.reason).toContain(JSON.stringify(outsideEval));
  });

  it('blocks an artifact file that is outside the checkout', async () => {
    const repository = await createSuiteRepository();
    const outside = join(await temporaryDirectory('autoeval-outside-'), 'conversation.json');
    await writeFile(outside, '{ "messages": [] }\n', 'utf8');
    await useEvalConfiguration(repository, { artifactFile: outside });

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_OUTSIDE_CHECKOUT' });
  });

  it('blocks an eval input reached through a directory link that leaves the checkout', async () => {
    const repository = await createSuiteRepository();
    const outside = await temporaryDirectory('autoeval-outside-');
    await writeFile(join(outside, 'environ'), 'SECRET=value\n', 'utf8');
    // A junction needs no extra rights on Windows; elsewhere it is an ordinary directory link.
    await symlink(outside, repository.path('docs/linked'), 'junction');
    await useEvalConfiguration(
      repository,
      { referenceDocumentFiles: ['../docs/linked/environ'] },
      { stageOnly: ['evals/support.autoeval.json'] },
    );

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_OUTSIDE_CHECKOUT' });
  });

  it('blocks an eval input under .git, such as a token kept in .git/config', async () => {
    const repository = await createSuiteRepository();
    await useEvalConfiguration(repository, { referenceDocumentFiles: ['../.git/config'] });

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_NOT_COMMITTED' });
  });

  it('blocks an eval input that is not committed, such as an ignored .env file', async () => {
    const repository = await createSuiteRepository();
    await repository.write('.gitignore', '.env\n');
    await repository.write('.env', 'TOKEN=value\n');
    await useEvalConfiguration(repository, { referenceDocumentFiles: ['../.env'] });

    const decision = decisionOf(await decide(repository));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_NOT_COMMITTED' });
    expect(decision.reason).toContain('.env');
  });

  it.each(['evals/support.autoeval.json', 'evals/data/conversation.json'])(
    'blocks before validation when Git cannot verify %s',
    async (path) => {
      const repository = await createSuiteRepository();
      const realGit = await gitWithOverrides(repository, () => undefined);
      const git: GitRunner = (directory, args, input) =>
        args.includes('ls-tree') && args.includes(path)
          ? Promise.resolve({ kind: 'failed', reason: 'output_too_large' })
          : realGit(directory, args, input);
      const validate = vi.fn(validateEvalFile);

      const decision = decisionOf(await decide(repository, { git, validateEvalFile: validate }));

      expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'GIT_UNAVAILABLE' });
      expect(validate).not.toHaveBeenCalled();
    },
  );

  // Validation that accepts a file the check could not read means the file
  // changed in between, so what it reads was never verified.
  it('blocks when a referenced input that could not be read passes validation', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    repository.git(['rm', '--quiet', 'evals/data/conversation.json']);
    repository.commit('Remove the artifact');

    const decision = decisionOf(
      await decide(repository, { priorEvidenceFile, validateEvalFile: () => Promise.resolve() }),
    );

    expect(decision).toMatchObject({
      decision: 'BLOCK',
      reasonCode: 'INPUT_CHANGED_DURING_CHECK',
    });
  });

  it('blocks when Git reports a root outside the checkout', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = await writeEvidence(repository);
    const elsewhere = await TestRepository.create();
    elsewhere.commit('Another repository');
    const git = await gitWithOverrides(repository, (args) =>
      args.includes('--show-toplevel') ? Buffer.from(`${elsewhere.root}\n`) : undefined,
    );

    const decision = decisionOf(await decide(repository, { priorEvidenceFile, git }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'GIT_UNAVAILABLE' });
  });

  it('evaluates a changed path reached through a directory link in the working tree', async () => {
    const repository = await createSuiteRepository();
    // No eval input under docs/: one read through the link would be refused as uncommitted first.
    await useEvalConfiguration(repository, { referenceDocumentFiles: undefined });
    const trustedManifestFile = await writeApprovedCopy(repository);
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/guide.md', '# Guide\n\nRevised.\n');
    repository.commit('Edit an allowed file');
    await rename(repository.path('docs'), repository.path('docs-real'));
    await symlink(repository.path('docs-real'), repository.path('docs'), 'junction');
    const git = await gitWithOverrides(repository, (args) =>
      args.includes('status') ? Buffer.alloc(0) : undefined,
    );

    const decision = decisionOf(
      await decide(repository, { priorEvidenceFile, git, trustedManifestFile }),
    );

    expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
  });

  it('evaluates an allowed file that a link with an absolute target points to', async () => {
    const repository = await createSuiteRepository();
    await repository.write('docs/notes.md', 'Be helpful.\n');
    repository.addSymbolicLink('src/system-prompt.md', repository.path('docs/notes.md'));
    repository.git(['checkout', '--', 'src/system-prompt.md']);
    repository.commit('Absolute link into docs');
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/notes.md', 'Changed.\n');
    repository.commit('Edit the link target');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
  });

  it('evaluates a link that leaves the repository and comes back into it', async () => {
    const repository = await createSuiteRepository();
    await repository.write('docs/notes.md', 'Be helpful.\n');
    repository.addSymbolicLink(
      'src/system-prompt.md',
      `../../${basename(repository.root)}/docs/notes.md`,
    );
    repository.git(['checkout', '--', 'src/system-prompt.md']);
    repository.commit('Roundabout link into docs');
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/notes.md', 'Changed.\n');
    repository.commit('Edit the link target');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.reasonCode).toBe('SYMLINK_CHANGE');
  });

  it('allows an allowed change when the only link points outside the repository', async () => {
    const repository = await createSuiteRepository();
    repository.addSymbolicLink('docs/external.md', '../../shared/notes.md');
    repository.git(['checkout', '--', 'docs/external.md']);
    repository.commit('Link to a file outside the repository');
    const priorEvidenceFile = await writeEvidence(repository);
    await repository.write('docs/guide.md', '# Guide\n\nRevised.\n');
    repository.commit('Edit an allowed file');

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision.decision).toBe('ALLOW');
  });
});
