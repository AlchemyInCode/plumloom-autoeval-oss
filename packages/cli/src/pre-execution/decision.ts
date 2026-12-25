import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { listEvalFileInputPaths } from '../configured-run/file-inputs.js';
import { AutoevalError } from '../errors/autoeval-error.js';
import { readSuiteManifest, type SuiteManifest } from '../suite/manifest.js';
import { MAX_EVIDENCE_BYTES, parseSuiteEvidence } from './evidence.js';
import {
  SYMBOLIC_LINK_MODE,
  findEnclosingCheckout,
  isInsideDirectory,
  openGitRepository,
  resolveGitRunner,
  type GitChange,
  type GitRepository,
  type GitRunner,
  type SymbolicLink,
} from './git.js';
import { matchesAllowPath } from './path-pattern.js';
import type { PreExecutionPolicy } from './policy.js';
import { changedProtectedFields, type ProtectedField } from './protected-fields.js';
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
 *   2. Checkout root or committed input files cannot be verified: BLOCK,
 *      before reading the unverified files.
 *   3. Invalid eval configuration: the existing validation error (exit 2).
 *   4. Trusted manifest missing, unusable, inside the checkout, or different
 *      on a protected field: BLOCK.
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
  | 'INPUT_OUTSIDE_CHECKOUT'
  | 'INPUT_NOT_COMMITTED'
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

/**
 * Where an eval would read `path`, without reading it. A Windows network path
 * outside the checkout is refused as written, because resolving it would
 * already connect to the other machine. Anything that exists but cannot be
 * resolved, such as a link to nowhere, counts as outside.
 */
async function locateInput(checkoutRoot: string, path: string): Promise<InputLocation> {
  const written = resolve(path);
  if (written.startsWith('\\\\') && !isInsideDirectory(checkoutRoot, written)) {
    return { kind: 'outside' };
  }
  let target: string;
  try {
    target = await realpath(written);
  } catch {
    try {
      await lstat(written);
    } catch (error) {
      if (isMissingPath(error)) return { kind: 'missing' };
    }
    return { kind: 'outside' };
  }
  if (!isInsideDirectory(checkoutRoot, target)) return { kind: 'outside' };
  return { kind: 'inside', repositoryPath: relative(checkoutRoot, target).split(sep).join('/') };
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

async function findUncommittedInput(
  repository: GitRepository,
  head: string,
  located: ReadonlyMap<string, string>,
): Promise<InputFinding | undefined> {
  const committed = await repository.committedFiles(head, [...located.keys()]);
  if (committed === undefined) return INPUT_VERIFICATION_UNAVAILABLE;
  for (const [repositoryPath, path] of located) {
    if (!committed.has(repositoryPath)) return notCommitted(path);
  }
  return undefined;
}

/** Verify eval files before reading their references, then verify the referenced files. */
async function findUnsafeInput(
  manifest: SuiteManifest,
  checkout: Checkout,
): Promise<InputFinding | undefined> {
  const repository = checkout.repository;
  const head = await repository?.headCommit();
  if (repository === undefined || head === undefined) return INPUT_VERIFICATION_UNAVAILABLE;

  const check = async (
    path: string,
    located: Map<string, string>,
  ): Promise<InputFinding | 'missing' | undefined> => {
    const location = await locateInput(checkout.root, path);
    if (location.kind === 'outside') return outsideCheckout(path);
    if (location.kind === 'missing') return 'missing';
    if (location.repositoryPath.split('/').some((segment) => segment.toLowerCase() === '.git')) {
      return notCommitted(path);
    }
    located.set(location.repositoryPath, path);
    return undefined;
  };

  const locatedEvals = new Map<string, string>();
  const readableEvals: string[] = [];
  for (const evalFile of manifest.evalFiles) {
    const finding = await check(evalFile, locatedEvals);
    if (finding === 'missing') continue;
    if (finding !== undefined) return finding;
    readableEvals.push(evalFile);
  }
  const uncommittedEval = await findUncommittedInput(repository, head, locatedEvals);
  if (uncommittedEval !== undefined) return uncommittedEval;

  const locatedReferences = new Map<string, string>();
  for (const evalFile of readableEvals) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(evalFile, 'utf8')) as unknown;
    } catch {
      continue; // Validation reports an eval file that cannot be read or parsed.
    }
    const references = listEvalFileInputPaths(parsed, dirname(resolve(evalFile)));
    const inputs = [
      ...(references.artifactFile === undefined ? [] : [references.artifactFile]),
      ...references.referenceDocumentFiles,
    ];
    for (const input of inputs) {
      const inputFinding = await check(input, locatedReferences);
      if (inputFinding !== undefined && inputFinding !== 'missing') return inputFinding;
    }
  }

  return findUncommittedInput(repository, head, locatedReferences);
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
 * Where a committed symbolic link points, as a repository-relative path, or
 * `undefined` when it points outside the repository. `''` means the root.
 * The target is resolved against the real repository root, the way the
 * operating system running the gate follows it: on Linux and macOS a target
 * such as `C:\notes.md` is a relative path, not a Windows drive.
 */
function linkTargetInRepository(repositoryRoot: string, link: SymbolicLink): string | undefined {
  const linkDirectory = join(repositoryRoot, ...posix.dirname(link.path).split('/'));
  const target = isAbsolute(link.target) ? link.target : resolve(linkDirectory, link.target);
  if (!isAbsolute(target) || !isInsideDirectory(repositoryRoot, target)) return undefined;
  return relative(repositoryRoot, target)
    .split(sep)
    .filter((segment) => segment !== '')
    .join('/');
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
  for (const link of links) {
    const target = linkTargetInRepository(state.repository.root, link);
    if (target === undefined) continue;
    const reached = changes.find((change) => isSameOrInside(change.path, target));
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
  const unsafeInput = await findUnsafeInput(request.manifest, checkout);
  if (unsafeInput !== undefined) return block(unsafeInput.code, unsafeInput.reason);

  // Invalid configuration keeps its existing validation error and exit code 2.
  for (const file of request.manifest.evalFiles) await request.validateEvalFile(file);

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

  const changedFields = changedProtectedFields(request.manifest, trusted.manifest);
  if (changedFields.length > 0) {
    return block(
      'PROTECTED_FIELDS_CHANGED',
      `The manifest changes ${changedFields.join(', ')} relative to the trusted manifest. These changes need review and an updated trusted baseline.`,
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
  const finding = await classifyChanges(listing.changes, state, policy);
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
