import { constants } from 'node:fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import nodePath from 'node:path';

/**
 * Where a path really leads, following symbolic links one segment at a time,
 * without ever touching a Windows network path outside the checkout.
 *
 * `realpath` cannot be used for this: following a link to `\\host\share`
 * already connects to the other machine before anything can refuse it. And
 * shortening `..` as text gives the wrong answer once links are involved:
 * Linux and macOS apply `..` only after following the link before it, in a
 * path such as `/repo/evals/alias/../prompt.md` and in a link target such as
 * `alias/../prompt.md` alike. Here `..` is applied as the walk reaches it, so
 * it applies to the directory it really names, and any segment after a
 * regular file fails, as it does there.
 *
 * Windows, and Node.js on Windows, shorten `..` in a path as text before
 * opening anything, so there the path is shortened first. A link target is
 * resolved both ways: following links first, and with `..` shortened as
 * text. When the two disagree the path is `unresolvable`, so the result does
 * not depend on which rule Windows applies to the target.
 *
 * Once every link is followed, `realpath` gives the path its canonical
 * spelling: the case stored on disk, and the real volume behind a `subst` or
 * mapped drive or an 8.3 short name. No link is left to follow by then.
 *
 * `readWithinCheckout` reads the file a walk ends on, and only that file:
 * it opens the canonical path and checks that the open file is the same
 * regular file the walk found before reading through that handle.
 */

/** A file's identity on its volume: the same file has the same identity under every path to it. */
export type FileIdentity = { dev: bigint; ino: bigint };

/** What the walk found at its last step: whether it is a regular file, and which file. */
export type EntryFacts = { isFile: boolean; identity: FileIdentity };

export type PathResolution =
  /**
   * `repositoryPath` is relative to the checkout, separated by `/`; `''` is
   * the checkout itself. `path` is the canonical absolute path. `ended`
   * describes the entry the walk ended on, when the file system reports it.
   */
  | { kind: 'inside'; repositoryPath: string; path: string; ended?: EntryFacts }
  | { kind: 'outside' }
  /** A segment does not exist. `path` is where the remaining segments would have led. */
  | { kind: 'missing'; path: string }
  /**
   * The path could not be followed safely: a link to a network path, a loop,
   * an error other than a missing file, or Windows rules that disagree.
   * Callers treat it as unsafe.
   */
  | { kind: 'unresolvable' };

/**
 * What the resolver needs from `lstat`. A real file system also says whether
 * the entry is a regular file and which file it is.
 */
export type LinkStats = {
  isSymbolicLink(): boolean;
  isFile?(): boolean;
  dev?: bigint | number;
  ino?: bigint | number;
};

/** The file system calls the resolver makes. Tests can supply their own. */
export type LinkFileSystem = {
  lstat: (path: string) => Promise<LinkStats>;
  readlink: (path: string) => Promise<string>;
  /** Canonical spelling of a path without links; left out, paths keep the spelling they were walked with. */
  realpath?: (path: string) => Promise<string>;
};

/** The `node:path` functions the resolver uses, so Windows rules can be tested anywhere. */
export type PathRules = Pick<
  typeof nodePath,
  'sep' | 'isAbsolute' | 'join' | 'dirname' | 'parse' | 'relative' | 'resolve'
>;

export type ResolveOptions = { fileSystem?: LinkFileSystem; pathRules?: PathRules };

/** How `..` in a link target is applied. */
type DotDotRule = 'after-following' | 'as-text';

/** The limit Linux applies to links followed while resolving one path. */
const MAX_LINK_EXPANSIONS = 40;

export const NODE_FILE_SYSTEM: LinkFileSystem = {
  lstat: (path) => lstat(path, { bigint: true }),
  readlink: (path) => readlink(path),
  realpath: (path) => realpath(path),
};

function isWindowsRules(rules: PathRules): boolean {
  return rules.sep === '\\';
}

/**
 * A network or device path on Windows: `\\host\share`, `\\?\UNC\...`,
 * `\\.\pipe\...`, written with either slash.
 */
function isNetworkPath(rules: PathRules, path: string): boolean {
  return isWindowsRules(rules) && /^[\\/]{2}/.test(path);
}

