import { access, constants, lstat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { AutoevalError } from '../errors/autoeval-error.js';
import { serializeSuiteEvidence, type SuiteEvidence } from './evidence.js';

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function unusableOutput(message: string, code: string, cause?: unknown): AutoevalError {
  return new AutoevalError(message, { kind: 'usage', code, cause });
}

/**
 * Checks `--evidence-out` before anything is evaluated, so a path that could
 * not be written afterwards fails without spending an evaluation. A symbolic
 * link counts as an existing file: evidence is never written through one.
 */
export async function assertEvidenceOutputWritable(file: string): Promise<void> {
  if (file.trim() === '') {
    throw unusableOutput('--evidence-out requires a file path.', 'INVALID_EVIDENCE_OUTPUT');
  }
  try {
    await lstat(file);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw unusableOutput(
        'The --evidence-out path cannot be used for a new file.',
        'EVIDENCE_OUTPUT_UNAVAILABLE',
        error,
      );
    }
    try {
      await access(dirname(resolve(file)), constants.W_OK);
    } catch (directoryError) {
      throw unusableOutput(
        'The directory for --evidence-out does not exist or is not writable.',
        'EVIDENCE_OUTPUT_UNAVAILABLE',
        directoryError,
      );
    }
    return;
  }
  throw unusableOutput(
    'The --evidence-out file already exists. Use a new path for every run.',
    'EVIDENCE_OUTPUT_EXISTS',
  );
}

/** Writes a validated evidence record to a new file and never replaces an existing one. */
export async function writeSuiteEvidenceFile(file: string, evidence: SuiteEvidence): Promise<void> {
  await writeFile(file, serializeSuiteEvidence(evidence), { encoding: 'utf8', flag: 'wx' });
}
