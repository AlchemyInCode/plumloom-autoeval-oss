import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  observeInputReads,
  preExecuteSuiteGate,
  recordSuiteEvidence,
  type EvidenceRecording,
} from '../src/actions/suite-pre-execution.js';
import { readEvalFile } from '../src/configured-run/file-inputs.js';
import {
  BACKEND_ORIGIN,
  CLI_VERSION,
  NOW,
  REPOSITORY_ID,
  createSuiteRepository,
  gateResult,
  manifestPath,
  passingDecision,
  removeTemporaryDirectories,
  temporaryDirectory,
  writeTrustedManifest,
} from './pre-execution-fixtures.js';

/**
 * Evidence is written only for what the evaluations read. These tests call the
 * recording step directly, so they can leave out reads that a real run makes.
 */

afterEach(removeTemporaryDirectories);

async function recordingFor() {
  const repository = await createSuiteRepository();
  const evidenceOutputFile = join(await temporaryDirectory('autoeval-evidence-'), 'evidence.json');
  const preExecution = await preExecuteSuiteGate({
    manifestFile: manifestPath(repository),
    trustedManifestFile: await writeTrustedManifest(),
    evidenceOutputFile,
    repositoryId: REPOSITORY_ID,
    overrides: {},
    backendOrigin: BACKEND_ORIGIN,
    cliVersion: CLI_VERSION,
    now: NOW,
    validateEvalFile: () => Promise.resolve(),
  });
  if (preExecution.kind !== 'decided' || preExecution.recording === undefined) {
    throw new Error('Expected an EVALUATE decision that records evidence.');
  }
  const evalFile = repository.path('evals/support.autoeval.json');
  return { recording: preExecution.recording, evalFile };
}

function record(recording: EvidenceRecording, evalFile: string) {
  return recordSuiteEvidence({
    recording,
    gate: gateResult([passingDecision(0, evalFile)]),
    completedAt: NOW,
  });
}

describe('evidence recording', { timeout: 60_000 }, () => {
  it('writes evidence once the evals read exactly the recorded files', async () => {
    const { recording, evalFile } = await recordingFor();
    await readEvalFile(evalFile, observeInputReads(recording));

    expect(await record(recording, evalFile)).toMatchObject({ written: true });
  });

  it('writes nothing when the evals did not read every recorded file', async () => {
    const { recording, evalFile } = await recordingFor();
    const observe = observeInputReads(recording);
    // The eval file alone, without the artifact and the reference document it names.
    await readEvalFile(evalFile, (path, content) => {
      if (path === evalFile) observe(path, content);
    });

    expect(await record(recording, evalFile)).toEqual({
      written: false,
      file: recording.outputFile,
      reason: 'an eval input changed while the evaluations were running',
    });
  });

  it('writes nothing when no read was observed at all', async () => {
    const { recording, evalFile } = await recordingFor();

    expect(await record(recording, evalFile)).toMatchObject({
      written: false,
      reason: 'an eval input changed while the evaluations were running',
    });
  });
});
