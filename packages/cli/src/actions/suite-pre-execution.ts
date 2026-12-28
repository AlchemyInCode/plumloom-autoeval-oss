import { resolve } from 'node:path';

import type { InputReader, InputReadObserver } from '../configured-run/file-inputs.js';
import { decidePreExecution, type PreExecutionDecision } from '../pre-execution/decision.js';
import { sha256Hex } from '../pre-execution/fingerprint.js';
import { buildSuiteEvidence } from '../pre-execution/evidence.js';
import {
  assertEvidenceOutputWritable,
  writeSuiteEvidenceFile,
} from '../pre-execution/evidence-output.js';
import type { GitRunner } from '../pre-execution/git.js';
import { readLocalFile } from '../pre-execution/link-resolution.js';
import {
  collectSuiteState,
  type FingerprintOverrides,
  type SuiteState,
  type SuiteStateRequest,
} from '../pre-execution/suite-state.js';
import { AutoevalError } from '../errors/autoeval-error.js';
import { declaresPreExecution, parseSuiteManifest, type SuiteManifest } from '../suite/manifest.js';
import type { SuiteGateResult } from './suite-gate.js';

/**
 * Change-aware step of `suite gate`, run before any credential is resolved.
 *
 * It decides whether the suite needs fresh evaluations and, when it does and
 * `--evidence-out` is given, captures the checkout state so a statistical PASS
 * can be recorded for later runs. It performs no network access.
 */

export type SuiteGatePreExecutionInput = {
  manifestFile: string;
  trustedManifestFile?: string;
  priorEvidenceFile?: string;
  evidenceOutputFile?: string;
  /** Already resolved from `--repository-id` or the CI environment. */
  repositoryId?: string;
  overrides: FingerprintOverrides;
  backendOrigin: string;
  cliVersion: string;
  now: Date;
  /**
   * Validates one eval file with the rules `suite gate` applies before
   * submitting it, reading the eval file and its inputs through `readInput`.
   */
  validateEvalFile: (file: string, readInput: InputReader) => Promise<void>;
  git?: GitRunner;
};

/** One file an eval read while it ran: its absolute path and the SHA-256 of its bytes. */
export type InputRead = { path: string; sha256: string };

/** What a later evidence record will describe, captured before the evaluations start. */
export type EvidenceRecording = {
  outputFile: string;
  repositoryId: string | undefined;
  stateRequest: SuiteStateRequest;
  startState: { ok: true; state: SuiteState } | { ok: false; reason: string };
  /** Filled in by `observeInputReads` while the evaluations run. */
  inputReads: InputRead[];
};

/** Records every file the evals read, so evidence is only written for what was evaluated. */
export function observeInputReads(recording: EvidenceRecording): InputReadObserver {
  return (path, content) => {
    recording.inputReads.push({ path: resolve(path), sha256: sha256Hex(content) });
  };
}

export type SuiteGatePreExecution =
  /** The suite has no policy; the existing gate runs with this reading of the manifest. */
  | { kind: 'not_configured'; manifest: SuiteManifest }
  /**
   * The manifest is unusable and nothing shows that the suite opted in. The
   * existing gate reports this error, after its existing credential check.
   */
  | { kind: 'manifest_unusable'; error: unknown }
  | {
      kind: 'decided';
      /** The manifest the decision was made for; the evaluations use this same reading. */
      manifest: SuiteManifest;
      decision: PreExecutionDecision;
      /**
       * The eval inputs exactly as the check verified them. The evaluations
       * read these bytes, so what is sent is what was verified.
       */
      readInput?: InputReader;
      /** Present for an EVALUATE decision when `--evidence-out` is given. */
      recording?: EvidenceRecording;
    }
  /** Invalid configuration of an opted-in suite: BLOCK, reported with its existing error. */
  | { kind: 'configuration_invalid'; decision: PreExecutionDecision; error: AutoevalError };

export type EvidenceOutputReport =
  | { written: true; file: string; commit: string; evaluatedAt: string }
  | { written: false; file: string; reason: string };

