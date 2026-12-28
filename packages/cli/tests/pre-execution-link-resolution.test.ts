import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import { matchesCommittedBlob } from '../src/pre-execution/git.js';
import {
  isSafeToRead,
  resolveWithinCheckout,
  type LinkFileSystem,
} from '../src/pre-execution/link-resolution.js';

/**
 * Following links without touching a Windows network path, with `..` applied
 * the way the operating system applies it, and telling the committed bytes
 * of a file from an uncommitted edit.
 */

type FakeEntry = { link?: string };

/** A file system holding the listed paths; everything else is missing. */
function fakeFileSystem(entries: Record<string, FakeEntry>, touched: string[]): LinkFileSystem {
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  return {
    lstat: (path) => {
      touched.push(path);
      const entry = entries[path];
      if (entry === undefined) return Promise.reject(missing());
      return Promise.resolve({ isSymbolicLink: () => entry.link !== undefined });
    },
    readlink: (path) => {
      const target = entries[path]?.link;
      return target === undefined ? Promise.reject(missing()) : Promise.resolve(target);
    },
  };
}

describe('links to Windows network paths', () => {
  const root = 'C:\\repo';
  const tree = (target: string): Record<string, FakeEntry> => ({
    'C:\\repo\\evals': {},
    'C:\\repo\\evals\\policy.md': { link: target },
  });

  it.each([
    '\\\\attacker\\share\\policy.md',
    '//attacker/share/policy.md',
    '\\\\?\\UNC\\attacker\\share\\policy.md',
    '\\\\.\\pipe\\attacker',
  ])('never touches the network path %s that a link leads to', async (target) => {
    const touched: string[] = [];

    const resolution = await resolveWithinCheckout(root, 'C:\\repo\\evals\\policy.md', {
      pathRules: win32,
      fileSystem: fakeFileSystem(tree(target), touched),
    });

    expect(resolution).toEqual({ kind: 'unresolvable' });
    expect(touched.filter((path) => /^[\\/]{2}/.test(path))).toEqual([]);
  });

  it('never touches a network path written as the input itself', async () => {
    const touched: string[] = [];

    const resolution = await resolveWithinCheckout(root, '\\\\attacker\\share\\policy.md', {
      pathRules: win32,
      fileSystem: fakeFileSystem({}, touched),
    });

    expect(resolution).toEqual({ kind: 'outside' });
    expect(touched).toEqual([]);
  });

  it('follows a local target that Windows reports with a \\\\?\\ prefix', async () => {
    const touched: string[] = [];
    const entries = {
      ...tree('\\\\?\\C:\\repo\\docs\\policy.md'),
      // A target with a drive is walked from the drive, the checkout itself included.
      'C:\\repo': {},
      'C:\\repo\\docs': {},
      'C:\\repo\\docs\\policy.md': {},
    };

    const resolution = await resolveWithinCheckout(root, 'C:\\repo\\evals\\policy.md', {
      pathRules: win32,
      fileSystem: fakeFileSystem(entries, touched),
    });

    expect(resolution).toEqual({ kind: 'inside', repositoryPath: 'docs/policy.md' });
  });
});

describe('links followed with .. after another link', () => {
  it('applies .. after following the link, as Linux and macOS do', async () => {
    const touched: string[] = [];
    const fileSystem = fakeFileSystem(
      {
        '/repo/src': {},
        '/repo/src/system-prompt.md': { link: '../alias/../prompt.md' },
        '/repo/alias': { link: 'docs/sub' },
        '/repo/docs': {},
        '/repo/docs/sub': {},
        '/repo/docs/prompt.md': {},
      },
      touched,
    );

    expect(
      await resolveWithinCheckout('/repo', '/repo/src/system-prompt.md', {
        pathRules: posix,
        fileSystem,
      }),
    ).toEqual({ kind: 'inside', repositoryPath: 'docs/prompt.md' });
  });

  it('gives up on Windows when the two ways of reading .. disagree', async () => {
    const fileSystem = fakeFileSystem(
      {
        'C:\\repo\\src': {},
        'C:\\repo\\src\\system-prompt.md': { link: '..\\alias\\..\\prompt.md' },
        'C:\\repo\\alias': { link: 'docs\\sub' },
        'C:\\repo\\docs': {},
        'C:\\repo\\docs\\sub': {},
        'C:\\repo\\docs\\prompt.md': {},
        'C:\\repo\\prompt.md': {},
      },
      [],
    );

    expect(
      await resolveWithinCheckout('C:\\repo', 'C:\\repo\\src\\system-prompt.md', {
        pathRules: win32,
        fileSystem,
      }),
    ).toEqual({ kind: 'unresolvable' });
  });
});

