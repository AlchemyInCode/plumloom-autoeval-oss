import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  GIT_FIXED_OPTIONS,
  GitRepository,
  createGitRunner,
  findEnclosingCheckout,
  findGitExecutable,
  gitEnvironment,
  openGitRepository,
  parseBlobBatch,
  parseRawDiff,
  parseTreeListing,
  type GitRunResult,
  type GitRunner,
} from '../src/pre-execution/git.js';
import {
  TestRepository,
  removeTemporaryDirectories,
  temporaryDirectory,
} from './pre-execution-fixtures.js';

afterEach(removeTemporaryDirectories);

const COMMIT_A = '1'.repeat(40);
const COMMIT_B = '2'.repeat(40);

function fixedRunner(result: GitRunResult, calls: (readonly string[])[] = []): GitRunner {
  return (_directory, args) => {
    calls.push(args);
    return Promise.resolve(result);
  };
}

describe('raw diff parsing', () => {
  it('reads NUL-separated entries, including paths with spaces and newlines', () => {
    const output = Buffer.from(
      `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0docs/a guide.md\0:000000 100644 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0odd\nname.md\0`,
    );
    expect(parseRawDiff(output)).toEqual([
      { status: 'M', sourceMode: '100644', destinationMode: '100644', path: 'docs/a guide.md' },
      { status: 'A', sourceMode: '000000', destinationMode: '100644', path: 'odd\nname.md' },
    ]);
  });

  it('refuses output it cannot read safely', () => {
    expect(parseRawDiff(Buffer.from(':100644 100644 a b M\0'))).toBeUndefined();
    expect(parseRawDiff(Buffer.from('not a header\0path\0'))).toBeUndefined();
    expect(
      parseRawDiff(
        Buffer.concat([Buffer.from(':100644 100644 a b M\0docs/'), Buffer.from([0xff, 0])]),
      ),
    ).toBeUndefined();
  });

  it('reads an empty diff as no changes', () => {
    expect(parseRawDiff(Buffer.alloc(0))).toEqual([]);
  });

  it('keeps a leading byte order mark, so a path is never read as a different one', () => {
    const output = Buffer.from(
      `:000000 100644 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0\uFEFFdocs/notes.md\0`,
    );
    expect(parseRawDiff(output)).toEqual([
      { status: 'A', sourceMode: '000000', destinationMode: '100644', path: '\uFEFFdocs/notes.md' },
    ]);
  });
});

describe('Git failures fall back to unknown', () => {
  it('treats a missing Git executable as no repository', async () => {
    const directory = await temporaryDirectory('autoeval-git-');
    expect(
      await openGitRepository(
        directory,
        fixedRunner({ kind: 'failed', reason: 'git_unavailable' }),
      ),
    ).toBeUndefined();
  });

  it('reports an oversized diff as unclassifiable and a timeout as unavailable', async () => {
    const oversized = new GitRepository(
      '/repo',
      fixedRunner({ kind: 'failed', reason: 'output_too_large' }),
    );
    const timedOut = new GitRepository(
      '/repo',
      fixedRunner({ kind: 'failed', reason: 'timed_out' }),
    );

    expect((await oversized.listChanges(COMMIT_A, COMMIT_B)).kind).toBe('unclassifiable');
    expect((await timedOut.listChanges(COMMIT_A, COMMIT_B)).kind).toBe('unavailable');
    expect(await timedOut.isAncestor(COMMIT_A, COMMIT_B)).toBeUndefined();
    expect(await timedOut.isWorkingTreeClean()).toBeUndefined();
  });

  it('never passes a value that is not a full commit ID to Git', async () => {
    const calls: (readonly string[])[] = [];
    const repository = new GitRepository(
      '/repo',
      fixedRunner({ kind: 'exited', exitCode: 0, stdout: Buffer.alloc(0) }, calls),
    );

    expect(await repository.hasCommit('--output=/tmp/x')).toBe(false);
    expect(await repository.isAncestor('HEAD~1', COMMIT_B)).toBeUndefined();
    expect((await repository.listChanges(COMMIT_A, 'main')).kind).toBe('unavailable');
    expect(calls).toEqual([]);
  });

  it('disables external diff drivers and textconv filters', async () => {
    const calls: (readonly string[])[] = [];
    const repository = new GitRepository(
      '/repo',
      fixedRunner({ kind: 'exited', exitCode: 0, stdout: Buffer.alloc(0) }, calls),
    );
    await repository.listChanges(COMMIT_A, COMMIT_B);
    expect(calls[0]).toEqual(
      expect.arrayContaining(['--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']),
    );
  });
});

