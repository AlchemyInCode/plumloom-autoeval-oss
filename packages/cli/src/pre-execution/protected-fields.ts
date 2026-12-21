import { posix } from 'node:path';

import type { SuiteManifest } from '../suite/manifest.js';
import { canonicalGatePolicy, canonicalJson } from './fingerprint.js';
import { normalizePreExecutionPolicy } from './policy.js';

/**
 * Protected manifest fields: the parts of a suite manifest that decide what a
 * release has to pass. Once pre-execution gating is enabled, the candidate
 * manifest must match the trusted baseline on all of them; any difference,
 * including removing the policy, blocks until the baseline is updated.
 *
 * Eval paths are compared as declared, because the trusted manifest is
 * usually a copy stored outside the checkout and its paths would resolve
 * somewhere else. Gate policies are compared after the suite default is
 * merged into each eval, so moving a threshold without changing its effect
 * is not a difference.
 */

export type ProtectedField = 'suite membership' | 'gate policies' | 'pre-execution policy';

function normalizeDeclaredPath(declared: string): string {
  return posix.normalize(declared);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function protectedValues(manifest: SuiteManifest): Record<ProtectedField, string> {
  const entries = manifest.entries
    .map((entry) => ({
      file: normalizeDeclaredPath(entry.declaredFile ?? entry.file),
      gate: canonicalJson(canonicalGatePolicy(entry.gate)),
    }))
    .sort(
      (left, right) => compareText(left.file, right.file) || compareText(left.gate, right.gate),
    );
  const policy =
    manifest.preExecution === undefined ? null : normalizePreExecutionPolicy(manifest.preExecution);

  return {
    'suite membership': canonicalJson(entries.map((entry) => entry.file)),
    'gate policies': canonicalJson(entries.map((entry) => [entry.file, entry.gate])),
    'pre-execution policy': canonicalJson(
      policy === null
        ? null
        : { allowPaths: [...policy.allowPaths], evidenceMaxAgeHours: policy.evidenceMaxAgeHours },
    ),
  };
}

/** Lists the protected fields on which the candidate differs from the trusted baseline. */
export function changedProtectedFields(
  candidate: SuiteManifest,
  trusted: SuiteManifest,
): ProtectedField[] {
  const candidateValues = protectedValues(candidate);
  const trustedValues = protectedValues(trusted);
  return (Object.keys(candidateValues) as ProtectedField[]).filter(
    (field) => candidateValues[field] !== trustedValues[field],
  );
}
