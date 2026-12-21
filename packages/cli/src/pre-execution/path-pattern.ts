/**
 * Path patterns for `preExecution.allowPaths`.
 *
 * Patterns and paths are repository-root-relative, use `/` separators, and are
 * compared case-sensitively on every operating system. Three wildcards exist:
 *
 *   *    any run of characters inside one path segment
 *   ?    exactly one character inside one path segment
 *   **   zero or more whole path segments; as the last segment, as in
 *        `docs/**`, it matches everything inside `docs` but not `docs` itself
 *
 * Braces, character classes, and negation are rejected rather than read
 * literally, so a pattern never silently means something other than what its
 * author expected. Wildcards do not match a segment that starts with `.`: a
 * dot directory such as `.github` has to be named explicitly, which keeps a
 * broad pattern from reaching tool and CI configuration.
 */

const DOUBLE_STAR = '**';
const UNSUPPORTED_SYNTAX = /[[\]{}]/;
const CONTROL_CHARACTER = /\p{Cc}/u;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** Explains why a pattern is unusable, or returns `undefined` when it is valid. */
export function describeAllowPathProblem(pattern: string): string | undefined {
  if (pattern.length === 0) return 'must not be empty';
  if (pattern.trim() !== pattern) return 'must not start or end with whitespace';
  if (CONTROL_CHARACTER.test(pattern)) return 'must not contain control characters';
  if (pattern.includes('\\')) return 'must use / as the path separator';
  if (pattern.startsWith('/') || WINDOWS_DRIVE.test(pattern)) {
    return 'must be relative to the repository root';
  }
  if (pattern.startsWith('!')) return 'negated patterns are not supported';
  if (UNSUPPORTED_SYNTAX.test(pattern)) {
    return 'braces and character classes are not supported; use *, ? or **';
  }
  for (const segment of pattern.split('/')) {
    if (segment === '') return 'must not contain empty path segments or end with /';
    if (segment === '.' || segment === '..') return 'must not contain . or .. segments';
    if (segment !== DOUBLE_STAR && segment.includes(DOUBLE_STAR)) {
      return '** must be a whole path segment';
    }
  }
  return undefined;
}

function isDotSegment(segment: string): boolean {
  return segment.startsWith('.');
}

/** Matches one path segment against one pattern segment made of literals, `*`, and `?`. */
function matchesSegment(patternSegment: string, pathSegment: string): boolean {
  if (isDotSegment(pathSegment) && !isDotSegment(patternSegment)) return false;

  const pattern = Array.from(patternSegment);
  const text = Array.from(pathSegment);
  let patternIndex = 0;
  let textIndex = 0;
  let starPatternIndex = -1;
  let starTextIndex = 0;

  while (textIndex < text.length) {
    const token = pattern[patternIndex];
    if (token === '*') {
      starPatternIndex = patternIndex;
      starTextIndex = textIndex;
      patternIndex += 1;
    } else if (token !== undefined && (token === '?' || token === text[textIndex])) {
      patternIndex += 1;
      textIndex += 1;
    } else if (starPatternIndex !== -1) {
      // Let the most recent `*` absorb one more character and retry.
      patternIndex = starPatternIndex + 1;
      starTextIndex += 1;
      textIndex = starTextIndex;
    } else {
      return false;
    }
  }
  while (pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

/**
 * Returns whether a repository-relative path matches a validated pattern.
 *
 * `reachable[i]` records that the pattern segments processed so far can
 * consume exactly the first `i` path segments, so matching stays linear in the
 * number of segments and never backtracks exponentially.
 */
export function matchesAllowPath(pattern: string, path: string): boolean {
  const pathSegments = path.split('/');
  const patternSegments = pattern.split('/');
  let reachable = Array.from({ length: pathSegments.length + 1 }, (_, index) => index === 0);

  patternSegments.forEach((patternSegment, patternIndex) => {
    const next = Array.from({ length: pathSegments.length + 1 }, () => false);
    if (patternSegment === DOUBLE_STAR) {
      const mayMatchNothing = patternIndex < patternSegments.length - 1;
      // `consumed` holds when some reachable position before `index` can be
      // extended to `index` through segments that are not dot segments.
      let consumed = false;
      for (let index = 0; index <= pathSegments.length; index += 1) {
        const previous = pathSegments[index - 1];
        if (index > 0 && previous !== undefined) {
          consumed = (consumed || reachable[index - 1] === true) && !isDotSegment(previous);
        }
        next[index] = consumed || (mayMatchNothing && reachable[index] === true);
      }
    } else {
      pathSegments.forEach((segment, index) => {
        if (reachable[index] === true && matchesSegment(patternSegment, segment)) {
          next[index + 1] = true;
        }
      });
    }
    reachable = next;
  });

  return reachable[pathSegments.length] === true;
}
