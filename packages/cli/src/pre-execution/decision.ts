import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { listEvalFileInputPaths } from '../configured-run/file-inputs.js';
import { AutoevalError } from '../errors/autoeval-error.js';
import { readSuiteManifest, type SuiteManifest } from '../suite/manifest.js';
import { MAX_EVIDENCE_BYTES, parseSuiteEvidence } from './evidence.js';
import {
  SYMBOLIC_LINK_MODE,
  findEnclosingCheckout,
  isInsideDirectory,
  matchesCommittedBlob,
  openGitRepository,
  resolveGitRunner,
  type GitChange,
  type GitRepository,
  type GitRunner,
  type SymbolicLink,
} from './git.js';
import { NODE_FILE_SYSTEM, resolveWithinCheckout, type LinkFileSystem } from './link-resolution.js';
import { matchesAllowPath } from './path-pattern.js';
import type { PreExecutionPolicy } from './policy.js';
import {
  changedProtectedFields,
  declaredEvalKey,
  evaluationMethodology,
  type ProtectedField,
} from './protected-fields.js';
import {
  collectSuiteState,
  type FingerprintOverrides,
  type SuiteState,
  type SuiteStateProblem,
} from './suite-state.js';

/**
 * Pre-execution decision for `suite gate`: ALLOW, EVALUATE, or BLOCK.
 *
 * Runs locally, before any credential is resolved. ALLOW requires both an
 * explicitly allowed change set and a still-valid statistical PASS for the same
 * configuration. Uncertainty about evidence or changes falls back to EVALUATE.
 * BLOCK stops a suite whose policy or inputs cannot be trusted.
 *
 * Checks run in this order and stop at the first conclusive one:
 *   1. No policy in the candidate or trusted manifest: not configured.
 *   2. Checkout root cannot be found, or an eval input is outside the
 *      checkout, not a committed file, or not the committed bytes: BLOCK,
 *      before any file whose location or commit is unverified is read. A file
 *      that cannot be read is checked once more, then left to step 3.
 *   3. Invalid eval configuration: the existing validation error (exit 2).
 *      An eval file that validation can read, although it or one of its
 *      inputs could not be read during step 2, changed meanwhile: BLOCK.
 *      Validation has read it by then, but nothing is sent.
 *   4. Trusted manifest missing, unusable, or inside the checkout; an
 *      approved eval file missing next to it; or a difference on a
 *      protected field, the evaluation methodology of an eval included:
 *      BLOCK.
 *   5. Evidence missing, inside the checkout, unreadable, malformed, of
 *      another version, without a repository identity to match, for another
 *      repository, workspace or suite, not covering every eval, from the
 *      future, or expired: EVALUATE.
 *   6. Evidence fingerprint or change detection unavailable, checkout not
 *      clean, evidence commit missing or not an ancestor, or a change that is
 *      not a plain file change: EVALUATE.
 *   7. A changed eval file or eval input, or a change outside `allowPaths`:
 *      EVALUATE.
 *   8. A changed path reached through a symbolic link: EVALUATE.
 *   9. Configuration fingerprint differs from the evidence: EVALUATE.
 *   Otherwise ALLOW.
 */

export type PreExecutionDecisionKind = 'ALLOW' | 'EVALUATE' | 'BLOCK';

export type PreExecutionReasonCode =
  | 'ALLOWED_CHANGES_WITH_VALID_EVIDENCE'
  | 'CONFIGURATION_INVALID'
  | 'TRUSTED_MANIFEST_MISSING'
  | 'TRUSTED_MANIFEST_INVALID'
  | 'TRUSTED_MANIFEST_INSIDE_CHECKOUT'
  | 'CHECKOUT_ROOT_UNAVAILABLE'
  | 'PROTECTED_FIELDS_CHANGED'
  | 'TRUSTED_EVAL_UNAVAILABLE'
  | 'INPUT_OUTSIDE_CHECKOUT'
  | 'INPUT_NOT_COMMITTED'
  | 'INPUT_CHANGED_DURING_CHECK'
  | 'EVIDENCE_NOT_PROVIDED'
  | 'EVIDENCE_INSIDE_CHECKOUT'
  | 'EVIDENCE_UNREADABLE'
  | 'EVIDENCE_UNSUPPORTED_VERSION'
  | 'EVIDENCE_INVALID'
  | 'REPOSITORY_IDENTITY_UNAVAILABLE'
  | 'EVIDENCE_REPOSITORY_MISMATCH'
  | 'EVIDENCE_FROM_FUTURE'
  | 'EVIDENCE_EXPIRED'
  | 'EVIDENCE_WORKSPACE_MISMATCH'
  | 'GIT_UNAVAILABLE'
  | 'SUITE_OUTSIDE_REPOSITORY'
  | 'INPUT_OUTSIDE_REPOSITORY'
  | 'INPUT_UNREADABLE'
  | 'EVIDENCE_SUITE_MISMATCH'
  | 'EVIDENCE_COVERAGE_MISMATCH'
  | 'CHECKOUT_NOT_CLEAN'
  | 'EVIDENCE_COMMIT_UNAVAILABLE'
  | 'EVIDENCE_COMMIT_NOT_ANCESTOR'
  | 'CHANGE_NOT_CLASSIFIABLE'
  | 'SYMLINK_CHANGE'
  | 'EVAL_INPUT_CHANGED'
  | 'CHANGE_NOT_ALLOWED'
  | 'EVIDENCE_FINGERPRINT_MISMATCH';