/** `true` when `path` is `directory` or below it, by the given path rules. */
export function isInsideWith(rules: PathRules, directory: string, path: string): boolean {
  const relativePath = rules.relative(directory, path);
  if (relativePath === '') return true;
  if (rules.isAbsolute(relativePath)) return false;
  return relativePath !== '..' && !relativePath.startsWith(`..${rules.sep}`);
}

function segmentsOf(rules: PathRules, path: string): string[] {
  return path.split(isWindowsRules(rules) ? /[\\/]+/ : /\/+/).filter((segment) => segment !== '');
}

/** `\\?\C:\x` names the local path `C:\x`; Windows reports junction targets that way. */
function withoutLocalDevicePrefix(rules: PathRules, target: string): string {
  return isWindowsRules(rules) ? target.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, '') : target;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The facts a real file system reports; `undefined` for a test double that reports less. */
function entryFacts(stats: LinkStats): EntryFacts | undefined {
  if (stats.isFile === undefined) return undefined;
  if (typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint') return undefined;
  return { isFile: stats.isFile(), identity: { dev: stats.dev, ino: stats.ino } };
}

type Position = { current: string; pending: string[] };

function sameSegment(rules: PathRules, written: string, segment: string): boolean {
  return isWindowsRules(rules)
    ? written.toLowerCase() === segment.toLowerCase()
    : written === segment;
}

/**
 * `path` made absolute the way the system opening it would: on Linux and
 * macOS against the working directory with its `..` segments kept for the
 * walk to apply, on Windows shortened as text.
 */
function absoluteForSystem(rules: PathRules, path: string): string {
  if (isWindowsRules(rules)) return rules.resolve(path);
  return rules.isAbsolute(path) ? path : `${rules.resolve('.')}${rules.sep}${path}`;
}

/**
 * Starts the walk at `root` when the path begins with it, written out without
 * `.` or `..`; otherwise at the path's own root. The rest of the path is
 * walked as written.
 */
function startAt(rules: PathRules, root: string, absolute: string): Position | undefined {
  const rootSegments = segmentsOf(rules, root);
  const segments = segmentsOf(rules, absolute);
  const beginsWithRoot =
    isNetworkPath(rules, root) === isNetworkPath(rules, absolute) &&
    rootSegments.every((segment, index) => {
      const written = segments[index];
      return (
        written !== undefined &&
        written !== '.' &&
        written !== '..' &&
        sameSegment(rules, written, segment)
      );
    });
  if (beginsWithRoot) return { current: root, pending: segments.slice(rootSegments.length) };
  if (isNetworkPath(rules, absolute)) return undefined;
  const start = rules.parse(absolute).root;
  // On Windows `\notes.md` has a root but no drive; which drive the system
  // would pick is not worth guessing.
  if (isWindowsRules(rules) && !/^[A-Za-z]:/.test(start)) return undefined;
  return { current: start, pending: segmentsOf(rules, absolute.slice(start.length)) };
}

/**
 * `root` bounds the walk for checkout inputs: a path that ends outside it is
 * `outside`. A local read is not bounded, so a link or drive mapping to
 * another volume is followed there.
 */
type Walk = { root: string; bounded: boolean };

async function resolveWithRule(
  walk: Walk,
  absolute: string,
  rules: PathRules,
  fileSystem: LinkFileSystem,
  dotDot: DotDotRule,
): Promise<PathResolution> {
  const { root } = walk;
  const start = startAt(rules, root, absolute);
  if (start === undefined) return { kind: 'outside' };
  let { current, pending } = start;

  let expansions = 0;
  // The entry the last segment named, when it was not a link.
  let ended: EntryFacts | undefined;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    // A regular file has no entries: Linux and macOS fail with ENOTDIR here.
    if (ended?.isFile === true) {
      return { kind: 'missing', path: rules.join(current, segment, ...pending) };
    }
    if (segment === '.') continue;
    if (segment === '..') {
      current = rules.dirname(current);
      ended = undefined;
      continue;
    }
    const next = rules.join(current, segment);
    if (isNetworkPath(rules, next) && !isInsideWith(rules, root, next)) {
      return { kind: 'unresolvable' };
    }

    let stats: LinkStats;
    try {
      stats = await fileSystem.lstat(next);
    } catch (error) {
      if (isMissing(error)) return { kind: 'missing', path: rules.join(next, ...pending) };
      return { kind: 'unresolvable' };
    }
    if (!stats.isSymbolicLink()) {
      current = next;
      ended = entryFacts(stats);
      continue;
    }

    ended = undefined;
    expansions += 1;
    if (expansions > MAX_LINK_EXPANSIONS) return { kind: 'unresolvable' };
    let target: string;
    try {
      target = withoutLocalDevicePrefix(rules, await fileSystem.readlink(next));
    } catch {
      return { kind: 'unresolvable' };
    }
    if (target === '') return { kind: 'unresolvable' };
    if (isNetworkPath(rules, target) && !isInsideWith(rules, root, rules.resolve(target))) {
      return { kind: 'unresolvable' };
    }

    if (dotDot === 'as-text') {
      // The target is joined to the link's directory and shortened as text,
      // then walked again from the start.
      const restart = startAt(rules, root, rules.resolve(current, target));
      if (restart === undefined) return { kind: 'unresolvable' };
      current = restart.current;
      pending = [...restart.pending, ...pending];
    } else if (rules.isAbsolute(target)) {
      const targetRoot = rules.parse(target).root;
      if (isWindowsRules(rules) && !/^[A-Za-z]:/.test(targetRoot)) {
        return { kind: 'unresolvable' };
      }
      current = targetRoot;
      pending = [...segmentsOf(rules, target.slice(targetRoot.length)), ...pending];
    } else {
      // A relative target is followed from the directory holding the link.
      pending = [...segmentsOf(rules, target), ...pending];
    }
  }

  let canonical = current;
  if (fileSystem.realpath !== undefined) {
    try {
      canonical = await fileSystem.realpath(current);
    } catch {
      return { kind: 'unresolvable' };
    }
  }
  if (!walk.bounded) {
    const volume = rules.parse(canonical).root;
    return {
      kind: 'inside',
      repositoryPath: segmentsOf(rules, canonical.slice(volume.length)).join('/'),
      path: canonical,
      ...(ended === undefined ? {} : { ended }),
    };
  }
  return isInsideWith(rules, root, canonical)
    ? {
        kind: 'inside',
        repositoryPath: segmentsOf(rules, rules.relative(root, canonical)).join('/'),
        path: canonical,
        ...(ended === undefined ? {} : { ended }),
      }
    : { kind: 'outside' };
}

