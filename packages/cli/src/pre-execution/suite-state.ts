import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import { listEvalFileInputPaths } from '../configured-run/file-inputs.js';
import type { SuiteManifest } from '../suite/manifest.js';
import {
  computeConfigurationFingerprint,
  sha256Hex,
  type FingerprintedEval,
  type FingerprintedFile,
} from './fingerprint.js';
import { openGitRepository, type GitRepository, type GitRunner } from './git.js';
import { readWithinCheckout } from './link-resolution.js';
import type { PreExecutionPolicy } from './policy.js';

/**
 * What the local checkout says about a suite: where it lives in the
 * repository, which commit is checked out, and the configuration fingerprint
 * of everything it would evaluate. Evidence producers record this state and
 * consumers compare against it, so both sides compute it the same way.
 */

export type FingerprintOverrides = {
  workspaceId?: string;
  judgeModelId?: string;
  primaryModelId?: string;
};

export type SuiteStateRequest = {
  manifestFile: string;
  manifest: SuiteManifest;
  /** The policy in force: the trusted baseline's when one is supplied. */
  preExecution: PreExecutionPolicy | undefined;
  overrides: FingerprintOverrides;
  backendOrigin: string;
  cliVersion: string;
  git?: GitRunner;
};

export type SuiteState = {
  repository: GitRepository;
  headCommit: string;
  isClean: boolean;
  /** Repository-relative path of the suite manifest. */
  suiteFile: string;
  /** Repository-relative eval file paths, in manifest order. */
  evalFiles: readonly string[];
  /** Repository-relative paths of eval files and every file they reference. */
  inputPaths: ReadonlySet<string>;
  /**
   * SHA-256 of each fingerprinted file, keyed by the absolute path an eval
   * reads it through (not resolved through symbolic links).
   */
  inputDigests: ReadonlyMap<string, string>;
  configurationFingerprint: string;
};

export type SuiteStateProblem =
  'git_unavailable' | 'suite_outside_repository' | 'input_outside_repository' | 'input_unreadable';

export type SuiteStateOutcome =
  { ok: true; state: SuiteState } | { ok: false; problem: SuiteStateProblem; detail: string };

