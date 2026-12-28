import { execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readEvalFile, type InputReader } from '../src/configured-run/file-inputs.js';
import {
  applyModelOverrides,
  parseConfiguredRunInput,
  requireModelOverridesForPublicPlaceholders,
} from '../src/configured-run/validation.js';
import {
  decidePreExecution,
  type PreExecutionOutcome,
  type PreExecutionRequest,
} from '../src/pre-execution/decision.js';
import {
  NODE_FILE_SYSTEM,
  readWithinCheckout,
  type LinkFileSystem,
} from '../src/pre-execution/link-resolution.js';
import { collectSuiteState } from '../src/pre-execution/suite-state.js';
import {
  BACKEND_ORIGIN,
  CLI_VERSION,
  NOW,
  REFUND_POLICY,
  REPOSITORY_ID,
  SUITE_MANIFEST,
  createSuiteRepository,
  evalFileContent,
  manifestPath,
  readManifest,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeTrustedManifest,
  type TestRepository,
} from './pre-execution-fixtures.js';

/**
 * Regression tests for reading eval inputs: the file read is the file the
 * path resolver reached, including absolute paths with links and `..`; only
 * a regular file is read; and once verified, the bytes are not read again.
 */

afterEach(removeTemporaryDirectories);

const onWindows = process.platform === 'win32';
const EVAL_FILE = 'evals/support.autoeval.json';
const REFERENCE = 'docs/policy/refund.md';