function sameResolution(left: PathResolution, right: PathResolution): boolean {
  if (left.kind === 'inside' && right.kind === 'inside') {
    return left.repositoryPath === right.repositoryPath && left.path === right.path;
  }
  if (left.kind === 'missing' && right.kind === 'missing') return left.path === right.path;
  return left.kind === right.kind;
}

async function resolveForSystem(
  walk: Walk,
  path: string,
  options: ResolveOptions,
): Promise<PathResolution> {
  const rules = options.pathRules ?? nodePath;
  const fileSystem = options.fileSystem ?? NODE_FILE_SYSTEM;
  const absolute = absoluteForSystem(rules, path);

  const followed = await resolveWithRule(walk, absolute, rules, fileSystem, 'after-following');
  if (!isWindowsRules(rules) || followed.kind === 'unresolvable') return followed;
  const asText = await resolveWithRule(walk, absolute, rules, fileSystem, 'as-text');
  return sameResolution(followed, asText) ? followed : { kind: 'unresolvable' };
}

/**
 * Resolves `path`, made absolute as the system opening it would, relative to
 * `root`, a real path without links, such as Git's top level.
 */
export async function resolveWithinCheckout(
  root: string,
  path: string,
  options: ResolveOptions = {},
): Promise<PathResolution> {
  return resolveForSystem({ root, bounded: true }, path, options);
}

/**
 * Where `path` leads on this machine, for a file checked against nothing but
 * itself, such as the suite manifest: a link to a network path or a loop is
 * refused, and a link or drive mapping to another volume is followed there.
 */
export async function resolveLocalPath(
  path: string,
  options: ResolveOptions = {},
): Promise<PathResolution> {
  const rules = options.pathRules ?? nodePath;
  return resolveForSystem(
    { root: rules.parse(rules.resolve(path)).root, bounded: false },
    path,
    options,
  );
}

