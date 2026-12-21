import { z } from 'zod';

import type { SuiteGateResult } from '../actions/suite-gate.js';
import type { SuiteState } from './suite-state.js';

/**
 * Evidence artifact, version 1.
 *
 * Written only after a fresh statistical PASS, and read by a later
 * `suite gate` that wants to reuse that PASS. The same schema validates what
 * is produced and what is consumed. The schema checks content, not
 * provenance: the CI workflow is responsible for handing the CLI an artifact
 * from a trusted run.
 */

export const EVIDENCE_SCHEMA_VERSION = 1;

/** Upper bound for reading an evidence file; a real artifact is a few KiB. */
export const MAX_EVIDENCE_BYTES = 1024 * 1024;

const evidenceEvalSchema = z
  .object({
    file: z.string().min(1),
    evaluationId: z.string().min(1),
    runId: z.string().min(1),
    decision: z.literal('PASS'),
  })
  .strict();

export const suiteEvidenceSchema = z
  .object({
    schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
    repository: z.string().min(1),
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    suiteFile: z.string().min(1),
    workspaceId: z.string().min(1),
    evaluatedAt: z.iso.datetime(),
    decisionSource: z.literal('STATISTICAL'),
    suiteDecision: z.literal('PASS'),
    configurationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    evals: z.array(evidenceEvalSchema).min(1),
  })
  .strict();

export type SuiteEvidence = z.infer<typeof suiteEvidenceSchema>;

export type SuiteEvidenceReading =
  | { status: 'valid'; evidence: SuiteEvidence; evaluatedAtMs: number }
  | { status: 'unsupported_version' }
  | { status: 'invalid'; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `z.iso.datetime()` already rejects impossible dates such as February 30,
 * but it accepts a time without seconds, which an RFC 3339 date-time does not
 * allow. Requiring the value to round-trip through `Date` rejects that form
 * and any value `Date.parse` would silently roll over.
 */
function parseUtcTimestamp(value: string): number | undefined {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return undefined;
  return new Date(milliseconds).toISOString().slice(0, 19) === value.slice(0, 19)
    ? milliseconds
    : undefined;
}

export function parseSuiteEvidence(text: string): SuiteEvidenceReading {
  let document: unknown;
  try {
    document = JSON.parse(text) as unknown;
  } catch {
    return { status: 'invalid', detail: 'it is not valid JSON' };
  }
  if (!isRecord(document)) return { status: 'invalid', detail: 'it is not a JSON object' };
  if (document.schemaVersion === undefined) {
    return { status: 'invalid', detail: 'schemaVersion is missing' };
  }
  if (document.schemaVersion !== EVIDENCE_SCHEMA_VERSION) return { status: 'unsupported_version' };

  const parsed = suiteEvidenceSchema.safeParse(document);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.map(String).join('.') || 'evidence'}: ${issue.message}`)
      .join('; ');
    return { status: 'invalid', detail };
  }
  const evaluatedAtMs = parseUtcTimestamp(parsed.data.evaluatedAt);
  if (evaluatedAtMs === undefined) {
    return { status: 'invalid', detail: 'evaluatedAt is not a real UTC timestamp' };
  }
  return { status: 'valid', evidence: parsed.data, evaluatedAtMs };
}

export function serializeSuiteEvidence(evidence: SuiteEvidence): string {
  return `${JSON.stringify(suiteEvidenceSchema.parse(evidence), null, 2)}\n`;
}

export type SuiteEvidenceProduction =
  { ok: true; evidence: SuiteEvidence } | { ok: false; reason: string };

export type SuiteEvidenceProductionInput = {
  /** Suite state collected before the evaluations ran. */
  state: SuiteState;
  repositoryId: string | undefined;
  gate: SuiteGateResult;
  /** When the statistical gate finished. */
  completedAt: Date;
};

/**
 * Builds the evidence for a fresh statistical PASS. Returns a reason instead
 * when any required fact is missing: evidence is never written for a result
 * that is not a complete, attributable PASS of a clean checkout.
 */
export function buildSuiteEvidence(input: SuiteEvidenceProductionInput): SuiteEvidenceProduction {
  const { state, gate } = input;
  if (gate.suiteDecision !== 'PASS') {
    return { ok: false, reason: 'the suite did not pass the statistical gate' };
  }
  if (input.repositoryId === undefined) {
    return {
      ok: false,
      reason:
        'no repository identity is available; pass --repository-id or set GITHUB_REPOSITORY_ID',
    };
  }
  if (!state.isClean) {
    return { ok: false, reason: 'the checkout had uncommitted or untracked changes' };
  }

  const decisions = [...gate.perEvalDecisions].sort((left, right) => left.index - right.index);
  if (decisions.length !== state.evalFiles.length) {
    return { ok: false, reason: 'the gate result does not cover every eval in the suite' };
  }
  const evals: SuiteEvidence['evals'] = [];
  for (const [position, decision] of decisions.entries()) {
    const file = state.evalFiles[position];
    if (
      file === undefined ||
      decision.index !== position ||
      decision.decision !== 'PASS' ||
      decision.evaluationId === undefined ||
      decision.runId === undefined
    ) {
      return { ok: false, reason: 'an eval result is not an identified PASS' };
    }
    evals.push({
      file,
      evaluationId: decision.evaluationId,
      runId: decision.runId,
      decision: 'PASS',
    });
  }

  const parsed = suiteEvidenceSchema.safeParse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    repository: input.repositoryId,
    commit: state.headCommit,
    suiteFile: state.suiteFile,
    workspaceId: gate.workspaceId,
    evaluatedAt: input.completedAt.toISOString(),
    decisionSource: 'STATISTICAL',
    suiteDecision: 'PASS',
    configurationFingerprint: state.configurationFingerprint,
    evals,
  });
  return parsed.success
    ? { ok: true, evidence: parsed.data }
    : { ok: false, reason: 'the evidence record failed its own schema' };
}