describe('Git repository reads', { timeout: 60_000 }, () => {
  async function repositoryWithHistory() {
    const test = await TestRepository.create();
    await test.write('docs/guide.md', '# Guide\n');
    await test.write('src/app.ts', 'export {};\n');
    const first = test.commit('First');
    test.git(['mv', 'docs/guide.md', 'docs/manual.md']);
    await test.write('src/app.ts', 'export const changed = true;\n');
    const second = test.commit('Second');
    const repository = await openGitRepository(test.root);
    if (repository === undefined) throw new Error('Git repository not found');
    return { test, repository, first, second };
  }

  it('lists both sides of a rename and every modified file', async () => {
    const { repository, first, second } = await repositoryWithHistory();
    const listing = await repository.listChanges(first, second);

    expect(listing.kind).toBe('changes');
    if (listing.kind !== 'changes') return;
    expect(listing.changes.map((change) => `${change.status} ${change.path}`).sort()).toEqual([
      'A docs/manual.md',
      'D docs/guide.md',
      'M src/app.ts',
    ]);
  });

  it('answers ancestry, commit presence, and cleanliness', async () => {
    const { test, repository, first, second } = await repositoryWithHistory();

    expect(await repository.headCommit()).toBe(second);
    expect(await repository.isAncestor(first, second)).toBe(true);
    expect(await repository.isAncestor(second, first)).toBe(false);
    expect(await repository.hasCommit(first)).toBe(true);
    expect(await repository.hasCommit('f'.repeat(40))).toBe(false);
    expect(await repository.isWorkingTreeClean()).toBe(true);

    await test.write('notes.txt', 'untracked\n');
    expect(await repository.isWorkingTreeClean()).toBe(false);
  });

  it('finds no repository outside Git', async () => {
    const directory = await temporaryDirectory('autoeval-not-git-');
    expect(await openGitRepository(directory)).toBeUndefined();
  });

  it('treats a repository root that Git reports in invalid UTF-8 as no repository', async () => {
    const parent = await temporaryDirectory('autoeval-root-');
    // Lossy decoding would turn the 0xFF byte into U+FFFD and find this directory.
    await mkdir(join(parent, 'root\uFFFD'));
    const runner = fixedRunner({
      kind: 'exited',
      exitCode: 0,
      stdout: Buffer.concat([Buffer.from(join(parent, 'root')), Buffer.from([0xff, 0x0a])]),
    });
    expect(await openGitRepository(parent, runner)).toBeUndefined();
  });

  it('says which paths are regular files in a commit, and nothing else', async () => {
    const test = await TestRepository.create();
    await test.write('docs/a.md', 'a\n');
    test.git(['add', 'docs/a.md']);
    test.addSymbolicLink('docs/link', 'a.md');
    // commitStaged, because `git add -A` would drop the link that is only in the index.
    const head = test.commitStaged('First');
    expect(test.git(['ls-tree', '-r', '--name-only', head])).toContain('docs/link');
    await test.write('docs/untracked.md', 'untracked\n');
    const repository = await openGitRepository(test.root);

    expect(
      await repository?.committedFiles(head, [
        'docs/a.md',
        'docs/link',
        'docs/untracked.md',
        'docs/missing.md',
      ]),
    ).toEqual(new Set(['docs/a.md']));
  });
});

describe('tree listing and blob parsing', () => {
  it('reads ls-tree records and cat-file batches', () => {
    const blob = 'b'.repeat(40);
    expect(
      parseTreeListing(
        Buffer.from(
          `120000 blob ${blob}\tsrc/link\x00100644 blob ${'c'.repeat(40)}\tdocs/a b.md\x00`,
        ),
      ),
    ).toEqual([
      { mode: '120000', objectId: blob, path: 'src/link' },
      { mode: '100644', objectId: 'c'.repeat(40), path: 'docs/a b.md' },
    ]);
    expect(parseBlobBatch(Buffer.from(`${blob} blob 7\n../docs\n${blob} blob 2\nab\n`), 2)).toEqual(
      ['../docs', 'ab'],
    );
  });

  it('keeps a leading byte order mark in tree paths and link targets', () => {
    const blob = 'b'.repeat(40);
    expect(parseTreeListing(Buffer.from(`120000 blob ${blob}\t\uFEFFsrc/link\x00`))).toEqual([
      { mode: '120000', objectId: blob, path: '\uFEFFsrc/link' },
    ]);
    const target = Buffer.from('\uFEFF../docs');
    const batch = Buffer.concat([
      Buffer.from(`${blob} blob ${target.length}\n`),
      target,
      Buffer.from('\n'),
    ]);
    expect(parseBlobBatch(batch, 1)).toEqual(['\uFEFF../docs']);
  });

  it('refuses batches it cannot read safely', () => {
    const blob = 'b'.repeat(40);
    expect(parseTreeListing(Buffer.from('120000 blob no-tab\x00'))).toBeUndefined();
    expect(parseBlobBatch(Buffer.from(`${blob} missing\n`), 1)).toBeUndefined();
    expect(parseBlobBatch(Buffer.from(`${blob} blob 9\nshort\n`), 1)).toBeUndefined();
    expect(parseBlobBatch(Buffer.from(`${blob} blob 2\nab\nextra`), 1)).toBeUndefined();
  });
});