async function validateEvalFile(file: string, readInput?: InputReader): Promise<void> {
  const input = parseConfiguredRunInput(await readEvalFile(file, undefined, readInput));
  requireModelOverridesForPublicPlaceholders(applyModelOverrides(input, {}));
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

/** `segments` joined with the platform separator, `..` kept as written. */
function written(...segments: string[]): string {
  return segments.join(sep);
}

/** The real file system, except that `swap` runs once, just after a walk reaches `target`. */
function swappingAfterWalk(target: string, swap: () => Promise<void>): LinkFileSystem {
  let swapped = false;
  return {
    ...NODE_FILE_SYSTEM,
    realpath: async (path) => {
      const canonical = await realpath(path);
      if (!swapped && canonical === target) {
        swapped = true;
        await swap();
      }
      return canonical;
    },
  };
}

/** Puts a new file with the same bytes in place of `path`: same content, another file. */
async function replaceWithCopy(path: string): Promise<void> {
  const copy = `${path}.copy`;
  await writeFile(copy, await readFile(path));
  await rename(copy, path);
}

/**
 * A tree with a directory link: `link` leads to `data/sub`. A junction on
 * Windows needs no privilege; elsewhere this makes a symbolic link.
 */
async function linkedTree(): Promise<string> {
  const root = await temporaryDirectory('autoeval-same-file-');
  await mkdir(join(root, 'data', 'sub', 'inner'), { recursive: true });
  await writeFile(join(root, 'data', 'sub', 'x.json'), 'in the link target');
  await writeFile(join(root, 'data', 'a.json'), 'next to the link target');
  await writeFile(join(root, 'a.json'), 'next to the link');
  await symlink(join(root, 'data', 'sub'), join(root, 'link'), 'junction');
  return root;
}

describe('reading the file the path resolver reached', { timeout: 60_000 }, () => {
  it('reads what an absolute path with a link and `..` leads to', async () => {
    const root = await linkedTree();

    const reading = await readWithinCheckout(root, written(root, 'link', 'inner', '..', 'x.json'));

    expect(reading).toMatchObject({ kind: 'read', repositoryPath: 'data/sub/x.json' });
    expect(reading.kind === 'read' ? reading.content.toString() : '').toBe('in the link target');
  });

  it('applies `..` after the link the way the operating system does', async () => {
    const root = await linkedTree();

    const reading = await readWithinCheckout(root, written(root, 'link', '..', 'a.json'));

    if (onWindows) {
      // Windows, and Node.js there, shorten `..` as text before opening anything.
      expect(reading).toMatchObject({ kind: 'read', repositoryPath: 'a.json' });
      expect(reading.kind === 'read' ? reading.content.toString() : '').toBe('next to the link');
    } else {
      expect(reading).toMatchObject({ kind: 'read', repositoryPath: 'data/a.json' });
      expect(reading.kind === 'read' ? reading.content.toString() : '').toBe(
        'next to the link target',
      );
    }
  });

  it('refuses a directory', async () => {
    const root = await linkedTree();

    expect(await readWithinCheckout(root, join(root, 'data'))).toEqual({
      kind: 'not_regular_file',
      repositoryPath: 'data',
    });
  });

  it.skipIf(onWindows)('refuses a FIFO without waiting for a writer', async () => {
    const root = await linkedTree();
    execFileSync('mkfifo', [join(root, 'data', 'pipe')]);

    expect(await readWithinCheckout(root, join(root, 'data', 'pipe'))).toEqual({
      kind: 'not_regular_file',
      repositoryPath: 'data/pipe',
    });
  });

  it('reports a file replaced after the walk as changed, even with the same bytes', async () => {
    const root = await linkedTree();
    const target = join(root, 'data', 'sub', 'x.json');
    const fileSystem = swappingAfterWalk(target, () => replaceWithCopy(target));

    expect(await readWithinCheckout(root, target, { fileSystem })).toEqual({
      kind: 'changed',
      repositoryPath: 'data/sub/x.json',
    });
  });

  it.skipIf(onWindows)(
    'reports a link put in place of the file after the walk as changed',
    async () => {
      const root = await linkedTree();
      const outside = join(await temporaryDirectory('autoeval-outside-'), 'x.json');
      await writeFile(outside, 'in the link target');
      const target = join(root, 'data', 'sub', 'x.json');
      const fileSystem = swappingAfterWalk(target, async () => {
        await rm(target);
        await symlink(outside, target);
      });

      expect(await readWithinCheckout(root, target, { fileSystem })).toEqual({
        kind: 'changed',
        repositoryPath: 'data/sub/x.json',
      });
    },
  );
});

describe('eval inputs are read once, from the file the check verified', { timeout: 60_000 }, () => {
  it('blocks an input replaced between the walk and the read, even with the committed bytes', async () => {
    const repository = await createSuiteRepository();
    const target = await realpath(repository.path(REFERENCE));
    const fileSystem = swappingAfterWalk(target, () => replaceWithCopy(target));

    const decision = decisionOf(await decide(repository, { fileSystem }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_CHANGED_DURING_CHECK' });
  });

  it('applies `..` in an absolute path the way the system does, out of the checkout or not', async () => {
    const repository = await createSuiteRepository();
    // Shortened as text, the path names this committed file, byte for byte the outside one.
    await repository.write('evals/policy.md', REFUND_POLICY);
    const outside = await temporaryDirectory('autoeval-outside-');
    await mkdir(join(outside, 'sub'));
    await writeFile(join(outside, 'policy.md'), REFUND_POLICY);
    const reference = written(repository.root, 'evals', 'shared', '..', 'policy.md');
    const evalContent = evalFileContent().replace(
      '"../docs/policy/refund.md"',
      JSON.stringify(reference),
    );
    await repository.write(EVAL_FILE, evalContent);
    repository.commit('Reference a policy by an absolute path');
    await symlink(join(outside, 'sub'), repository.path('evals/shared'), 'junction');

    const outcome = await decide(repository, {
      trustedManifestFile: await writeTrustedManifest(
        SUITE_MANIFEST,
        { [EVAL_FILE]: evalContent },
        { 'evals/policy.md': REFUND_POLICY },
      ),
    });

    if (onWindows) {
      // Shortened as text, as Windows opens it: the committed file is what is read.
      expect(decisionOf(outcome)).toMatchObject({ decision: 'EVALUATE' });
      const readInput = outcome.configured ? outcome.readInput : undefined;
      expect((await readInput?.(reference))?.toString()).toBe(REFUND_POLICY);
    } else {
      // Linux and macOS follow `shared` first: `..` is the outside directory.
      expect(decisionOf(outcome)).toMatchObject({
        decision: 'BLOCK',
        reasonCode: 'INPUT_OUTSIDE_CHECKOUT',
      });
    }
  });

  it('serves the file an absolute path with a link and `..` reaches inside the checkout', async () => {
    const repository = await createSuiteRepository();
    await repository.write('evals/data/inner/.keep', '');
    const artifact = written(
      repository.root,
      'evals',
      'captured',
      'inner',
      '..',
      'conversation.json',
    );
    const evalContent = evalFileContent().replace(
      '"./data/conversation.json"',
      JSON.stringify(artifact),
    );
    await repository.write(EVAL_FILE, evalContent);
    repository.commit('Read the conversation through a link');
    await symlink(repository.path('evals/data'), repository.path('evals/captured'), 'junction');

    const outcome = await decide(repository, {
      trustedManifestFile: await writeTrustedManifest(SUITE_MANIFEST, {
        [EVAL_FILE]: evalContent,
      }),
    });

    expect(decisionOf(outcome)).toMatchObject({ decision: 'EVALUATE' });
    const readInput = outcome.configured ? outcome.readInput : undefined;
    expect(readInput).toBeDefined();
    expect((await readInput?.(artifact))?.toString()).toBe(
      await readFile(repository.path('evals/data/conversation.json'), 'utf8'),
    );
  });

  it('gives later reads the verified bytes, not the file as it is now', async () => {
    const repository = await createSuiteRepository();

    const outcome = await decide(repository);
    await writeFile(repository.path(REFERENCE), '# Refund policy\nRefunds take 90 days.\n');

    expect(decisionOf(outcome)).toMatchObject({ decision: 'EVALUATE' });
    const readInput = outcome.configured ? outcome.readInput : undefined;
    expect((await readInput?.(repository.path(REFERENCE)))?.toString()).toBe(REFUND_POLICY);
    await expect(readInput?.(repository.path('docs/guide.md'))).rejects.toThrow('not read now');
  });

  it.skipIf(onWindows)(
    'blocks an input that is a FIFO in the working tree, without waiting',
    async () => {
      const repository = await createSuiteRepository();
      await rm(repository.path(REFERENCE));
      execFileSync('mkfifo', [repository.path(REFERENCE)]);

      const decision = decisionOf(await decide(repository));

      expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'INPUT_NOT_COMMITTED' });
      expect(decision.reason).toContain('is not a regular file');
    },
  );

  it.skipIf(onWindows)('refuses a trusted manifest that is a FIFO, without waiting', async () => {
    const repository = await createSuiteRepository();
    const trustedManifestFile = join(await temporaryDirectory('autoeval-trusted-'), 'suite.yaml');
    execFileSync('mkfifo', [trustedManifestFile]);

    const decision = decisionOf(await decide(repository, { trustedManifestFile }));

    expect(decision).toMatchObject({ decision: 'BLOCK', reasonCode: 'TRUSTED_MANIFEST_INVALID' });
  });

  it.skipIf(onWindows)('refuses an evidence file that is a FIFO, without waiting', async () => {
    const repository = await createSuiteRepository();
    const priorEvidenceFile = join(await temporaryDirectory('autoeval-evidence-'), 'evidence.json');
    execFileSync('mkfifo', [priorEvidenceFile]);

    const decision = decisionOf(await decide(repository, { priorEvidenceFile }));

    expect(decision).toMatchObject({ decision: 'EVALUATE', reasonCode: 'EVIDENCE_UNREADABLE' });
  });

  it.skipIf(onWindows)('fingerprints evidence without waiting on a FIFO', async () => {
    const repository = await createSuiteRepository();
    await rm(repository.path(REFERENCE));
    execFileSync('mkfifo', [repository.path(REFERENCE)]);

    const outcome = await collectSuiteState({
      manifestFile: manifestPath(repository),
      manifest: await readManifest(repository),
      preExecution: undefined,
      overrides: {},
      backendOrigin: BACKEND_ORIGIN,
      cliVersion: CLI_VERSION,
    });

    expect(outcome).toMatchObject({ ok: false, problem: 'input_unreadable' });
  });
});
