import { posix } from 'node:path';

import { z } from 'zod';

import { DEFAULT_RUNS_PER_SCENARIO } from '../actions/evaluations.js';
import { configuredRunFileSchema } from '../configured-run/validation.js';
import type { SuiteManifest, SuiteManifestEntry } from '../suite/manifest.js';
import { canonicalGatePolicy, canonicalJson } from './fingerprint.js';
import { normalizePreExecutionPolicy } from './policy.js';

/**
 * Protected fields: the parts of a suite that decide what a release has to
 * pass and how it is judged. Once pre-execution gating is enabled, the
 * candidate must match the trusted baseline on all of them; any difference,
 * including removing the policy, blocks until the baseline is updated.
 *
 * Eval paths are compared as declared, because the trusted manifest is
 * usually a copy stored outside the checkout and its paths would resolve
 * somewhere else. Gate policies are compared after the suite default is
 * merged into each eval, so moving a threshold without changing its effect
 * is not a difference.
 *
 * The evaluation methodology of each eval file is compared by
 * `evaluationMethodology`; everything else in an eval file is what gets
 * evaluated, and a change to it leads to an evaluation, not a block.
 *
 * Values are compared as the run would use them: a `--workspace` or
 * `--judge-model-id` given to both runs replaces what the files say, so a
 * file change it overrides is not a difference.
 */

export type ProtectedField =
  | 'suite membership'
  | 'gate policies'
  | 'pre-execution policy'
  | 'workspace'
  | 'evaluation methodology';

function normalizeDeclaredPath(declared: string): string {
  return posix.normalize(declared);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** How an eval is matched between the candidate and the trusted manifest: its declared path. */
export function declaredEvalKey(entry: SuiteManifestEntry): string {
  return normalizeDeclaredPath(entry.declaredFile ?? entry.file);
}

type ManifestField = Exclude<ProtectedField, 'evaluation methodology'>;

function protectedValues(
  manifest: SuiteManifest,
  workspaceOverride: string | undefined,
): Record<ManifestField, string> {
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
    workspace: canonicalJson(workspaceOverride ?? manifest.workspaceId),
    'suite membership': canonicalJson(entries.map((entry) => entry.file)),
    'gate policies': canonicalJson(entries.map((entry) => [entry.file, entry.gate])),
    'pre-execution policy': canonicalJson(
      policy === null
        ? null
        : { allowPaths: [...policy.allowPaths], evidenceMaxAgeHours: policy.evidenceMaxAgeHours },
    ),
  };
}

/** Lists the manifest's protected fields on which the candidate differs from the trusted baseline. */
export function changedProtectedFields(
  candidate: SuiteManifest,
  trusted: SuiteManifest,
  workspaceOverride?: string,
): ProtectedField[] {
  const candidateValues = protectedValues(candidate, workspaceOverride);
  const trustedValues = protectedValues(trusted, workspaceOverride);
  return (Object.keys(candidateValues) as ManifestField[]).filter(
    (field) => candidateValues[field] !== trustedValues[field],
  );
}

const methodologySchema = configuredRunFileSchema.shape.methodology;
const selectedMetricsSchema = z.array(z.string().trim().min(1)).min(1);

function objectOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * How an eval file is judged, as one comparable string, or `undefined` when
 * the file does not hold it in a valid form. This is its `methodology` block,
 * which Autoeval stores as the evaluation's methodology version (judge model,
 * evaluator instructions, runs per scenario, user system, change log), plus
 * `configuration.selectedMetrics`, the metrics the judge scores, as written,
 * and the context type, which decides whether the suite gate applies the
 * overall and scenario thresholds or the per-metric ones. Unset values equal
 * their defaults; a configuration without `contextType` is a scenario. A
 * `--judge-model-id` override replaces the judge model ID, as it does for the
 * run.
 */
export function evaluationMethodology(
  evalFile: unknown,
  judgeModelIdOverride?: string,
): string | undefined {
  const file = objectOrUndefined(evalFile);
  const methodology = methodologySchema.safeParse(file?.methodology);
  const metrics = selectedMetricsSchema.safeParse(
    objectOrUndefined(file?.configuration)?.selectedMetrics,
  );
  if (!methodology.success || !metrics.success) return undefined;
  const value = methodology.data;
  const contextType = objectOrUndefined(file?.configuration)?.contextType;
  return canonicalJson({
    contextType: typeof contextType === 'string' ? contextType : 'scenario',
    userSystemId: value.userSystemId ?? null,
    judgeModel: value.judgeModel,
    judgeModelId: (judgeModelIdOverride ?? value.judgeModelId).toLowerCase(),
    runsPerScenario: value.runsPerScenario ?? DEFAULT_RUNS_PER_SCENARIO,
    evaluatorInstructions: value.evaluatorInstructions,
    changeLog: value.changeLog ?? '',
    selectedMetrics: metrics.data,
  });
}