describe('locating Git', { timeout: 60_000 }, () => {
  const executableName = process.platform === 'win32' ? 'git.exe' : 'git';

  async function placeFakeGit(directory: string): Promise<string> {
    await mkdir(directory, { recursive: true });
    const file = join(directory, executableName);
    await writeFile(file, '#!/bin/sh\nexit 3\n', 'utf8');
    await chmod(file, 0o755);
    return file;
  }

  it('skips relative PATH entries and entries inside the checkout', async () => {
    const checkout = await temporaryDirectory('autoeval-checkout-');
    const trusted = await temporaryDirectory('autoeval-tools-');
    await placeFakeGit(join(checkout, 'node_modules', '.bin'));
    const trustedGit = await placeFakeGit(trusted);

    const searchPath = ['bin', join(checkout, 'node_modules', '.bin'), checkout, trusted].join(
      delimiter,
    );

    expect(await findGitExecutable({ searchPath, untrustedRoot: checkout })).toBe(trustedGit);
    expect(
      await findGitExecutable({
        searchPath: join(checkout, 'node_modules', '.bin'),
        untrustedRoot: checkout,
      }),
    ).toBeUndefined();
  });

  it('ignores a relative PATH entry, which would resolve against the working directory', async () => {
    const workingDirectory = await temporaryDirectory('autoeval-cwd-');
    await placeFakeGit(join(workingDirectory, 'bin'));
    const originalDirectory = process.cwd();
    process.chdir(workingDirectory);
    try {
      expect(
        await findGitExecutable({ searchPath: 'bin', untrustedRoot: undefined }),
      ).toBeUndefined();
    } finally {
      process.chdir(originalDirectory);
    }
  });

  it('finds the checkout that encloses a nested directory', async () => {
    const repository = await TestRepository.create();
    await mkdir(repository.path('evals/nested'), { recursive: true });
    expect(await findEnclosingCheckout(repository.path('evals/nested'))).toBe(repository.root);
  });

  it('never runs a Git program that the checkout provides on PATH', async () => {
    const repository = await TestRepository.create();
    await repository.write('README.md', '# Example\n');
    repository.commit('Initial');
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
      await copyFile(join(systemRoot, 'System32', 'whoami.exe'), repository.path(executableName));
    } else {
      await placeFakeGit(repository.root);
    }
    const originalPath = process.env.PATH;
    process.env.PATH = `${repository.root}${delimiter}${originalPath ?? ''}`;
    try {
      const opened = await openGitRepository(repository.root);
      expect(opened?.root).toBe(repository.root);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('passes the fixed options to every Git command', async () => {
    const repository = await TestRepository.create();
    const executable = await findGitExecutable({
      searchPath: process.env.PATH,
      untrustedRoot: repository.root,
    });
    if (executable === undefined) throw new Error('Git is required for this test.');
    const result = await createGitRunner(executable)(repository.root, [
      'config',
      '--get',
      'core.fsmonitor',
    ]);

    expect(GIT_FIXED_OPTIONS).toEqual(['-c', 'core.fsmonitor=false']);
    expect(result.kind === 'exited' ? result.stdout.toString('utf8').trim() : result.kind).toBe(
      'false',
    );
  });
});

describe('Git environment', () => {
  it("withholds the CLI's credentials and disables cwd program lookup on Windows", () => {
    const environment = gitEnvironment(
      {
        PATH: '/usr/bin',
        AUTOEVAL_API_KEY: 'pl_sk_synthetic_unused',
        github_token: 'synthetic',
        HOME: '/home/runner',
      },
      'win32',
    );

    expect(environment).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
      NoDefaultCurrentDirectoryInExePath: '1',
    });
    expect(gitEnvironment({}, 'linux')).not.toHaveProperty('NoDefaultCurrentDirectoryInExePath');
  });
});
