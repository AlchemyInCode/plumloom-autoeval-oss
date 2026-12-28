import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { listEvalFileInputPaths, type InputReader } from '../configured-run/file-inputs.js';
import { AutoevalError } from '../errors/autoeval-error.js';
import { parseSuiteManifest, type SuiteManifest } from '../suite/manifest.js';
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
import {
  NODE_FILE_SYSTEM,
  readLocalFile,
  readResolvedFile,
  resolveWithinCheckout,
  type InsideResolution,
  type LinkFileSystem,
} from './link-resolution.js';
import { matchesAllowPath } from './path-pattern.js';
import type { PreExecutionPolicy } from './policy.js';
import {
  changedProtectedFields,
  declaredEvalKey,
  evaluationMethodology,
  evaluationTestData,
  isScenarioEval,
  type EvalProtectedField,
  type ProtectedField,
} from './protected-fields.js';
import {
  collectSuiteState,
  toRepositoryPath,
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
 *      checkout, not a committed file, not a regular file, not the committed
 *      bytes, or not the file its path led to when it was opened: BLOCK,
 *      before any file whose location or commit is unverified is read. Each
 *      file is read once, through the handle that was checked; a file that
 *      cannot be read is checked once more. From here on the verified bytes
 *      are all that is read: validation, the comparisons below, and the
 *      evaluations an EVALUATE decision leads to use them.
 *   3. Invalid eval configuration, an input that could not be read included:
 *      the existing validation error (exit 2).
 *   4. Trusted manifest missing, unusable, or inside the checkout; an
 *      approved eval file, or a file it references, missing next to it; or a
 *      difference on a protected field, the evaluation methodology and test
 *      data of an eval included: BLOCK.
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
  /**
   * Validates one eval file with the same rules `suite gate` applies before
   * submitting it, reading the eval file and its inputs through `readInput`.
   */
  validateEvalFile: (file: string, readInput: InputReader) => Promise<void>;
  git?: GitRunner;
  /** The file system calls used to follow symbolic links; tests replace them. */
  fileSystem?: LinkFileSystem;
};

export type PreExecutionOutcome =
  | { configured: false }
  | {
      configured: true;
      decision: PreExecutionDecision;
      /**
       * For an EVALUATE decision: the eval inputs as the check verified them.
       * The evaluations read these bytes instead of the files on disk.
       */
      readInput?: InputReader;
    };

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

/** Read like any other file the gate reads: only a regular file, never through a link to a network path. */
async function readTrustedManifest(file: string): Promise<TrustedManifestReading> {
  const reading = await readLocalFile(file);
  switch (reading.kind) {
    case 'read':
      break;
    case 'missing':
    case 'unreadable':
      return {
        status: 'invalid',
        detail: `Suite manifest was not found or could not be read: ${file}`,
      };
    case 'changed':
      return { status: 'invalid', detail: 'it changed while it was being read' };
    default:
      return {
        status: 'invalid',
        detail:
          'it is not a regular file, or it is reached through a symbolic link that cannot be followed safely, such as one to a network path',
      };
  }
  try {
    return {
      status: 'valid',
      manifest: parseSuiteManifest(reading.content.toString('utf8'), file),
    };
  } catch (error) {
    return {
      status: 'invalid',
      detail: error instanceof AutoevalError ? error.message : 'it could not be read',
    };
  }
}