const UNCLEAN_CHECKOUT = 'the checkout has uncommitted or untracked changes';

function invalidConfiguration(error: AutoevalError): SuiteGatePreExecution {
  return {
    kind: 'configuration_invalid',
    error,
    decision: { decision: 'BLOCK', reasonCode: 'CONFIGURATION_INVALID', reason: error.message },
  };
}

async function captureStartState(
  stateRequest: SuiteStateRequest,
  repositoryId: string | undefined,
): Promise<EvidenceRecording['startState']> {
  if (repositoryId === undefined) {
    return {
      ok: false,
      reason:
        'no repository identity is available; pass --repository-id or set GITHUB_REPOSITORY_ID',
    };
  }
  const outcome = await collectSuiteState(stateRequest);
  if (!outcome.ok) return { ok: false, reason: outcome.detail };
  if (!outcome.state.isClean) return { ok: false, reason: UNCLEAN_CHECKOUT };
  return { ok: true, state: outcome.state };
}

/**
 * Reads the suite manifest the way the eval inputs are read: never through a
 * link to a network path or a loop, and only a regular file, read through the
 * handle that was checked.
 */
async function readSuiteManifestFile(manifestFile: string): Promise<string> {
  const reading = await readLocalFile(manifestFile);
  switch (reading.kind) {
    case 'read':
      return reading.content.toString('utf8');
    case 'missing':
    case 'unreadable':
      throw new AutoevalError(
        `Suite manifest was not found or could not be read: ${manifestFile}`,
        {
          kind: 'usage',
          code: 'SUITE_MANIFEST_READ_FAILED',
        },
      );
    case 'changed':
      throw new AutoevalError(
        `Suite manifest ${JSON.stringify(manifestFile)} was not read: it changed while it was being read.`,
        { kind: 'usage', code: 'SUITE_MANIFEST_READ_FAILED' },
      );
    case 'outside':
    case 'unresolvable':
    case 'not_regular_file':
    case 'too_large':
      throw new AutoevalError(
        `Suite manifest ${JSON.stringify(manifestFile)} was not read: it is not a regular file, or it is reached through a symbolic link that cannot be followed safely, such as one to a network path.`,
        { kind: 'usage', code: 'SUITE_MANIFEST_READ_FAILED' },
      );
  }
}

/** Decides whether the suite needs fresh evaluations, from one reading of its manifest. */
export async function preExecuteSuiteGate(
  input: SuiteGatePreExecutionInput,
): Promise<SuiteGatePreExecution> {
  let source: string | undefined;
  let manifest: SuiteManifest;
  try {
    // Nothing shows yet where the checkout starts, so at least never follow a
    // link to a network path or read anything but a regular file.
    source = await readSuiteManifestFile(input.manifestFile);
    manifest = parseSuiteManifest(source, input.manifestFile);
  } catch (error) {
    const optedIn =
      input.trustedManifestFile !== undefined ||
      (source !== undefined && declaresPreExecution(source));
    return optedIn && error instanceof AutoevalError
      ? invalidConfiguration(error)
      : { kind: 'manifest_unusable', error };
  }

  let evalFileError: AutoevalError | undefined;
  let outcome;
  try {
    outcome = await decidePreExecution({
      manifestFile: input.manifestFile,
      manifest,
      ...(input.trustedManifestFile === undefined
        ? {}
        : { trustedManifestFile: input.trustedManifestFile }),
      ...(input.priorEvidenceFile === undefined
        ? {}
        : { priorEvidenceFile: input.priorEvidenceFile }),
      ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
      overrides: input.overrides,
      backendOrigin: input.backendOrigin,
      cliVersion: input.cliVersion,
      now: input.now,
      validateEvalFile: async (file, readInput) => {
        try {
          await input.validateEvalFile(file, readInput);
        } catch (error) {
          if (error instanceof AutoevalError) evalFileError = error;
          throw error;
        }
      },
      ...(input.git === undefined ? {} : { git: input.git }),
    });
  } catch (error) {
    if (evalFileError !== undefined && error === evalFileError) {
      return invalidConfiguration(evalFileError);
    }
    throw error;
  }
  if (!outcome.configured) return { kind: 'not_configured', manifest };

  const { decision } = outcome;
  const verified = outcome.readInput === undefined ? {} : { readInput: outcome.readInput };
  if (decision.decision !== 'EVALUATE' || input.evidenceOutputFile === undefined) {
    return { kind: 'decided', manifest, decision, ...verified };
  }

  await assertEvidenceOutputWritable(input.evidenceOutputFile);
  // An EVALUATE decision means the candidate policy equals the trusted one, so
  // this is the same state a later run compares its evidence against.
  const stateRequest: SuiteStateRequest = {
    manifestFile: input.manifestFile,
    manifest,
    preExecution: manifest.preExecution,
    overrides: input.overrides,
    backendOrigin: input.backendOrigin,
    cliVersion: input.cliVersion,
    ...(input.git === undefined ? {} : { git: input.git }),
  };
  return {
    kind: 'decided',
    manifest,
    decision,
    ...verified,
    recording: {
      outputFile: input.evidenceOutputFile,
      repositoryId: input.repositoryId,
      stateRequest,
      startState: await captureStartState(stateRequest, input.repositoryId),
      inputReads: [],
    },
  };
}

