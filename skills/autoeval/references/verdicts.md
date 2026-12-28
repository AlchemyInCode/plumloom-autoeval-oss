# Verdicts and exit codes

Source of truth: `docs/public/release-gating.md` and `docs/public/cli-reference.md` in the Autoeval
repository. This file is a short map for agents. When it and those documents disagree, they win.

## Verdicts

| Verdict        | Meaning                                                                                |
| -------------- | -------------------------------------------------------------------------------------- |
| `PASS`         | Every configured threshold was met.                                                    |
| `FAIL`         | The run completed and at least one score is below its threshold.                       |
| `INCONCLUSIVE` | Evidence exists but cannot decide. Blocks a release, the same as a failure.            |
| `ERROR`        | An evaluation could not be executed or its results could not be read. Suite gate only. |

A suite takes the worst per-evaluation decision, in the order `ERROR`, `FAIL`, `INCONCLUSIVE`,
`PASS`. There is no averaging. An empty suite is `INCONCLUSIVE`.

## What makes a result INCONCLUSIVE

- No threshold is configured for the evaluation.
- A required metric is missing, or reports `has_data: false`.
- A required score or confidence interval is unavailable.
- With multiple scenario trials, the 95% confidence interval straddles the threshold.
- Convergence was required and not reached, on a result that would otherwise pass.

One difference to know: with `autoeval gate` on a scenario evaluation, missing scenario evidence
fails its check instead of being inconclusive.

## Exit codes

| Command               | Code | Meaning                                                |
| --------------------- | ---- | ------------------------------------------------------ |
| `autoeval suite gate` | `0`  | `PASS`, or `ALLOW` from a pre-execution policy         |
|                       | `1`  | `FAIL`, `INCONCLUSIVE`, or `BLOCK`                     |
|                       | `5`  | `ERROR`                                                |
| `autoeval gate`       | `0`  | Every threshold was met.                               |
|                       | `1`  | A threshold was not met, or the gate was inconclusive. |
|                       | `5`  | The run ended in a non-completed state.                |
| `autoeval doctor`     | `0`  | Every check passed.                                    |
|                       | `2`  | At least one check failed.                             |
| Any command           | `2`  | Usage error.                                           |
|                       | `3`  | Authentication or authorization error.                 |
|                       | `4`  | Network, upstream or timeout error.                    |

`FAIL` and `INCONCLUSIVE` share exit code `1`. Tell them apart with `--json` or the printed report.

## Reading `suite gate --json`

The payload has `workspaceId`, `suiteDecision`, `counts`, `perEvalDecisions` and `failureClusters`.
Each entry in `perEvalDecisions` carries `checks`, `evidence` and `reason`. Each failure cluster has
a category (`threshold`, `inconclusive` or `execution`), a count, the contributing evaluations and
one verbatim example.

A suite with a `preExecution` policy also carries `preExecutionDecision`:

- `EVALUATE`: the suite ran. Report the suite verdict as usual. With `--decision-only` nothing ran
  and there is no `suiteDecision`: say that the suite needs fresh evaluations, not a verdict.
- `ALLOW`: nothing was evaluated, because only allowed paths changed and an earlier `PASS` still
  applies. There is no `suiteDecision`. Say that the evaluations were skipped and quote
  `preExecution.reason`; do not report `PASS`.
- `BLOCK`: nothing was evaluated. Report `preExecution.reason`, and
  `preExecution.changedProtectedFields` when it is there. With `TRUSTED_MANIFEST_MISSING`, the suite
  needs the approved manifest, which CI passes with `--trusted-manifest`; ask the user where it comes
  from. With `TRUSTED_EVAL_UNAVAILABLE`, CI did not put the approved eval files, or the files they
  reference, next to that manifest. When `changedProtectedFields` includes `evaluation methodology`,
  the change alters how an eval is judged (its `methodology` block, selected metrics, or context
  type); with `test scenarios`, `expected answers`, or `reference documents`, it alters what an eval
  is tested on. Either has to land on the protected branch first. With `INPUT_OUTSIDE_CHECKOUT` or `INPUT_NOT_COMMITTED`, an eval names a file outside
  the repository, one that is not committed or has uncommitted edits, one under `.git`, or one that
  is not a regular file; the gate
  stops before reading it. The file has to be committed to the repository and named from there. With
  `INPUT_CHANGED_DURING_CHECK`, a file changed while the gate was checking it. A `BLOCK` with
  `GIT_UNAVAILABLE`
  means Git could not verify the eval inputs in `HEAD`. Check that CI can read the checked-out commit.
  Do not edit the manifest, the policy, or the evidence to get past a `BLOCK`.
