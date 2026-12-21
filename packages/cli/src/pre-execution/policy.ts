import { z } from 'zod';

import { describeAllowPathProblem } from './path-pattern.js';

/**
 * Suite-level pre-execution policy, declared in the suite manifest:
 *
 *   preExecution:
 *     allowPaths:
 *       - README.md
 *       - docs/**
 *     evidenceMaxAgeHours: 24
 *
 * When every changed path matches `allowPaths` and a statistical PASS for the
 * same configuration is at most `evidenceMaxAgeHours` old, `suite gate` can
 * reuse that PASS instead of submitting fresh evaluations.
 */
export type PreExecutionPolicy = {
  allowPaths: readonly string[];
  evidenceMaxAgeHours: number;
};

const MAX_ALLOW_PATHS = 1_000;
const MAX_ALLOW_PATH_LENGTH = 4_096;

const allowPathSchema = z
  .string()
  .max(MAX_ALLOW_PATH_LENGTH)
  .superRefine((pattern, context) => {
    const problem = describeAllowPathProblem(pattern);
    if (problem !== undefined) {
      context.addIssue({
        code: 'custom',
        message: `allowPaths entry ${JSON.stringify(pattern)} ${problem}`,
      });
    }
  });

export const preExecutionPolicySchema = z
  .object({
    allowPaths: z.array(allowPathSchema).min(1).max(MAX_ALLOW_PATHS),
    evidenceMaxAgeHours: z.number().int().positive(),
  })
  .strict();

/**
 * Order and duplicates in `allowPaths` carry no meaning, so comparisons and
 * fingerprints use the sorted, de-duplicated list.
 */
export function normalizePreExecutionPolicy(policy: PreExecutionPolicy): PreExecutionPolicy {
  return {
    allowPaths: [...new Set(policy.allowPaths)].sort(),
    evidenceMaxAgeHours: policy.evidenceMaxAgeHours,
  };
}
