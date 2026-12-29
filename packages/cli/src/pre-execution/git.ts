import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';

/**
 * Read-only Git access for change-aware gating.
 *
 * The checkout being gated is untrusted, so Git is located before it runs:
 * the executable is an absolute path found on PATH, skipping relative entries
 * and any entry inside the checkout. On Windows this also avoids the default
 * lookup of a bare program name in the working directory, where a pull request
 * could place its own `git.exe`.
 *
 * Git runs through `execFile` with argument arrays, never a shell. Commit IDs
 * reach Git only after they match the full SHA-1 or SHA-256 format, so no
 * argument can be read as an option. Output is NUL-separated, external diff
 * drivers, textconv filters, the filesystem monitor, and replace refs are
 * disabled, and every call has a timeout and an output cap. The CLI's own
 * credentials are not passed to Git. Any failure is reported as "unknown" so
 * the caller can fall back to a full evaluation.
 */

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SYMBOLIC_LINKS = 10_000;
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const SYMBOLIC_LINK_MODE = '120000';
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** Options applied to every Git invocation. */
export const GIT_FIXED_OPTIONS: readonly string[] = ['-c', 'core.fsmonitor=false'];

/** Variables holding the CLI's own credentials, which Git never needs. */
const CREDENTIAL_VARIABLES = new Set(['AUTOEVAL_API_KEY', 'GITHUB_TOKEN']);

export type GitRunResult =
  | { kind: 'exited'; exitCode: number; stdout: Buffer }
  | { kind: 'failed'; reason: 'git_unavailable' | 'timed_out' | 'output_too_large' | 'failed' };

export type GitRunner = (
  workingDirectory: string,
  args: readonly string[],
  input?: string,
) => Promise<GitRunResult>;

