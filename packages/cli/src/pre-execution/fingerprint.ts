import { createHash } from 'node:crypto';

import type { SuiteGatePolicy } from '../gate/policy.js';
import { normalizePreExecutionPolicy, type PreExecutionPolicy } from './policy.js';

/**
 * Configuration fingerprint shared by evidence producers and consumers.
 *
 * SHA-256 over canonical JSON (object keys sorted, array order kept) of
 * everything the CLI can see locally that decides what a suite evaluates:
 * backend, workspace, CLI model and workspace overrides, gate and
 * pre-execution policies, and the bytes of every eval file and referenced
 * input. Backend-side state such as a workspace quality standard is not
 * visible without an API call, so evidence age bounds it instead.
 */

const FINGERPRINT_VERSION = 1;

export type CanonicalJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

export function canonicalJson(value: CanonicalJsonValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Canonical JSON cannot encode a non-finite number.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${(value as readonly CanonicalJsonValue[]).map(canonicalJson).join(',')}]`;
  }
  const record = value as Readonly<Record<string, CanonicalJsonValue>>;
  const members = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key] ?? null)}`);
  return `{${members.join(',')}}`;
}

export type FingerprintedFile = {
  /** Repository-relative path with `/` separators. */
  file: string;
  /** Lowercase hex SHA-256 of the file bytes. */
  contentSha256: string;
};

export type FingerprintedEval = FingerprintedFile & {
  gate: SuiteGatePolicy;
  artifactFile?: FingerprintedFile;
  referenceDocumentFiles: readonly FingerprintedFile[];
};

export type ConfigurationFingerprintInput = {
  cliVersion: string;
  /** Origin of the evaluation API the suite would be submitted to. */
  backendOrigin: string;
  /** `--workspace` when given, otherwise the manifest workspace. */
  effectiveWorkspaceId: string;
  /** CLI override values exactly as given; absent ones are fingerprinted as `null`. */
  overrides: {
    workspaceId?: string;
    judgeModelId?: string;
    primaryModelId?: string;
  };
  preExecution: PreExecutionPolicy | undefined;
  evals: readonly FingerprintedEval[];
};

function fileValue(file: FingerprintedFile): CanonicalJsonValue {
  return { file: file.file, sha256: file.contentSha256 };
}

/**
 * Every field the gate policy sets, so a field added to `SuiteGatePolicy`
 * later is fingerprinted and protected without further changes here.
 */
export function canonicalGatePolicy(gate: SuiteGatePolicy): CanonicalJsonValue {
  const fields: Record<string, CanonicalJsonValue> = {};
  for (const [name, value] of Object.entries(gate)) {
    if (value !== undefined) fields[name] = value;
  }
  return fields;
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

export function computeConfigurationFingerprint(input: ConfigurationFingerprintInput): string {
  const policy =
    input.preExecution === undefined ? undefined : normalizePreExecutionPolicy(input.preExecution);
  const material: CanonicalJsonValue = {
    fingerprintVersion: FINGERPRINT_VERSION,
    cliVersion: input.cliVersion,
    backend: input.backendOrigin,
    workspace: input.effectiveWorkspaceId,
    overrides: {
      workspace: input.overrides.workspaceId ?? null,
      judgeModelId: input.overrides.judgeModelId ?? null,
      primaryModelId: input.overrides.primaryModelId ?? null,
    },
    preExecution:
      policy === undefined
        ? null
        : { allowPaths: [...policy.allowPaths], evidenceMaxAgeHours: policy.evidenceMaxAgeHours },
    evals: input.evals.map((entry) => ({
      file: entry.file,
      sha256: entry.contentSha256,
      gate: canonicalGatePolicy(entry.gate),
      artifactFile: entry.artifactFile === undefined ? null : fileValue(entry.artifactFile),
      referenceDocumentFiles: entry.referenceDocumentFiles.map(fileValue),
    })),
  };
  return `sha256:${sha256Hex(canonicalJson(material))}`;
}