describe('matching committed blobs', () => {
  const sha1Blob = (content: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(content)}\0${content}`)
      .digest('hex');
  const sha256Blob = (content: string) =>
    createHash('sha256')
      .update(`blob ${Buffer.byteLength(content)}\0${content}`)
      .digest('hex');

  it('accepts the committed bytes, or the same lines with CRLF endings', () => {
    const committed = 'one\ntwo\n';
    for (const id of [sha1Blob(committed), sha256Blob(committed)]) {
      expect(matchesCommittedBlob(id, Buffer.from(committed))).toBe(true);
      expect(matchesCommittedBlob(id, Buffer.from('one\r\ntwo\r\n'))).toBe(true);
      expect(matchesCommittedBlob(id, Buffer.from('one\ntwo\nthree\n'))).toBe(false);
      expect(matchesCommittedBlob(id, Buffer.from('one\r\ntwo\r\nthree\r\n'))).toBe(false);
    }
    expect(matchesCommittedBlob('abc', Buffer.from(committed))).toBe(false);
  });
});

describe('canonical spelling once every link is followed', () => {
  const tree: Record<string, FakeEntry> = {
    'X:\\repo': {},
    'X:\\repo\\evals': {},
    'X:\\repo\\evals\\Support.json': {},
  };
  // What realpath reports for the drive alias: the real volume, and the case stored on disk.
  const canonical = (path: string) =>
    Promise.resolve(
      path.replace(/^X:\\repo/i, 'C:\\dev\\repo').replace('Support.json', 'support.json'),
    );

  it('finds a file reached through a drive alias or in another case inside the checkout', async () => {
    const fileSystem = { ...fakeFileSystem(tree, []), realpath: canonical };

    expect(
      await resolveWithinCheckout('C:\\dev\\repo', 'X:\\repo\\evals\\Support.json', {
        pathRules: win32,
        fileSystem,
      }),
    ).toEqual({ kind: 'inside', repositoryPath: 'evals/support.json' });
  });

  it('gives up when the canonical spelling cannot be read', async () => {
    const fileSystem = {
      ...fakeFileSystem(tree, []),
      realpath: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
    };

    expect(
      await resolveWithinCheckout('C:\\dev\\repo', 'X:\\repo\\evals\\Support.json', {
        pathRules: win32,
        fileSystem,
      }),
    ).toEqual({ kind: 'unresolvable' });
  });
});

describe('reading the suite manifest', () => {
  it('refuses a manifest reached through a link to a network path, without touching it', async () => {
    const touched: string[] = [];
    const fileSystem = fakeFileSystem(
      {
        'C:\\repo': {},
        'C:\\repo\\evals': {},
        'C:\\repo\\evals\\autoeval.suite.yaml': { link: '\\\\attacker\\share\\suite.yaml' },
      },
      touched,
    );

    expect(
      await isSafeToRead('C:\\repo\\evals\\autoeval.suite.yaml', { pathRules: win32, fileSystem }),
    ).toBe(false);
    expect(touched.filter((path) => path.startsWith('\\\\'))).toEqual([]);
  });

  it('refuses a manifest behind a link loop, and reads a plain one', async () => {
    const fileSystem = fakeFileSystem(
      {
        '/repo': {},
        '/repo/evals': {},
        '/repo/evals/loop.yaml': { link: 'loop.yaml' },
        '/repo/evals/autoeval.suite.yaml': {},
      },
      [],
    );

    expect(await isSafeToRead('/repo/evals/loop.yaml', { pathRules: posix, fileSystem })).toBe(
      false,
    );
    expect(
      await isSafeToRead('/repo/evals/autoeval.suite.yaml', { pathRules: posix, fileSystem }),
    ).toBe(true);
  });
});