function describesSameCheckout(start: SuiteState, end: SuiteState): boolean {
  return (
    end.isClean &&
    start.headCommit === end.headCommit &&
    start.suiteFile === end.suiteFile &&
    start.configurationFingerprint === end.configurationFingerprint
  );
}

/**
 * `true` when the evals read exactly the bytes the start state fingerprinted:
 * every read matches, and every fingerprinted file was read. Comparing only the
 * start and end of the run would miss a file edited and restored in between.
 */
function evaluatedRecordedInputs(start: SuiteState, reads: readonly InputRead[]): boolean {
  const readPaths = new Set<string>();
  for (const read of reads) {
    if (start.inputDigests.get(read.path) !== read.sha256) return false;
    readPaths.add(read.path);
  }
  return [...start.inputDigests.keys()].every((path) => readPaths.has(path));
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/**
 * Writes evidence for a statistical PASS. Every other outcome is reported with
 * a reason instead of an error: missing evidence only means that a later run
 * evaluates again, so it never changes this run's release decision.
 */
export async function recordSuiteEvidence(input: {
  recording: EvidenceRecording;
  gate: SuiteGateResult;
  /** When the statistical gate finished. */
  completedAt: Date;
}): Promise<EvidenceOutputReport> {
  const { recording, gate } = input;
  const notWritten = (reason: string): EvidenceOutputReport => ({
    written: false,
    file: recording.outputFile,
    reason,
  });

  if (gate.suiteDecision !== 'PASS') {
    return notWritten(
      `only a statistical PASS produces evidence, and this suite is ${gate.suiteDecision}`,
    );
  }
  if (!recording.startState.ok) return notWritten(recording.startState.reason);

  const startState = recording.startState.state;
  const endState = await collectSuiteState(recording.stateRequest);
  if (!endState.ok || !describesSameCheckout(startState, endState.state)) {
    return notWritten('the checkout changed while the evaluations were running');
  }
  if (!evaluatedRecordedInputs(startState, recording.inputReads)) {
    return notWritten('an eval input changed while the evaluations were running');
  }

  const production = buildSuiteEvidence({
    state: startState,
    repositoryId: recording.repositoryId,
    gate,
    completedAt: input.completedAt,
  });
  if (!production.ok) return notWritten(production.reason);

  try {
    await writeSuiteEvidenceFile(recording.outputFile, production.evidence);
  } catch (error) {
    const code = errorCode(error);
    return notWritten(`the file could not be written${code === undefined ? '' : ` (${code})`}`);
  }
  return {
    written: true,
    file: recording.outputFile,
    commit: production.evidence.commit,
    evaluatedAt: production.evidence.evaluatedAt,
  };
}