/** `true` when `path` is `directory` itself or anything below it. */
export function isInsideDirectory(directory: string, path: string): boolean {
  const relativePath = relative(directory, path);
  if (relativePath === '') return true;
  if (isAbsolute(relativePath)) return false;
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`);
}

async function realpathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (process.platform !== 'win32') await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The nearest directory at or above `directory` that holds a `.git` entry. */
export async function findEnclosingCheckout(directory: string): Promise<string | undefined> {
  let current = await realpathOrUndefined(directory);
  while (current !== undefined) {
    try {
      await lstat(join(current, '.git'));
      return current;
    } catch {
      const parent = dirname(current);
      current = parent === current ? undefined : parent;
    }
  }
  return undefined;
}

/**
 * Finds Git on a PATH value. Relative entries are skipped because they resolve
 * against the working directory; entries inside `untrustedRoot` are skipped
 * because the checkout under evaluation controls them.
 */
export async function findGitExecutable(options: {
  searchPath: string | undefined;
  untrustedRoot: string | undefined;
}): Promise<string | undefined> {
  const executableName = process.platform === 'win32' ? 'git.exe' : 'git';
  const untrustedRoot =
    options.untrustedRoot === undefined
      ? undefined
      : await realpathOrUndefined(options.untrustedRoot);
  const isTrusted = (path: string): boolean =>
    untrustedRoot === undefined || !isInsideDirectory(untrustedRoot, path);

  for (const rawEntry of (options.searchPath ?? '').split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (entry === '' || !isAbsolute(entry)) continue;
    const directory = await realpathOrUndefined(entry);
    if (directory === undefined || !isTrusted(directory)) continue;
    const candidate = await realpathOrUndefined(join(directory, executableName));
    if (candidate !== undefined && isTrusted(candidate) && (await isExecutableFile(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

/** The environment Git runs with: the caller's, minus the CLI's credentials, plus fixed settings. */
export function gitEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && !CREDENTIAL_VARIABLES.has(name.toUpperCase())) {
      variables[name] = value;
    }
  }
  return {
    ...variables,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    // In a partial clone, a missing object is a failure here, not a download.
    GIT_NO_LAZY_FETCH: '1',
    ...(platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
  };
}

export function createGitRunner(executable: string): GitRunner {
  const environment = gitEnvironment(process.env);
  return (workingDirectory, args, input) =>
    new Promise((resolveResult) => {
      const child = execFile(
        executable,
        [...GIT_FIXED_OPTIONS, ...args],
        {
          cwd: workingDirectory,
          encoding: 'buffer',
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_OUTPUT_BYTES,
          windowsHide: true,
          env: environment,
        },
        (error, stdout) => {
          if (error === null) {
            resolveResult({ kind: 'exited', exitCode: 0, stdout });
            return;
          }
          const code = (error as { code?: unknown }).code;
          if (typeof code === 'number') {
            resolveResult({ kind: 'exited', exitCode: code, stdout });
          } else if (code === 'ENOENT') {
            resolveResult({ kind: 'failed', reason: 'git_unavailable' });
          } else if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            resolveResult({ kind: 'failed', reason: 'output_too_large' });
          } else if ((error as { killed?: boolean }).killed === true) {
            resolveResult({ kind: 'failed', reason: 'timed_out' });
          } else {
            resolveResult({ kind: 'failed', reason: 'failed' });
          }
        },
      );
      // Git may exit before reading its input; the result is decided by the exit callback.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input ?? '');
    });
}

/** A runner for the trusted Git installation, or `undefined` when there is none. */
export async function resolveGitRunner(directory: string): Promise<GitRunner | undefined> {
  const executable = await findGitExecutable({
    searchPath: process.env.PATH,
    untrustedRoot: await findEnclosingCheckout(directory),
  });
  return executable === undefined ? undefined : createGitRunner(executable);
}

/** Git's ID for a blob holding `content`, in the object format of `objectId`. */
function blobIdLike(objectId: string, content: Uint8Array): string | undefined {
  const algorithm = objectId.length === 40 ? 'sha1' : objectId.length === 64 ? 'sha256' : undefined;
  if (algorithm === undefined) return undefined;
  return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
}

/**
 * `true` when `content` is the blob `objectId`, as Git checks it out: byte
 * for byte, or with line endings changed to CRLF (core.autocrlf, eol=crlf).
 * The only other difference accepted is a CR byte before a line feed, so no
 * filter has to run: a file under a smudge filter, `ident`, or
 * `working-tree-encoding` does not match, and neither does a file with mixed
 * line endings that Git converted.
 */
export function matchesCommittedBlob(objectId: string, content: Uint8Array): boolean {
  if (blobIdLike(objectId, content) === objectId) return true;
  const bytes = Buffer.from(content);
  if (!bytes.includes('\r\n')) return false;
  const withLf = Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  return blobIdLike(objectId, withLf) === objectId;
}

export function isFullCommitId(value: string): boolean {
  return FULL_COMMIT_ID.test(value);
}

/** One entry of a tree-to-tree diff. Renames appear as a deletion plus an addition. */
export type GitChange = {
  status: string;
  sourceMode: string;
  destinationMode: string;
  /** Repository-relative path with `/` separators. */
  path: string;
};

export type GitChangeListing =
  | { kind: 'changes'; changes: readonly GitChange[] }
  | { kind: 'unavailable' }
  | { kind: 'unclassifiable'; detail: string };

/** A symbolic link committed in a tree, with its target exactly as stored. */
export type SymbolicLink = { path: string; target: string };

function splitOnNul(output: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end === -1) {
      fields.push(output.subarray(start));
      break;
    }
    fields.push(output.subarray(start, end));
    start = end + 1;
  }
  return fields;
}

/**
 * Decodes Git output exactly. `ignoreBOM` keeps a leading U+FEFF: by default
 * TextDecoder drops it, which would turn the path `\uFEFFdocs/a.md` into
 * `docs/a.md`, a different file.
 */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Parses `git diff --raw -z --no-renames` output; `undefined` means it could not be read safely. */
export function parseRawDiff(output: Buffer): GitChange[] | undefined {
  const fields = splitOnNul(output);
  const changes: GitChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const headerBytes = fields[index];
    const pathBytes = fields[index + 1];
    if (headerBytes === undefined || pathBytes === undefined) return undefined;
    const header = decodeUtf8(headerBytes);
    const path = decodeUtf8(pathBytes);
    if (header === undefined || path === undefined) return undefined;
    if (!header.startsWith(':') || path === '') return undefined;
    const [sourceMode, destinationMode, , , status, ...rest] = header.slice(1).split(' ');
    if (
      sourceMode === undefined ||
      destinationMode === undefined ||
      status === undefined ||
      rest.length > 0
    ) {
      return undefined;
    }
    changes.push({ status, sourceMode, destinationMode, path });
  }
  return changes;
}

type TreeEntry = { mode: string; objectId: string; path: string };

/** Parses `git ls-tree -r -z` output. */
export function parseTreeListing(output: Buffer): TreeEntry[] | undefined {
  const entries: TreeEntry[] = [];
  for (const record of splitOnNul(output)) {
    const tab = record.indexOf(0x09);
    if (tab === -1) return undefined;
    const header = decodeUtf8(record.subarray(0, tab));
    const path = decodeUtf8(record.subarray(tab + 1));
    if (header === undefined || path === undefined || path === '') return undefined;
    const [mode, , objectId, ...rest] = header.split(' ');
    if (mode === undefined || objectId === undefined || rest.length > 0) return undefined;
    entries.push({ mode, objectId, path });
  }
  return entries;
}

/** Parses `git cat-file --batch` output for `count` blobs, in request order. */
export function parseBlobBatch(output: Buffer, count: number): string[] | undefined {
  const contents: string[] = [];
  let position = 0;
  while (contents.length < count) {
    const lineEnd = output.indexOf(0x0a, position);
    if (lineEnd === -1) return undefined;
    const [, type, sizeText, ...rest] = output
      .subarray(position, lineEnd)
      .toString('latin1')
      .split(' ');
    if (type !== 'blob' || sizeText === undefined || rest.length > 0 || !/^\d+$/.test(sizeText)) {
      return undefined;
    }
    const start = lineEnd + 1;
    const end = start + Number(sizeText);
    if (end >= output.length || output[end] !== 0x0a) return undefined;
    const content = decodeUtf8(output.subarray(start, end));
    if (content === undefined) return undefined;
    contents.push(content);
    position = end + 1;
  }
  return position === output.length ? contents : undefined;
}

export class GitRepository {
  readonly root: string;
  readonly #runner: GitRunner;

  constructor(root: string, runner: GitRunner) {
    this.root = root;
    this.#runner = runner;
  }

  async #runGit(args: readonly string[], input?: string): Promise<GitRunResult> {
    return this.#runner(this.root, args, input);
  }

  async headCommit(): Promise<string | undefined> {
    const result = await this.#runGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (result.kind !== 'exited' || result.exitCode !== 0) return undefined;
    const commit = result.stdout.toString('utf8').trim();
    return isFullCommitId(commit) ? commit : undefined;
  }

  /** `true` when the commit exists locally. A shallow or partial clone may not have it. */
  async hasCommit(commit: string): Promise<boolean | undefined> {
    if (!isFullCommitId(commit)) return false;
    const result = await this.#runGit(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
    if (result.kind !== 'exited') return undefined;
    return result.exitCode === 0 && result.stdout.toString('utf8').trim() === commit;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean | undefined> {
    if (!isFullCommitId(ancestor) || !isFullCommitId(descendant)) return undefined;
    const result = await this.#runGit(['merge-base', '--is-ancestor', ancestor, descendant]);
    if (result.kind !== 'exited') return undefined;
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    return undefined;
  }

  /**
   * Clean means no staged, unstaged, or untracked changes, including inside
   * submodules; the flags override repository settings that would hide them.
   */
  async isWorkingTreeClean(): Promise<boolean | undefined> {
    const result = await this.#runGit([
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ]);
    if (result.kind !== 'exited' || result.exitCode !== 0) return undefined;
    return result.stdout.length === 0;
  }

  /** Lists changes between two commits. Submodule updates are listed even when `.gitmodules` ignores them. */
  async listChanges(fromCommit: string, toCommit: string): Promise<GitChangeListing> {
    if (!isFullCommitId(fromCommit) || !isFullCommitId(toCommit)) return { kind: 'unavailable' };
    const result = await this.#runGit([
      'diff',
      '--raw',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--ignore-submodules=none',
      fromCommit,
      toCommit,
      '--',
    ]);
    if (result.kind === 'failed') {
      return result.reason === 'output_too_large'
        ? { kind: 'unclassifiable', detail: 'the Git diff is larger than the output limit' }
        : { kind: 'unavailable' };
    }
    if (result.exitCode !== 0) return { kind: 'unavailable' };
    const changes = parseRawDiff(result.stdout);
    return changes === undefined
      ? { kind: 'unclassifiable', detail: 'the Git diff could not be read safely' }
      : { kind: 'changes', changes };
  }

  /**
   * Which of `paths` are regular files in `commit`, or `undefined` when Git
   * cannot say. Paths are matched literally, never as patterns.
   */
  async committedFiles(
    commit: string,
    paths: readonly string[],
  ): Promise<ReadonlySet<string> | undefined> {
    const objects = await this.committedFileObjects(commit, paths);
    return objects === undefined ? undefined : new Set(objects.keys());
  }

  /**
   * The blob ID of each of `paths` that is a regular file in `commit`, or
   * `undefined` when Git cannot say. Paths are matched literally.
   */
  async committedFileObjects(
    commit: string,
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (!isFullCommitId(commit)) return undefined;
    if (paths.length === 0) return new Map();
    const result = await this.#runGit([
      '--literal-pathspecs',
      'ls-tree',
      '-r',
      '-z',
      '--full-tree',
      commit,
      '--',
      ...paths,
    ]);
    if (result.kind !== 'exited' || result.exitCode !== 0) return undefined;
    const entries = parseTreeListing(result.stdout);
    if (entries === undefined) return undefined;
    if (!entries.every((entry) => isFullCommitId(entry.objectId))) return undefined;
    return new Map(
      entries
        .filter((entry) => REGULAR_FILE_MODES.has(entry.mode))
        .map((entry) => [entry.path, entry.objectId]),
    );
  }

  /** Every symbolic link committed in `commit`, or `undefined` when they cannot all be read. */
  async listSymbolicLinks(commit: string): Promise<readonly SymbolicLink[] | undefined> {
    if (!isFullCommitId(commit)) return undefined;
    const tree = await this.#runGit(['ls-tree', '-r', '-z', '--full-tree', commit]);
    if (tree.kind !== 'exited' || tree.exitCode !== 0) return undefined;
    const entries = parseTreeListing(tree.stdout);
    if (entries === undefined) return undefined;
    const links = entries.filter((entry) => entry.mode === SYMBOLIC_LINK_MODE);
    if (links.length === 0) return [];
    if (links.length > MAX_SYMBOLIC_LINKS) return undefined;
    if (!links.every((link) => isFullCommitId(link.objectId))) return undefined;

    const blobs = await this.#runGit(
      ['cat-file', '--batch'],
      `${links.map((link) => link.objectId).join('\n')}\n`,
    );
    if (blobs.kind !== 'exited' || blobs.exitCode !== 0) return undefined;
    const targets = parseBlobBatch(blobs.stdout, links.length);
    if (targets === undefined) return undefined;
    return links.map((link, index) => ({ path: link.path, target: targets[index] ?? '' }));
  }
}

/** Opens the repository that contains `directory`, or returns `undefined` when there is none. */
export async function openGitRepository(
  directory: string,
  runner?: GitRunner,
): Promise<GitRepository | undefined> {
  const gitRunner = runner ?? (await resolveGitRunner(directory));
  if (gitRunner === undefined) return undefined;
  const result = await gitRunner(directory, ['rev-parse', '--show-toplevel']);
  if (result.kind !== 'exited' || result.exitCode !== 0) return undefined;
  const reported = decodeUtf8(result.stdout)?.replace(/\r?\n$/, '');
  if (reported === undefined || reported === '') return undefined;
  const root = await realpathOrUndefined(reported);
  return root === undefined ? undefined : new GitRepository(root, gitRunner);
}