export type PreExecutionEvidenceReference = {
  /** `--prior-evidence` path as given. */
  file: string;
  commit: string;
  evaluatedAt: string;
};

export type PreExecutionDecision = {
  decision: PreExecutionDecisionKind;
  reasonCode: PreExecutionReasonCode;
  reason: string;
  evidence?: PreExecutionEvidenceReference;
  changedPathCount?: number;
  changedProtectedFields?: readonly ProtectedField[];
};

export type PreExecutionRequest = {
  manifestFile: string;
  manifest: SuiteManifest;
  trustedManifestFile?: string;
  priorEvidenceFile?: string;
  /** From `--repository-id` or the trusted CI environment; see `resolveRepositoryId`. */
  repositoryId?: string;
  overrides: FingerprintOverrides;
  backendOrigin: string;
  cliVersion: string;
  now: Date;
  /** Validates one eval file with the same rules `suite gate` applies before submitting it. */
  validateEvalFile: (file: string) => Promise<void>;
  git?: GitRunner;
  /** The file system calls used to follow symbolic links; tests replace them. */
  fileSystem?: LinkFileSystem;
};

export type PreExecutionOutcome =
  { configured: false } | { configured: true; decision: PreExecutionDecision };

const HOUR_MS = 3_600_000;
const ABSENT_MODE = '000000';
const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const CLASSIFIABLE_STATUSES = new Set(['A', 'D', 'M']);
const MAX_REPOSITORY_ID_LENGTH = 256;
const CONTROL_CHARACTER = /\p{Cc}/u;

type DecisionDetails = Omit<PreExecutionDecision, 'decision' | 'reasonCode' | 'reason'>;

function decided(
  decision: PreExecutionDecisionKind,
  reasonCode: PreExecutionReasonCode,
  reason: string,
  details: DecisionDetails = {},
): PreExecutionOutcome {
  return { configured: true, decision: { decision, reasonCode, reason, ...details } };
}

const block = (code: PreExecutionReasonCode, reason: string, details?: DecisionDetails) =>
  decided('BLOCK', code, reason, details);
const evaluate = (code: PreExecutionReasonCode, reason: string, details?: DecisionDetails) =>
  decided('EVALUATE', code, reason, details);