export type CheckoutFileRead =
  | { kind: 'read'; repositoryPath: string; content: Buffer }
  | { kind: 'outside' }
  | { kind: 'missing'; path: string }
  | { kind: 'unresolvable' }
  /** It exists but is not a regular file: a directory, FIFO, socket, or device. */
  | { kind: 'not_regular_file'; repositoryPath: string }
  /** Larger than the limit given; left unread. */
  | { kind: 'too_large'; repositoryPath: string }
  /** The file opened is not the file the path led to, or its size changed while it was read. */
  | { kind: 'changed'; repositoryPath: string }
  | { kind: 'unreadable'; repositoryPath: string };

export type ReadWithinCheckoutOptions = ResolveOptions & { maxBytes?: number };

/**
 * Never through a link at the last segment, and never waiting for a FIFO
 * writer. Windows has neither flag; its named pipes are not files in a
 * checkout, and the identity check below still catches a swapped link.
 */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The whole file, or `undefined` when it does not hold exactly `size` bytes. */
async function readExactly(handle: FileHandle, size: bigint): Promise<Buffer | undefined> {
  const length = Number(size);
  // One byte more than expected shows a file that grew while it was read.
  const buffer = Buffer.alloc(length + 1);
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buffer.subarray(0, length) : undefined;
}

async function readOpened(
  path: string,
  expected: FileIdentity,
  repositoryPath: string,
  maxBytes: number | undefined,
): Promise<CheckoutFileRead> {
  let handle: FileHandle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    // The walk found a regular file here a moment ago.
    const code = errorCode(error);
    return isMissing(error) || code === 'ELOOP' || code === 'EMLINK'
      ? { kind: 'changed', repositoryPath }
      : { kind: 'unreadable', repositoryPath };
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || stats.dev !== expected.dev || stats.ino !== expected.ino) {
      return { kind: 'changed', repositoryPath };
    }
    if (maxBytes !== undefined && stats.size > BigInt(maxBytes)) {
      return { kind: 'too_large', repositoryPath };
    }
    const content = await readExactly(handle, stats.size);
    return content === undefined
      ? { kind: 'changed', repositoryPath }
      : { kind: 'read', repositoryPath, content };
  } catch {
    return { kind: 'unreadable', repositoryPath };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Reads the file `path` leads to, when that is a regular file inside `root`.
 * The file is opened by the canonical path the walk produced, and read only
 * if the open file is the regular file the walk ended on: the same device
 * and file ID. A file replaced in between, or a link put in its place, is
 * `changed`, and nothing is read from it.
 */
export async function readWithinCheckout(
  root: string,
  path: string,
  options: ReadWithinCheckoutOptions = {},
): Promise<CheckoutFileRead> {
  const resolution = await resolveWithinCheckout(root, path, options);
  if (resolution.kind !== 'inside') return resolution;
  return readResolvedFile(resolution, options);
}

export type InsideResolution = Extract<PathResolution, { kind: 'inside' }>;

/**
 * Reads the file a walk ended on, as `readWithinCheckout` does, for a caller
 * that checks the resolution first, such as whether Git committed that path.
 */
export async function readResolvedFile(
  resolution: InsideResolution,
  options: { maxBytes?: number } = {},
): Promise<CheckoutFileRead> {
  const { repositoryPath } = resolution;
  let facts = resolution.ended;
  if (facts === undefined) {
    // A test double reports no identity, and a walk that ends on `..` has not
    // looked at the directory it reached; ask the file system about it.
    try {
      facts = entryFacts(await lstat(resolution.path, { bigint: true }));
    } catch {
      return { kind: 'unreadable', repositoryPath };
    }
    if (facts === undefined) return { kind: 'unreadable', repositoryPath };
  }
  if (!facts.isFile) return { kind: 'not_regular_file', repositoryPath };
  return readOpened(resolution.path, facts.identity, repositoryPath, options.maxBytes);
}

/**
 * Reads a file anywhere on this machine the same way, for a path checked
 * against nothing but itself, such as the suite manifest, which is read
 * before anything shows where the checkout starts. See `resolveLocalPath`.
 */
export async function readLocalFile(
  path: string,
  options: ReadWithinCheckoutOptions = {},
): Promise<CheckoutFileRead> {
  const resolution = await resolveLocalPath(path, options);
  if (resolution.kind !== 'inside') return resolution;
  return readResolvedFile(resolution, options);
}