/** Converts an absolute real path to a repository-relative `/` path, or `undefined` if it is outside. */
export function toRepositoryPath(repositoryRoot: string, realPath: string): string | undefined {
  const relativePath = relative(repositoryRoot, realPath);
  if (relativePath === '' || isAbsolute(relativePath)) return undefined;
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`)) return undefined;
  return relativePath.split(sep).join('/');
}

type FileOutcome =
  | { ok: true; file: FingerprintedFile; content: Buffer }
  | { ok: false; problem: SuiteStateProblem };

/**
 * Reads a file once, through any symbolic links, and returns its repository
 * path and hash. It is read the way the pre-execution check reads eval
 * inputs: only a regular file, through a handle opened on the file the path
 * led to.
 */
async function fingerprintFile(repositoryRoot: string, path: string): Promise<FileOutcome> {
  const reading = await readWithinCheckout(repositoryRoot, path);
  switch (reading.kind) {
    case 'read':
      return {
        ok: true,
        file: { file: reading.repositoryPath, contentSha256: sha256Hex(reading.content) },
        content: reading.content,
      };
    case 'outside':
    case 'unresolvable':
      return { ok: false, problem: 'input_outside_repository' };
    default:
      return { ok: false, problem: 'input_unreadable' };
  }
}

/** Paths come from the checkout; quoting keeps control characters out of logs. */
function problemDetail(problem: SuiteStateProblem, path: string): string {
  const quotedPath = JSON.stringify(path);
  switch (problem) {
    case 'input_outside_repository':
      return `${quotedPath} is outside the Git repository, so changes to it cannot be tracked`;
    case 'input_unreadable':
      return `${quotedPath} could not be read for fingerprinting`;
    case 'suite_outside_repository':
      return `${quotedPath} is outside the Git repository`;
    case 'git_unavailable':
      return 'Git, the repository, or its HEAD commit is not available';
  }
}

export async function collectSuiteState(request: SuiteStateRequest): Promise<SuiteStateOutcome> {
  let manifestRealPath: string;
  try {
    manifestRealPath = await realpath(request.manifestFile);
  } catch {
    return {
      ok: false,
      problem: 'input_unreadable',
      detail: problemDetail('input_unreadable', request.manifestFile),
    };
  }

  const repository = await openGitRepository(dirname(manifestRealPath), request.git);
  const headCommit = repository === undefined ? undefined : await repository.headCommit();
  const isClean = repository === undefined ? undefined : await repository.isWorkingTreeClean();
  if (repository === undefined || headCommit === undefined || isClean === undefined) {
    return {
      ok: false,
      problem: 'git_unavailable',
      detail: problemDetail('git_unavailable', request.manifestFile),
    };
  }

  const suiteFile = toRepositoryPath(repository.root, manifestRealPath);
  if (suiteFile === undefined) {
    return {
      ok: false,
      problem: 'suite_outside_repository',
      detail: problemDetail('suite_outside_repository', request.manifestFile),
    };
  }

  const evals: FingerprintedEval[] = [];
  const inputPaths = new Set<string>();
  const inputDigests = new Map<string, string>();
  /** `false` when a file read twice gave different bytes. */
  const recordDigest = (path: string, file: FingerprintedFile): boolean => {
    const key = resolve(path);
    const known = inputDigests.get(key);
    inputDigests.set(key, file.contentSha256);
    return known === undefined || known === file.contentSha256;
  };
  const changedWhileRead = (path: string): SuiteStateOutcome => ({
    ok: false,
    problem: 'input_unreadable',
    detail: `${JSON.stringify(path)} changed while it was being read for fingerprinting`,
  });

  for (const entry of request.manifest.entries) {
    const evalOutcome = await fingerprintFile(repository.root, entry.file);
    if (!evalOutcome.ok) {
      return {
        ok: false,
        problem: evalOutcome.problem,
        detail: problemDetail(evalOutcome.problem, entry.file),
      };
    }
    if (!recordDigest(entry.file, evalOutcome.file)) return changedWhileRead(entry.file);
    inputPaths.add(evalOutcome.file.file);

    let parsed: unknown;
    try {
      // Parse the bytes that were hashed, so the inputs listed belong to the fingerprinted file.
      parsed = JSON.parse(evalOutcome.content.toString('utf8')) as unknown;
    } catch {
      return {
        ok: false,
        problem: 'input_unreadable',
        detail: problemDetail('input_unreadable', entry.file),
      };
    }
    const references = listEvalFileInputPaths(parsed, dirname(resolve(entry.file)));

    let artifactFile: FingerprintedFile | undefined;
    if (references.artifactFile !== undefined) {
      const outcome = await fingerprintFile(repository.root, references.artifactFile);
      if (!outcome.ok) {
        return {
          ok: false,
          problem: outcome.problem,
          detail: problemDetail(outcome.problem, references.artifactFile),
        };
      }
      if (!recordDigest(references.artifactFile, outcome.file)) {
        return changedWhileRead(references.artifactFile);
      }
      artifactFile = outcome.file;
      inputPaths.add(outcome.file.file);
    }

    const referenceDocumentFiles: FingerprintedFile[] = [];
    for (const path of references.referenceDocumentFiles) {
      const outcome = await fingerprintFile(repository.root, path);
      if (!outcome.ok) {
        return {
          ok: false,
          problem: outcome.problem,
          detail: problemDetail(outcome.problem, path),
        };
      }
      if (!recordDigest(path, outcome.file)) return changedWhileRead(path);
      referenceDocumentFiles.push(outcome.file);
      inputPaths.add(outcome.file.file);
    }

    evals.push({
      ...evalOutcome.file,
      gate: entry.gate,
      ...(artifactFile === undefined ? {} : { artifactFile }),
      referenceDocumentFiles,
    });
  }

  const configurationFingerprint = computeConfigurationFingerprint({
    cliVersion: request.cliVersion,
    backendOrigin: request.backendOrigin,
    effectiveWorkspaceId: request.overrides.workspaceId ?? request.manifest.workspaceId,
    overrides: request.overrides,
    preExecution: request.preExecution,
    evals,
  });

  return {
    ok: true,
    state: {
      repository,
      headCommit,
      isClean,
      suiteFile,
      evalFiles: evals.map((entry) => entry.file),
      inputPaths,
      inputDigests,
      configurationFingerprint,
    },
  };
}