/** Returns a usable repository identifier, or `undefined` when the value is empty or unsafe. */
export function normalizeRepositoryId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_REPOSITORY_ID_LENGTH) return undefined;
  if (CONTROL_CHARACTER.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * An explicit `--repository-id` wins, for CI systems other than GitHub
 * Actions. Otherwise the identity is GitHub Actions' `GITHUB_REPOSITORY_ID`:
 * the repository's numeric ID, not its name.
 */
export function resolveRepositoryId(
  explicit: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return explicit === undefined
    ? normalizeRepositoryId(environment.GITHUB_REPOSITORY_ID)
    : normalizeRepositoryId(explicit);
}

type TrustedManifestReading =
  { status: 'valid'; manifest: SuiteManifest } | { status: 'invalid'; detail: string };

async function readTrustedManifest(file: string): Promise<TrustedManifestReading> {
  try {
    return { status: 'valid', manifest: await readSuiteManifest(file) };
  } catch (error) {
    return {
      status: 'invalid',
      detail: error instanceof AutoevalError ? error.message : 'it could not be read',
    };
  }
}

async function readBoundedText(file: string, maxBytes: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, 'r');
    if (!(await handle.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function gitRunnerFor(request: PreExecutionRequest): Promise<GitRunner | undefined> {
  if (request.git !== undefined) return request.git;
  try {
    return await resolveGitRunner(dirname(await realpath(request.manifestFile)));
  } catch {
    return undefined;
  }
}

/** The checkout being gated, and Git's view of it when Git can read it. */
type Checkout = { root: string; repository: GitRepository | undefined };

/**
 * Where the checkout being gated starts: Git's top level when it contains the
 * manifest, otherwise the nearest directory above the manifest that holds a
 * `.git` entry. `undefined` when neither exists, so the caller cannot mistake
 * an unknown boundary for a file being outside the checkout.
 */
async function findCheckout(
  manifestFile: string,
  runner: GitRunner | undefined,
): Promise<Checkout | undefined> {
  try {
    const manifestDirectory = dirname(await realpath(manifestFile));
    const repository =
      runner === undefined ? undefined : await openGitRepository(manifestDirectory, runner);
    if (repository !== undefined && isInsideDirectory(repository.root, manifestDirectory)) {
      return { root: repository.root, repository };
    }
    const root = await findEnclosingCheckout(manifestDirectory);
    return root === undefined ? undefined : { root, repository: undefined };
  } catch {
    return undefined;
  }
}

async function isInsideRepository(repositoryRoot: string, file: string): Promise<boolean> {
  try {
    return isInsideDirectory(repositoryRoot, await realpath(file));
  } catch {
    return false;
  }
}

/** Paths come from the checkout under evaluation; quoting keeps control characters out of logs. */
function quote(path: string): string {
  return JSON.stringify(path);
}

type InputLocation =
  | { kind: 'inside'; repositoryPath: string }
  | { kind: 'outside' }
  /** Nothing is there; validation reports the missing file. */
  | { kind: 'missing' };

function resolveOptions(fileSystem: LinkFileSystem | undefined) {
  return fileSystem === undefined ? {} : { fileSystem };
}

/**
 * Where an eval would read `path`, without reading it. Links are followed one
 * segment at a time, and a Windows network path outside the checkout is
 * never touched, because resolving it would already connect to the other
 * machine. Anything that exists but cannot be followed safely, such as a
 * link to nowhere, counts as outside.
 */
async function locateInput(
  checkoutRoot: string,
  path: string,
  fileSystem: LinkFileSystem | undefined,
): Promise<InputLocation> {
  const resolution = await resolveWithinCheckout(checkoutRoot, path, resolveOptions(fileSystem));
  switch (resolution.kind) {
    case 'inside':
      return { kind: 'inside', repositoryPath: resolution.repositoryPath };
    case 'missing': {
      if (!isInsideDirectory(checkoutRoot, resolution.path)) return { kind: 'outside' };
      try {
        // The path itself exists, so a link along the way leads nowhere.
        await (fileSystem ?? { lstat }).lstat(resolve(path));
        return { kind: 'outside' };
      } catch (error) {
        return isMissingPath(error) ? { kind: 'missing' } : { kind: 'outside' };
      }
    }
    case 'outside':
    case 'unresolvable':
      return { kind: 'outside' };
  }
}

type InputFinding = {
  code: 'INPUT_OUTSIDE_CHECKOUT' | 'INPUT_NOT_COMMITTED' | 'GIT_UNAVAILABLE';
  reason: string;
};

const INPUT_VERIFICATION_UNAVAILABLE: InputFinding = {
  code: 'GIT_UNAVAILABLE',
  reason: 'Git could not verify that the eval inputs are regular files in the checked-out commit.',
};

function outsideCheckout(path: string): InputFinding {
  return {
    code: 'INPUT_OUTSIDE_CHECKOUT',
    reason: `${quote(path)} is outside the checkout being gated. An eval may only read files committed to the repository, so a file from elsewhere on this machine is never read or sent.`,
  };
}

function notCommitted(path: string): InputFinding {
  return {
    code: 'INPUT_NOT_COMMITTED',
    reason: `${quote(path)} is not a file committed in the checked-out commit. An eval may only read committed files, so an untracked or ignored file, or anything under .git, is never read or sent.`,
  };
}

function modifiedInput(path: string): InputFinding {
  return {
    code: 'INPUT_NOT_COMMITTED',
    reason: `${quote(path)} differs from the file committed in the checked-out commit. An eval may only read committed content, so an uncommitted edit to a tracked file is never read or sent.`,
  };
}

/** A file an eval would read: the path it reads and where that leads in the checkout. */
type LocatedInput = { path: string; repositoryPath: string };

/**
 * No artifact can be larger: validation allows 2,000,000 characters, at most
 * 4 bytes each in UTF-8. A larger referenced file is left to validation,
 * which rejects it, instead of being read in full here.
 */
const MAX_REFERENCED_FILE_BYTES = 8_000_000;

type InputVerification = {
  finding?: InputFinding;
  /**
   * Eval files whose inputs could not all be verified, because the file or
   * one of its inputs was missing or could not be read at the time.
   * Validation runs next and reports such a file; if it does not, the file
   * changed during the check.
   */
  unverified: readonly string[];
};

/**
 * Checks that every eval file, then every file the eval files reference, is
 * inside the checkout and holds exactly the bytes committed in the
 * checked-out commit. Each file is read once; an eval file's references are
 * listed from the bytes that were verified.
 */
async function verifyInputs(
  manifest: SuiteManifest,
  checkout: Checkout,
  fileSystem: LinkFileSystem | undefined,
): Promise<InputVerification> {
  const repository = checkout.repository;
  const head = await repository?.headCommit();
  if (repository === undefined || head === undefined) {
    return { finding: INPUT_VERIFICATION_UNAVAILABLE, unverified: [] };
  }
  const unverified = new Set<string>();

  /** Where `path` leads, a finding, or `undefined` when nothing is there. */
  const locate = async (path: string): Promise<LocatedInput | InputFinding | undefined> => {
    const location = await locateInput(checkout.root, path, fileSystem);
    if (location.kind === 'outside') return outsideCheckout(path);
    if (location.kind === 'missing') return undefined;
    if (location.repositoryPath.split('/').some((segment) => segment.toLowerCase() === '.git')) {
      return notCommitted(path);
    }
    return { path, repositoryPath: location.repositoryPath };
  };

  /**
   * Reads each distinct file once; any file that is not the committed bytes
   * is a finding. A file that cannot be read, or is larger than `maxBytes`,
   * is left out of the result, and the caller marks it unverified.
   */
  const readCommitted = async (
    files: readonly LocatedInput[],
    maxBytes?: number,
  ): Promise<InputFinding | Map<LocatedInput, Buffer>> => {
    const objects = await repository.committedFileObjects(head, [
      ...new Set(files.map((file) => file.repositoryPath)),
    ]);
    if (objects === undefined) return INPUT_VERIFICATION_UNAVAILABLE;
    const committed: [LocatedInput, string][] = [];
    for (const file of files) {
      const objectId = objects.get(file.repositoryPath);
      if (objectId === undefined) return notCommitted(file.path);
      committed.push([file, objectId]);
    }
    const verified = new Map<string, Buffer | undefined>();
    const contents = new Map<LocatedInput, Buffer>();
    for (const [file, objectId] of committed) {
      if (!verified.has(file.repositoryPath)) {
        let content: Buffer | undefined;
        try {
          if (maxBytes === undefined || (await stat(file.path)).size <= maxBytes) {
            content = await readFile(file.path);
          }
        } catch {
          content = undefined;
        }
        if (content !== undefined && !matchesCommittedBlob(objectId, content)) {
          return modifiedInput(file.path);
        }
        verified.set(file.repositoryPath, content);
      }
      const content = verified.get(file.repositoryPath);
      if (content !== undefined) contents.set(file, content);
    }
    return contents;
  };

  const evals: LocatedInput[] = [];
  for (const evalFile of manifest.evalFiles) {
    const located = await locate(evalFile);
    if (located === undefined) {
      unverified.add(evalFile);
    } else if ('code' in located) {
      return { finding: located, unverified: [] };
    } else {
      evals.push(located);
    }
  }
  const evalContents = await readCommitted(evals);
  if (!(evalContents instanceof Map)) return { finding: evalContents, unverified: [] };

  const references: LocatedInput[] = [];
  const owners = new Map<LocatedInput, string>();
  for (const evalFile of evals) {
    const content = evalContents.get(evalFile);
    let parsed: unknown;
    try {
      if (content === undefined) throw new Error('unreadable');
      parsed = JSON.parse(content.toString('utf8')) as unknown;
    } catch {
      unverified.add(evalFile.path);
      continue;
    }
    const listed = listEvalFileInputPaths(parsed, dirname(resolve(evalFile.path)));
    const inputs = [
      ...(listed.artifactFile === undefined ? [] : [listed.artifactFile]),
      ...listed.referenceDocumentFiles,
    ];
    for (const input of inputs) {
      const located = await locate(input);
      if (located === undefined) {
        unverified.add(evalFile.path);
      } else if ('code' in located) {
        return { finding: located, unverified: [] };
      } else {
        references.push(located);
        owners.set(located, evalFile.path);
      }
    }
  }
  const referenceContents = await readCommitted(references, MAX_REFERENCED_FILE_BYTES);
  if (!(referenceContents instanceof Map)) return { finding: referenceContents, unverified: [] };
  for (const [reference, owner] of owners) {
    if (!referenceContents.has(reference)) unverified.add(owner);
  }
  return { unverified: [...unverified] };
}

type MethodologyComparison =
  { kind: 'compared'; changed: readonly string[] } | { kind: 'unavailable'; reason: string };

async function readEvalMethodology(
  file: string,
  judgeModelIdOverride: string | undefined,
): Promise<string | undefined> {
  try {
    return evaluationMethodology(
      JSON.parse((await readFile(file)).toString('utf8')) as unknown,
      judgeModelIdOverride,
    );
  } catch {
    return undefined;
  }
}

/**
 * Compares the evaluation methodology of each eval with its approved copy,
 * which sits at the path the trusted manifest lists, relative to it. An eval
 * the trusted manifest does not list is new; suite membership covers it.
 */
async function compareMethodology(
  candidate: SuiteManifest,
  trusted: SuiteManifest,
  checkoutRoot: string,
  judgeModelIdOverride: string | undefined,
): Promise<MethodologyComparison> {
  const approvedFiles = new Map(
    trusted.entries.map((entry) => [declaredEvalKey(entry), entry.file]),
  );
  const changed: string[] = [];
  const compared = new Set<string>();
  for (const entry of candidate.entries) {
    const key = declaredEvalKey(entry);
    const approvedFile = approvedFiles.get(key);
    if (approvedFile === undefined || compared.has(key)) continue;
    compared.add(key);
    if (await isInsideRepository(checkoutRoot, approvedFile)) {
      return {
        kind: 'unavailable',
        reason: `The approved copy of ${quote(key)} that the trusted manifest lists is inside the checkout being gated, so it cannot show the approved evaluation methodology. Store the eval files of the approved commit together with the trusted manifest, outside the checkout.`,
      };
    }
    const approved = await readEvalMethodology(approvedFile, judgeModelIdOverride);
    if (approved === undefined) {
      return {
        kind: 'unavailable',
        reason: `No valid approved copy of ${quote(key)} was found next to the trusted manifest, so its evaluation methodology cannot be verified. Store the eval files of the approved commit together with the trusted manifest, at the paths it lists.`,
      };
    }
    if ((await readEvalMethodology(entry.file, judgeModelIdOverride)) !== approved) {
      changed.push(key);
    }
  }
  return { kind: 'compared', changed };
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `true` when the path or one of its parent directories is a symbolic link in the checkout. */
async function traversesSymbolicLink(
  repositoryRoot: string,
  repositoryPath: string,
): Promise<boolean | undefined> {
  let current = repositoryRoot;
  for (const segment of repositoryPath.split('/')) {
    current = join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      return isMissingPath(error) ? false : undefined;
    }
  }
  return false;
}

/**
 * The checkout as committed, for following committed links: a path Git
 * records as a symbolic link reads as that link, with the target Git
 * recorded, even where the checkout stores links as plain files (Windows
 * without symbolic link support). Every other path is looked up on disk.
 */
function committedLinkFileSystem(
  repositoryRoot: string,
  links: readonly SymbolicLink[],
  base: LinkFileSystem,
): LinkFileSystem {
  const key = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
  const targets = new Map(
    links.map((link) => [key(join(repositoryRoot, ...link.path.split('/'))), link.target]),
  );
  return {
    lstat: async (path) =>
      targets.has(key(path)) ? { isSymbolicLink: () => true } : base.lstat(path),
    readlink: async (path) => targets.get(key(path)) ?? base.readlink(path),
    ...(base.realpath === undefined ? {} : { realpath: base.realpath }),
  };
}

type LinkReach =
  /** `''` means the repository root. */
  { kind: 'path'; repositoryPath: string } | { kind: 'none' } | { kind: 'unknown' };

/**
 * What a committed symbolic link leads to in the checkout, followed the way
 * the operating system running the gate follows it: through any further
 * links, with `..` applied after each link is followed, and on Linux and
 * macOS with a target such as `C:\notes.md` read as a relative path.
 */
async function linkReach(
  repositoryRoot: string,
  link: SymbolicLink,
  fileSystem: LinkFileSystem,
): Promise<LinkReach> {
  const resolution = await resolveWithinCheckout(
    repositoryRoot,
    join(repositoryRoot, ...link.path.split('/')),
    { fileSystem },
  );
  switch (resolution.kind) {
    case 'inside':
      return { kind: 'path', repositoryPath: resolution.repositoryPath };
    case 'missing':
      // Nothing is there now; count the path it would reach.
      return isInsideDirectory(repositoryRoot, resolution.path)
        ? {
            kind: 'path',
            repositoryPath: relative(repositoryRoot, resolution.path)
              .split(sep)
              .filter((segment) => segment !== '')
              .join('/'),
          }
        : { kind: 'none' };
    case 'outside':
      return { kind: 'none' };
    case 'unresolvable':
      return { kind: 'unknown' };
  }
}

function isSameOrInside(path: string, directory: string): boolean {
  return directory === '' || path === directory || path.startsWith(`${directory}/`);
}

type ChangeFinding = { code: PreExecutionReasonCode; reason: string };

/**
 * Classifies the changes since the evidence commit. Checks that need no I/O
 * run first; the symbolic link checks run only for a change set that would
 * otherwise be allowed.
 */
async function classifyChanges(
  changes: readonly GitChange[],
  state: SuiteState,
  policy: PreExecutionPolicy,
  fileSystem: LinkFileSystem | undefined,
): Promise<ChangeFinding | undefined> {
  for (const change of changes) {
    const modes = [change.sourceMode, change.destinationMode];
    if (modes.includes(SYMBOLIC_LINK_MODE)) {
      return { code: 'SYMLINK_CHANGE', reason: `${quote(change.path)} is a symbolic link change.` };
    }
    const hasFileModes = modes.every(
      (mode) => mode === ABSENT_MODE || REGULAR_FILE_MODES.has(mode),
    );
    if (!hasFileModes || !CLASSIFIABLE_STATUSES.has(change.status)) {
      return {
        code: 'CHANGE_NOT_CLASSIFIABLE',
        reason: `${quote(change.path)} is not a plain file change (status ${change.status}, mode ${change.sourceMode} to ${change.destinationMode}).`,
      };
    }
  }

  const changedInput = changes.find((change) => state.inputPaths.has(change.path));
  if (changedInput !== undefined) {
    return {
      code: 'EVAL_INPUT_CHANGED',
      reason: `${quote(changedInput.path)} is an eval file or a file an eval references, so the suite must be evaluated.`,
    };
  }

  const unallowed = changes.find(
    (change) => !policy.allowPaths.some((pattern) => matchesAllowPath(pattern, change.path)),
  );
  if (unallowed !== undefined) {
    return {
      code: 'CHANGE_NOT_ALLOWED',
      reason: `${quote(unallowed.path)} is not covered by preExecution.allowPaths.`,
    };
  }
  if (changes.length === 0) return undefined;

  // An allowed file can still be what an unchanged link elsewhere, such as a
  // prompt file, resolves to.
  const links = await state.repository.listSymbolicLinks(state.headCommit);
  if (links === undefined) {
    return {
      code: 'CHANGE_NOT_CLASSIFIABLE',
      reason: 'The symbolic links in the checked-out commit could not be read.',
    };
  }
  const committed = committedLinkFileSystem(
    state.repository.root,
    links,
    fileSystem ?? NODE_FILE_SYSTEM,
  );
  for (const link of links) {
    const reach = await linkReach(state.repository.root, link, committed);
    if (reach.kind === 'unknown') {
      return {
        code: 'CHANGE_NOT_CLASSIFIABLE',
        reason: `The symbolic link ${quote(link.path)} could not be followed safely.`,
      };
    }
    if (reach.kind === 'none') continue;
    const reached = changes.find((change) => isSameOrInside(change.path, reach.repositoryPath));
    if (reached !== undefined) {
      return {
        code: 'SYMLINK_CHANGE',
        reason: `${quote(reached.path)} is reached through the symbolic link ${quote(link.path)}.`,
      };
    }
  }

  for (const change of changes) {
    const traversesLink = await traversesSymbolicLink(state.repository.root, change.path);
    if (traversesLink === true) {
      return {
        code: 'SYMLINK_CHANGE',
        reason: `${quote(change.path)} is reached through a symbolic link in the checkout.`,
      };
    }
    if (traversesLink === undefined) {
      return {
        code: 'CHANGE_NOT_CLASSIFIABLE',
        reason: `${quote(change.path)} could not be inspected.`,
      };
    }
  }
  return undefined;
}

const STATE_PROBLEM_CODES: Readonly<Record<SuiteStateProblem, PreExecutionReasonCode>> = {
  git_unavailable: 'GIT_UNAVAILABLE',
  suite_outside_repository: 'SUITE_OUTSIDE_REPOSITORY',
  input_outside_repository: 'INPUT_OUTSIDE_REPOSITORY',
  input_unreadable: 'INPUT_UNREADABLE',
};

function sameSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function formatHours(milliseconds: number): string {
  return (milliseconds / HOUR_MS).toFixed(1);
}

export async function decidePreExecution(
  request: PreExecutionRequest,
): Promise<PreExecutionOutcome> {
  const candidatePolicy = request.manifest.preExecution;
  const trustedFile = request.trustedManifestFile;
  if (trustedFile === undefined && candidatePolicy === undefined) return { configured: false };

  const trusted = trustedFile === undefined ? undefined : await readTrustedManifest(trustedFile);
  if (
    trusted?.status === 'valid' &&
    trusted.manifest.preExecution === undefined &&
    candidatePolicy === undefined
  ) {
    return { configured: false };
  }

  // Validation reads every eval input, so where they are is checked first.
  const gitRunner = await gitRunnerFor(request);
  const checkout = await findCheckout(request.manifestFile, gitRunner);
  if (checkout === undefined) {
    return block(
      'CHECKOUT_ROOT_UNAVAILABLE',
      'Neither Git nor a .git entry shows where the checkout being gated starts, so neither the trusted manifest nor the eval inputs can be shown to be in the right place.',
    );
  }
  let inputs = await verifyInputs(request.manifest, checkout, request.fileSystem);
  // Another process may have held a file for a moment, so try once more.
  if (inputs.finding === undefined && inputs.unverified.length > 0) {
    inputs = await verifyInputs(request.manifest, checkout, request.fileSystem);
  }
  if (inputs.finding !== undefined) return block(inputs.finding.code, inputs.finding.reason);

  // Invalid configuration keeps its existing validation error and exit code 2.
  for (const file of request.manifest.evalFiles) await request.validateEvalFile(file);

  // Validation could read what the check could not a moment earlier, so the
  // inputs it would send were never verified.
  const [changedDuringCheck] = inputs.unverified;
  if (changedDuringCheck !== undefined) {
    return block(
      'INPUT_CHANGED_DURING_CHECK',
      `${quote(changedDuringCheck)} or a file it references could not be read, twice, while the eval inputs were being checked, but validation could read it right after. Its inputs were not verified, so nothing is sent.`,
    );
  }

  if (trustedFile === undefined || trusted === undefined) {
    return block(
      'TRUSTED_MANIFEST_MISSING',
      'preExecution is configured, but no --trusted-manifest was supplied to verify it against.',
    );
  }
  if (trusted.status === 'invalid') {
    return block(
      'TRUSTED_MANIFEST_INVALID',
      `The trusted manifest cannot be used: ${trusted.detail}`,
    );
  }

  if (await isInsideRepository(checkout.root, trustedFile)) {
    return block(
      'TRUSTED_MANIFEST_INSIDE_CHECKOUT',
      'The trusted manifest is inside the checkout being gated. Supply a copy of the approved base manifest stored outside the checkout.',
    );
  }

  const methodology = await compareMethodology(
    request.manifest,
    trusted.manifest,
    checkout.root,
    request.overrides.judgeModelId,
  );
  if (methodology.kind === 'unavailable') {
    return block('TRUSTED_EVAL_UNAVAILABLE', methodology.reason);
  }
  const changedFields = changedProtectedFields(
    request.manifest,
    trusted.manifest,
    request.overrides.workspaceId,
  );
  if (methodology.changed.length > 0) changedFields.push('evaluation methodology');
  if (changedFields.length > 0) {
    const evals =
      methodology.changed.length === 0
        ? ''
        : ` (the evaluation methodology of ${methodology.changed.map(quote).join(', ')})`;
    return block(
      'PROTECTED_FIELDS_CHANGED',
      `The suite changes ${changedFields.join(', ')}${evals} relative to the trusted baseline. These changes need review and an updated trusted baseline.`,
      { changedProtectedFields: changedFields },
    );
  }
  const policy = trusted.manifest.preExecution;
  if (policy === undefined) return { configured: false };

  const evidenceFile = request.priorEvidenceFile;
  if (evidenceFile === undefined) {
    return evaluate('EVIDENCE_NOT_PROVIDED', 'No --prior-evidence was supplied.');
  }
  if (await isInsideRepository(checkout.root, evidenceFile)) {
    return evaluate(
      'EVIDENCE_INSIDE_CHECKOUT',
      'The evidence file is inside the checkout being gated. Only evidence from a trusted CI run, stored outside the checkout, is reused.',
    );
  }
  const evidenceText = await readBoundedText(evidenceFile, MAX_EVIDENCE_BYTES);
  if (evidenceText === undefined) {
    return evaluate(
      'EVIDENCE_UNREADABLE',
      'The evidence file could not be read as a UTF-8 regular file of at most 1 MiB.',
    );
  }
  const reading = parseSuiteEvidence(evidenceText);
  if (reading.status === 'unsupported_version') {
    return evaluate(
      'EVIDENCE_UNSUPPORTED_VERSION',
      'The evidence uses an unsupported schemaVersion.',
    );
  }
  if (reading.status === 'invalid') {
    return evaluate(
      'EVIDENCE_INVALID',
      `The evidence is not a valid statistical PASS record: ${reading.detail}.`,
    );
  }
  const evidence = reading.evidence;
  const reference: DecisionDetails = {
    evidence: { file: evidenceFile, commit: evidence.commit, evaluatedAt: evidence.evaluatedAt },
  };

  if (request.repositoryId === undefined) {
    return evaluate(
      'REPOSITORY_IDENTITY_UNAVAILABLE',
      'No repository identity is available. Pass --repository-id, or run where GITHUB_REPOSITORY_ID is set.',
      reference,
    );
  }
  if (evidence.repository !== request.repositoryId) {
    return evaluate(
      'EVIDENCE_REPOSITORY_MISMATCH',
      'The evidence was recorded for a different repository.',
      reference,
    );
  }

  const nowMs = request.now.getTime();
  if (reading.evaluatedAtMs > nowMs) {
    return evaluate(
      'EVIDENCE_FROM_FUTURE',
      'The evidence is dated in the future and cannot be trusted.',
      reference,
    );
  }
  const ageMs = nowMs - reading.evaluatedAtMs;
  if (ageMs > policy.evidenceMaxAgeHours * HOUR_MS) {
    return evaluate(
      'EVIDENCE_EXPIRED',
      `The evidence is ${formatHours(ageMs)} hours old; preExecution.evidenceMaxAgeHours is ${policy.evidenceMaxAgeHours}.`,
      reference,
    );
  }

  const workspaceId = request.overrides.workspaceId ?? request.manifest.workspaceId;
  if (evidence.workspaceId !== workspaceId) {
    return evaluate(
      'EVIDENCE_WORKSPACE_MISMATCH',
      'The evidence was recorded for a different workspace.',
      reference,
    );
  }

  const stateOutcome = await collectSuiteState({
    manifestFile: request.manifestFile,
    manifest: request.manifest,
    preExecution: policy,
    overrides: request.overrides,
    backendOrigin: request.backendOrigin,
    cliVersion: request.cliVersion,
    ...(gitRunner === undefined ? {} : { git: gitRunner }),
  });
  if (!stateOutcome.ok) {
    return evaluate(
      STATE_PROBLEM_CODES[stateOutcome.problem],
      `${stateOutcome.detail}.`,
      reference,
    );
  }
  const state = stateOutcome.state;

  if (evidence.suiteFile !== state.suiteFile) {
    return evaluate(
      'EVIDENCE_SUITE_MISMATCH',
      'The evidence was recorded for a different suite manifest.',
      reference,
    );
  }
  if (
    !sameSequence(
      evidence.evals.map((entry) => entry.file),
      state.evalFiles,
    )
  ) {
    return evaluate(
      'EVIDENCE_COVERAGE_MISMATCH',
      'The evidence does not cover exactly the evals in the current suite.',
      reference,
    );
  }

  if (!state.isClean) {
    return evaluate(
      'CHECKOUT_NOT_CLEAN',
      'The checkout has uncommitted or untracked changes, so the commit does not describe what would be evaluated.',
      reference,
    );
  }
  if ((await state.repository.hasCommit(evidence.commit)) !== true) {
    return evaluate(
      'EVIDENCE_COMMIT_UNAVAILABLE',
      'The evidence commit is not in the local Git history. Fetch full history before gating.',
      reference,
    );
  }
  const isAncestor = await state.repository.isAncestor(evidence.commit, state.headCommit);
  if (isAncestor === undefined) {
    return evaluate('GIT_UNAVAILABLE', 'Git could not compare the two commits.', reference);
  }
  if (!isAncestor) {
    return evaluate(
      'EVIDENCE_COMMIT_NOT_ANCESTOR',
      'The evidence commit is not an ancestor of the checked-out commit.',
      reference,
    );
  }

  const listing = await state.repository.listChanges(evidence.commit, state.headCommit);
  if (listing.kind === 'unavailable') {
    return evaluate(
      'GIT_UNAVAILABLE',
      'Git could not list the changes since the evidence commit.',
      reference,
    );
  }
  if (listing.kind === 'unclassifiable') {
    return evaluate(
      'CHANGE_NOT_CLASSIFIABLE',
      `The changes cannot be classified: ${listing.detail}.`,
      reference,
    );
  }
  const changedPathCount = new Set(listing.changes.map((change) => change.path)).size;
  const finding = await classifyChanges(listing.changes, state, policy, request.fileSystem);
  if (finding !== undefined) {
    return evaluate(finding.code, finding.reason, { ...reference, changedPathCount });
  }

  if (evidence.configurationFingerprint !== state.configurationFingerprint) {
    return evaluate(
      'EVIDENCE_FINGERPRINT_MISMATCH',
      'The configuration fingerprint differs from the evidence: an eval file, eval input, gate or pre-execution policy, workspace, model override, backend, or CLI version changed.',
      { ...reference, changedPathCount },
    );
  }

  return decided(
    'ALLOW',
    'ALLOWED_CHANGES_WITH_VALID_EVIDENCE',
    `All ${changedPathCount} changed path(s) are allowed by preExecution.allowPaths, and the statistical PASS from ${evidence.evaluatedAt} still applies.`,
    { ...reference, changedPathCount },
  );
}