/** A regular file of at most `maxBytes`, as strict UTF-8; `undefined` otherwise. */
async function readBoundedText(file: string, maxBytes: number): Promise<string | undefined> {
  const reading = await readLocalFile(file, { maxBytes });
  if (reading.kind !== 'read') return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(reading.content);
  } catch {
    return undefined;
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

function resolveOptions(fileSystem: LinkFileSystem | undefined) {
  return fileSystem === undefined ? {} : { fileSystem };
}

type InputFinding = {
  code:
    | 'INPUT_OUTSIDE_CHECKOUT'
    | 'INPUT_NOT_COMMITTED'
    | 'INPUT_CHANGED_DURING_CHECK'
    | 'GIT_UNAVAILABLE';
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

function notRegularFile(path: string): InputFinding {
  return {
    code: 'INPUT_NOT_COMMITTED',
    reason: `${quote(path)} is not a regular file in the working tree, so it is not the file committed in the checked-out commit. Only regular files are read, so a directory, FIFO, or device is never read or sent.`,
  };
}

function changedWhileOpened(path: string): InputFinding {
  return {
    code: 'INPUT_CHANGED_DURING_CHECK',
    reason: `${quote(path)} changed while it was being checked: the file opened was not the file its path led to a moment before. Nothing was read from it, and nothing is sent.`,
  };
}

/** A file an eval would read: the path it reads it through, and where that path led. */
type LocatedInput = { path: string; resolution: InsideResolution };

/**
 * No artifact can be larger: validation allows 2,000,000 characters, at most
 * 4 bytes each in UTF-8. A larger referenced file is left unread, and
 * validation reports it as too large.
 */
const MAX_REFERENCED_FILE_BYTES = 8_000_000;

type InputVerification = {
  finding?: InputFinding;
  /**
   * Eval files whose inputs could not all be verified, because the file or
   * one of its inputs was missing or could not be read at the time.
   * Validation runs next and reports such a file, since it reads only what
   * was verified.
   */
  unverified: readonly string[];
  /**
   * The verified bytes of each eval file and each file it references, by the
   * path the eval reads it through. Nothing reads these files again.
   */
  contents: ReadonlyMap<string, Buffer>;
  /** Referenced paths left unread because they are larger than any eval input can be. */
  oversized: ReadonlySet<string>;
};

function failedVerification(finding: InputFinding): InputVerification {
  return { finding, unverified: [], contents: new Map(), oversized: new Set() };
}

/**
 * Checks that every eval file, then every file the eval files reference, is
 * inside the checkout, committed, a regular file, and exactly the committed
 * bytes. Each file is read once, through a handle opened on the file its path
 * led to; an eval file's references are listed from the bytes that were
 * verified.
 */
async function verifyInputs(
  manifest: SuiteManifest,
  checkout: Checkout,
  fileSystem: LinkFileSystem | undefined,
): Promise<InputVerification> {
  const repository = checkout.repository;
  const head = await repository?.headCommit();
  if (repository === undefined || head === undefined) {
    return failedVerification(INPUT_VERIFICATION_UNAVAILABLE);
  }
  const unverified = new Set<string>();
  const contents = new Map<string, Buffer>();
  const oversized = new Set<string>();

  /**
   * Where `path` leads, without reading it, or a finding; `undefined` when
   * nothing is there. Links are followed one segment at a time, and a Windows
   * network path outside the checkout is never touched. Anything that exists
   * but cannot be followed safely, such as a link to nowhere, is outside.
   */
  const locate = async (path: string): Promise<LocatedInput | InputFinding | undefined> => {
    const resolution = await resolveWithinCheckout(checkout.root, path, resolveOptions(fileSystem));
    switch (resolution.kind) {
      case 'inside':
        if (
          resolution.repositoryPath.split('/').some((segment) => segment.toLowerCase() === '.git')
        ) {
          return notCommitted(path);
        }
        return { path, resolution };
      case 'missing': {
        if (!isInsideDirectory(checkout.root, resolution.path)) return outsideCheckout(path);
        try {
          // The path itself exists, so a link along the way leads nowhere.
          // Asked as written: `..` means what the operating system says it means.
          await (fileSystem ?? { lstat }).lstat(path);
          return outsideCheckout(path);
        } catch (error) {
          return isMissingPath(error) ? undefined : outsideCheckout(path);
        }
      }
      case 'outside':
      case 'unresolvable':
        return outsideCheckout(path);
    }
  };

  /**
   * Reads each distinct file once; any file that is not a regular file, not
   * the file its path led to, or not the committed bytes is a finding. A file
   * that cannot be read, or is larger than `maxBytes`, is left out of the
   * result, and the caller marks it unverified.
   */
  const readCommitted = async (
    files: readonly LocatedInput[],
    maxBytes?: number,
  ): Promise<InputFinding | Map<LocatedInput, Buffer>> => {
    const objects = await repository.committedFileObjects(head, [
      ...new Set(files.map((file) => file.resolution.repositoryPath)),
    ]);
    if (objects === undefined) return INPUT_VERIFICATION_UNAVAILABLE;
    const committed: [LocatedInput, string][] = [];
    for (const file of files) {
      const objectId = objects.get(file.resolution.repositoryPath);
      if (objectId === undefined) return notCommitted(file.path);
      committed.push([file, objectId]);
    }
    const verified = new Map<string, Buffer | undefined>();
    const tooLarge = new Set<string>();
    const result = new Map<LocatedInput, Buffer>();
    for (const [file, objectId] of committed) {
      const key = file.resolution.repositoryPath;
      if (!verified.has(key)) {
        const reading = await readResolvedFile(
          file.resolution,
          maxBytes === undefined ? {} : { maxBytes },
        );
        let content: Buffer | undefined;
        switch (reading.kind) {
          case 'read':
            content = reading.content;
            break;
          case 'not_regular_file':
            return notRegularFile(file.path);
          case 'changed':
            return changedWhileOpened(file.path);
          case 'too_large':
            tooLarge.add(key);
            break;
          default:
            break;
        }
        if (content !== undefined && !matchesCommittedBlob(objectId, content)) {
          return modifiedInput(file.path);
        }
        verified.set(key, content);
      }
      const content = verified.get(key);
      if (content !== undefined) result.set(file, content);
      else if (tooLarge.has(key)) oversized.add(file.path);
    }
    return result;
  };

  const evals: LocatedInput[] = [];
  for (const evalFile of manifest.evalFiles) {
    const located = await locate(evalFile);
    if (located === undefined) {
      unverified.add(evalFile);
    } else if ('code' in located) {
      return failedVerification(located);
    } else {
      evals.push(located);
    }
  }
  const evalContents = await readCommitted(evals);
  if (!(evalContents instanceof Map)) return failedVerification(evalContents);

  const references: LocatedInput[] = [];
  const owners = new Map<LocatedInput, string>();
  for (const evalFile of evals) {
    const content = evalContents.get(evalFile);
    if (content === undefined) {
      unverified.add(evalFile.path);
      continue;
    }
    contents.set(evalFile.path, content);
    let parsed: unknown;
    try {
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
        return failedVerification(located);
      } else {
        references.push(located);
        owners.set(located, evalFile.path);
      }
    }
  }
  const referenceContents = await readCommitted(references, MAX_REFERENCED_FILE_BYTES);
  if (!(referenceContents instanceof Map)) return failedVerification(referenceContents);
  for (const [reference, owner] of owners) {
    const content = referenceContents.get(reference);
    if (content === undefined) unverified.add(owner);
    else contents.set(reference.path, content);
  }
  return { unverified: [...unverified], contents, oversized };
}

/**
 * Serves the verified bytes of the eval inputs. A path the check could not
 * verify is not read now either: validation reports it, and nothing is sent.
 */
function verifiedReader(verification: InputVerification): InputReader {
  return (path) => {
    const content = verification.contents.get(path);
    if (content !== undefined) return Promise.resolve(content);
    if (verification.oversized.has(path)) {
      return Promise.reject(
        new AutoevalError(
          `${path} is larger than ${MAX_REFERENCED_FILE_BYTES} bytes, more than any eval input can hold, so it was not read.`,
          { kind: 'validation', code: 'EVAL_FILE_TOO_LARGE' },
        ),
      );
    }
    return Promise.reject(
      new Error(
        `${path} could not be read while the eval inputs were checked, so it is not read now.`,
      ),
    );
  };
}

type ApprovedComparison =
  | { kind: 'compared'; changed: ReadonlyMap<EvalProtectedField, readonly string[]> }
  | { kind: 'unavailable'; reason: string };

const EVAL_FIELDS: readonly EvalProtectedField[] = [
  'evaluation methodology',
  'test scenarios',
  'expected answers',
  'reference documents',
];

function parseJsonBytes(bytes: Buffer | undefined): unknown {
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Reads one file of an eval; `maxBytes` applies to the files it references. */
type EvalFileReader = (path: string, maxBytes?: number) => Promise<Buffer | undefined>;

/**
 * The protected values of one eval file: its evaluation methodology and its
 * test data, with the files it references read the way the run reads them,
 * relative to the eval file. `undefined` when a file cannot be read or holds
 * no valid value.
 */
async function protectedEvalValues(
  file: string,
  read: EvalFileReader,
  judgeModelIdOverride: string | undefined,
): Promise<Readonly<Record<EvalProtectedField, string>> | undefined> {
  const parsed = parseJsonBytes(await read(file));
  const methodology = evaluationMethodology(parsed, judgeModelIdOverride);
  if (methodology === undefined) return undefined;
  const listed = listEvalFileInputPaths(parsed, dirname(resolve(file)));
  let artifact: unknown;
  if (isScenarioEval(parsed) && listed.artifactFile !== undefined) {
    artifact = parseJsonBytes(await read(listed.artifactFile, MAX_REFERENCED_FILE_BYTES));
    if (artifact === undefined) return undefined;
  }
  const documents: { filename: string; content: string }[] = [];
  for (const path of listed.referenceDocumentFiles) {
    const bytes = await read(path, MAX_REFERENCED_FILE_BYTES);
    if (bytes === undefined) return undefined;
    // Line endings Git converted to CRLF are the committed text, as for the
    // committed-bytes check, so an approved copy with LF endings matches.
    documents.push({
      filename: basename(path),
      content: bytes.toString('utf8').replaceAll('\r\n', '\n'),
    });
  }
  const testData = evaluationTestData(parsed, {
    ...(artifact === undefined ? {} : { artifact }),
    documents,
  });
  return testData === undefined
    ? undefined
    : { 'evaluation methodology': methodology, ...testData };
}

/**
 * Compares the evaluation methodology and test data of each eval with its
 * approved copy, which sits at the path the trusted manifest lists, relative
 * to it; the files an approved copy references are read relative to it. An
 * eval the trusted manifest does not list is new; suite membership covers it.
 * The candidate side is read from the verified bytes only.
 */
function sameName(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Where the approved commit's files are, when the trusted manifest sits at the
 * candidate manifest's own path in an export of that commit, as the sample
 * workflow arranges; `undefined` for any other layout.
 */
async function approvedExportRoot(
  manifestFile: string,
  trustedFile: string,
  checkoutRoot: string,
): Promise<string | undefined> {
  let manifestPath: string | undefined;
  try {
    manifestPath = toRepositoryPath(checkoutRoot, await realpath(manifestFile));
  } catch {
    return undefined;
  }
  if (manifestPath === undefined) return undefined;
  let root = resolve(trustedFile);
  for (const segment of manifestPath.split('/').reverse()) {
    if (!sameName(basename(root), segment)) return undefined;
    root = dirname(root);
  }
  return root;
}

const PATH_SEPARATORS = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

/**
 * The same place in the approved export, for an absolute path that an
 * approved eval file names inside the checkout being gated, with the rest of
 * the path kept as written; any other path as it is. Reading it there gives
 * the approved file, not the pull request's.
 */
function inApprovedExport(path: string, checkoutRoot: string, exportRoot: string): string {
  if (!isAbsolute(path)) return path;
  const rootSegments = checkoutRoot.split(PATH_SEPARATORS).filter((segment) => segment !== '');
  const segments = path.split(PATH_SEPARATORS).filter((segment) => segment !== '');
  const beginsWithRoot = rootSegments.every((segment, index) => {
    const written = segments[index];
    return (
      written !== undefined && written !== '.' && written !== '..' && sameName(written, segment)
    );
  });
  if (!beginsWithRoot) return path;
  return [exportRoot, ...segments.slice(rootSegments.length)].join(sep);
}

async function compareApprovedEvals(
  candidate: SuiteManifest,
  trusted: SuiteManifest,
  checkoutRoot: string,
  exportRoot: string | undefined,
  verified: ReadonlyMap<string, Buffer>,
  judgeModelIdOverride: string | undefined,
): Promise<ApprovedComparison> {
  const approvedFiles = new Map(
    trusted.entries.map((entry) => [declaredEvalKey(entry), entry.file]),
  );
  const inExport = (path: string) =>
    exportRoot === undefined ? path : inApprovedExport(path, checkoutRoot, exportRoot);
  const readVerified: EvalFileReader = (path) => Promise.resolve(verified.get(path));
  const changed = new Map<EvalProtectedField, string[]>();
  // Every entry is compared, a repeated one included: two entries with one
  // declared key can still name different files.
  for (const entry of candidate.entries) {
    const key = declaredEvalKey(entry);
    const listed = approvedFiles.get(key);
    if (listed === undefined) continue;
    const approvedFile = inExport(listed);
    if (await isInsideRepository(checkoutRoot, approvedFile)) {
      return {
        kind: 'unavailable',
        reason: `The approved copy of ${quote(key)} that the trusted manifest lists is inside the checkout being gated, so it cannot show the approved evaluation methodology and test data. Store the eval files of the approved commit together with the trusted manifest, outside the checkout.`,
      };
    }

    // Files of the approved copy that could not be used, in the order they were read.
    const problems: { path: string; inside: boolean }[] = [];
    const readApproved: EvalFileReader = async (path, maxBytes) => {
      const target = inExport(path);
      if (await isInsideRepository(checkoutRoot, target)) {
        problems.push({ path, inside: true });
        return undefined;
      }
      const reading = await readLocalFile(target, maxBytes === undefined ? {} : { maxBytes });
      if (reading.kind === 'read') return reading.content;
      problems.push({ path, inside: false });
      return undefined;
    };
    const approved = await protectedEvalValues(approvedFile, readApproved, judgeModelIdOverride);
    if (approved === undefined) {
      const [problem] = problems;
      if (problem === undefined || problem.path === approvedFile) {
        return {
          kind: 'unavailable',
          reason: `No valid approved copy of ${quote(key)} was found next to the trusted manifest, so its evaluation methodology and test data cannot be verified. Store the eval files of the approved commit together with the trusted manifest, at the paths it lists.`,
        };
      }
      return {
        kind: 'unavailable',
        reason: problem.inside
          ? `The approved copy of ${quote(key)} references ${quote(problem.path)}, which leads into the checkout being gated, so it cannot show the approved test data. Keep the trusted manifest at the manifest's own path in an export of the approved commit, so that a path into the checkout is read from the export, or reference files by paths relative to the eval file.`
          : `The approved copy of ${quote(key)} references ${quote(problem.path)}, which was not found next to it as a valid regular file, so the approved test data cannot be verified. Store the files the approved eval files reference with them, at the same relative paths.`,
      };
    }

    // Validation accepted the candidate, so only a validator that read
    // something else leaves it without values; that cannot match either.
    const current = await protectedEvalValues(entry.file, readVerified, judgeModelIdOverride);
    for (const field of EVAL_FIELDS) {
      if (current?.[field] !== approved[field]) {
        changed.set(field, [...(changed.get(field) ?? []), key]);
      }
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
  const verified: { readInput?: InputReader } = {};
  const outcome = await decide(request, verified);
  return outcome.configured &&
    outcome.decision.decision === 'EVALUATE' &&
    verified.readInput !== undefined
    ? { ...outcome, readInput: verified.readInput }
    : outcome;
}

async function decide(
  request: PreExecutionRequest,
  verified: { readInput?: InputReader },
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

  // Validation reads the verified bytes, never the files again. Invalid
  // configuration keeps its existing validation error and exit code 2.
  const readInput = verifiedReader(inputs);
  verified.readInput = readInput;
  for (const file of request.manifest.evalFiles) await request.validateEvalFile(file, readInput);

  // Validation reads only what was verified, so it reports any input the
  // check could not read; a validator that accepted one read something else.
  const [unverifiedEval] = inputs.unverified;
  if (unverifiedEval !== undefined) {
    return block(
      'INPUT_CHANGED_DURING_CHECK',
      `${quote(unverifiedEval)} or a file it references could not be read, twice, while the eval inputs were being checked, yet validation accepted it. Its inputs were not verified, so nothing is sent.`,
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

  const approved = await compareApprovedEvals(
    request.manifest,
    trusted.manifest,
    checkout.root,
    await approvedExportRoot(request.manifestFile, trustedFile, checkout.root),
    inputs.contents,
    request.overrides.judgeModelId,
  );
  if (approved.kind === 'unavailable') {
    return block('TRUSTED_EVAL_UNAVAILABLE', approved.reason);
  }
  const changedFields: ProtectedField[] = changedProtectedFields(
    request.manifest,
    trusted.manifest,
    request.overrides.workspaceId,
  );
  const changes: string[] = [...changedFields];
  for (const field of EVAL_FIELDS) {
    const evals = approved.changed.get(field);
    if (evals === undefined) continue;
    changedFields.push(field);
    changes.push(`the ${field} of ${evals.map(quote).join(', ')}`);
  }
  if (changedFields.length > 0) {
    return block(
      'PROTECTED_FIELDS_CHANGED',
      `The suite changes ${changes.join(', ')} relative to the trusted baseline. These changes need review and an updated trusted baseline.`,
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
