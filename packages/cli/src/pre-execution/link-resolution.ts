import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';

/**
 * Where a path really leads, following symbolic links one segment at a time,
 * without ever touching a Windows network path outside the checkout.
 *
 * `realpath` cannot be used for this: following a link to `\\host\share`
 * already connects to the other machine before anything can refuse it. And
 * shortening `..` as text gives the wrong answer once links are involved: for
 * a link whose target is `alias/../prompt.md`, Linux and macOS first follow
 * `alias` and only then apply `..`. Here a link target is expanded in place,
 * so `..` applies to the directory it really names.
 *
 * On Windows the path is resolved both that way and with `..` in link targets
 * shortened as text. When the two disagree the path is `unresolvable`, so the
 * result does not depend on which rule Windows applies.
 *
 * Once every link is followed, `realpath` gives the path its canonical
 * spelling: the case stored on disk, and the real volume behind a `subst` or
 * mapped drive or an 8.3 short name. No link is left to follow by then.
 */

export type PathResolution =
  /** `repositoryPath` is relative to the checkout, separated by `/`; `''` is the checkout itself. */
  | { kind: 'inside'; repositoryPath: string }
  | { kind: 'outside' }
  /** A segment does not exist. `path` is where the remaining segments would have led. */
  | { kind: 'missing'; path: string }
  /**
   * The path could not be followed safely: a link to a network path, a loop,
   * an error other than a missing file, or Windows rules that disagree.
   * Callers treat it as unsafe.
   */
  | { kind: 'unresolvable' };

/** The file system calls the resolver makes. Tests can supply their own. */
export type LinkFileSystem = {
  lstat: (path: string) => Promise<{ isSymbolicLink(): boolean }>;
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
  lstat: (path) => lstat(path),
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

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

type Position = { current: string; pending: string[] };

/** Starts the walk at `root` when the path is inside it, otherwise at the path's own root. */
function startAt(rules: PathRules, root: string, absolute: string): Position | undefined {
  if (isInsideWith(rules, root, absolute)) {
    return { current: root, pending: segmentsOf(rules, rules.relative(root, absolute)) };
  }
  if (isNetworkPath(rules, absolute)) return undefined;
  const start = rules.parse(absolute).root;
  // On Windows `\notes.md` has a root but no drive; which drive the system
  // would pick is not worth guessing.
  if (isWindowsRules(rules) && !/^[A-Za-z]:/.test(start)) return undefined;
  return { current: start, pending: segmentsOf(rules, absolute.slice(start.length)) };
}

async function resolveWithRule(
  root: string,
  absolute: string,
  rules: PathRules,
  fileSystem: LinkFileSystem,
  dotDot: DotDotRule,
): Promise<PathResolution> {
  const start = startAt(rules, root, absolute);
  if (start === undefined) return { kind: 'outside' };
  let { current, pending } = start;

  let expansions = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === '.') continue;
    if (segment === '..') {
      current = rules.dirname(current);
      continue;
    }
    const next = rules.join(current, segment);
    if (isNetworkPath(rules, next) && !isInsideWith(rules, root, next)) {
      return { kind: 'unresolvable' };
    }

    let isLink: boolean;
    try {
      isLink = (await fileSystem.lstat(next)).isSymbolicLink();
    } catch (error) {
      if (isMissing(error)) return { kind: 'missing', path: rules.join(next, ...pending) };
      return { kind: 'unresolvable' };
    }
    if (!isLink) {
      current = next;
      continue;
    }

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
  return isInsideWith(rules, root, canonical)
    ? {
        kind: 'inside',
        repositoryPath: segmentsOf(rules, rules.relative(root, canonical)).join('/'),
      }
    : { kind: 'outside' };
}

function sameResolution(left: PathResolution, right: PathResolution): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Resolves `path` (made absolute against the working directory) relative to
 * `root`, a real path without links, such as Git's top level.
 */
export async function resolveWithinCheckout(
  root: string,
  path: string,
  options: ResolveOptions = {},
): Promise<PathResolution> {
  const rules = options.pathRules ?? nodePath;
  const fileSystem = options.fileSystem ?? NODE_FILE_SYSTEM;
  const absolute = rules.resolve(path);

  const followed = await resolveWithRule(root, absolute, rules, fileSystem, 'after-following');
  if (!isWindowsRules(rules) || followed.kind === 'unresolvable') return followed;
  const asText = await resolveWithRule(root, absolute, rules, fileSystem, 'as-text');
  return sameResolution(followed, asText) ? followed : { kind: 'unresolvable' };
}

/**
 * Whether `path` can be read without following a link to a network path or
 * through a loop, and is a regular file. Used for the suite manifest, which is
 * read before anything shows where the checkout starts.
 */
export async function isSafeToRead(path: string, options: ResolveOptions = {}): Promise<boolean> {
  const rules = options.pathRules ?? nodePath;
  const absolute = rules.resolve(path);
  const resolution = await resolveWithinCheckout(rules.parse(absolute).root, absolute, options);
  if (resolution.kind === 'unresolvable') return false;
  if (resolution.kind === 'missing' || options.fileSystem !== undefined) return true;
  try {
    return (await stat(absolute)).isFile();
  } catch {
    return true; // Reading it reports the problem.
  }
}
