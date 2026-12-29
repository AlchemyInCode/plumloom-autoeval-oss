# Release gating for CI

How Autoeval turns evaluation results into a release decision. Two surfaces share the same evidence model: the single-evaluation gate (`autoeval gate`) for one committed evaluation, and the suite gate (`autoeval suite gate`) for a manifest of eval files. Task walkthroughs live in the [command guide](./commands.md); per-command options live in the [CLI reference](./cli-reference.md). A suite can also skip evaluations for changes that cannot affect it; see [change-aware gating](#change-aware-gating-skip-evaluations-a-change-cannot-affect).

---

## Single-evaluation gate: `autoeval gate`

The release gate evaluates the scored result for an already-configured Autoeval evaluation and
fails the workflow when that result misses configured thresholds. When the evaluation already has
a completed run, the gate can reuse that run and result, keep the same Run ID, and decide
immediately instead of forcing a new run. If the returned run is not terminal, the CLI polls it
before reading results. The gate reuses the existing evaluation, run, status, and results
capabilities; it introduces no new backend evaluation system.

### Single-evaluation gate versus suite gate

| Aspect           | `autoeval gate <evaluation-id>`                                                          | `autoeval suite gate --manifest <file>`                                                          |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Input            | one already-configured evaluation UUID                                                   | a manifest listing eval files and a workspace                                                    |
| Thresholds       | CLI flags or a `--thresholds` JSON file                                                  | `gate` blocks in the manifest, suite-level with per-eval overrides                               |
| Execution        | reuses an existing completed run/result when available; otherwise polls the returned run | three planes: bounded-concurrency execution, off-plane results, pure gate                        |
| Verdict          | `PASS \| FAIL \| INCONCLUSIVE` against the flag thresholds                               | per-eval `PASS \| FAIL \| INCONCLUSIVE \| ERROR`, rolled up `ERROR > FAIL > INCONCLUSIVE > PASS` |
| Missing metric   | scenario: fails; conversation / agent trace: `INCONCLUSIVE`                              | `INCONCLUSIVE` (evidence exists but cannot decide) and still blocks the release                  |
| Session evidence | configured `per_metric.<metric>.score` only                                              | configured `per_metric.<metric>.score` only                                                      |
| Multiple trials  | not interval-aware                                                                       | 95% confidence-interval comparison plus convergence classification                               |
| Exit codes       | `0` pass, `1` threshold miss, `5` non-completed run                                      | `0` `PASS`, `1` `FAIL`/`INCONCLUSIVE`, `5` `ERROR`                                               |

Use the single-evaluation gate when one committed evaluation is the release signal. Use the suite
gate when a release depends on a set of eval files reviewed alongside the code.

### Developer workflow

1. Configure the evaluation once (in Plumloom, or locally with `autoeval eval run-configured`).
2. Store the `pl_sk_` key as the repository secret `AUTOEVAL_API_KEY` and the evaluation UUID as
   the repository variable `AUTOEVAL_EVALUATION_ID`.
3. Add the action to a workflow with thresholds.
4. On each pull request the action requests the evaluation's run. If an existing completed run is
   available, the action reuses that Run ID and evaluates its result immediately. If the returned
   run is still active, the action waits for a terminal state. It then compares the results with
   the thresholds, writes a job summary, and passes or fails the job.

Anything CI does is reproducible locally:

```bash
autoeval gate <evaluation-id> --min-overall 4.0 --min-scenario 3.5
autoeval gate <evaluation-id> --metric factuality=4.0 --metric tone=3.5
```

### Pre-flight with `autoeval doctor`

Run `autoeval doctor` before the gate step so a bad key, an unreachable workspace, or a disabled
model ID fails in seconds instead of after a billable run:

```bash
autoeval doctor --workspace <workspace-id> --input ./evals/refund-policy.json
```

It is read-only, reports every problem in one pass with a hint per failure, and exits `2` when the
report is blocked. It accepts the same `--judge-model-id` and `--primary-model-id` overrides as
`suite gate`, so the pre-flight checks the models the gate will actually run with. See
[suite execution and release gating](#30-doctor-pre-flight).

### Authentication

The action passes the key to the CLI step as `AUTOEVAL_API_KEY`. Autoeval connects to its fixed
Plumloom API endpoint automatically. The key is never placed on the command line, echoed, or
persisted (see [ADR 0002](../internal/adr/0002-cli-credential-storage.md)). CI needs no credential
store; the key environment variable takes precedence over it.

### Thresholds

| Input                 | CLI flag                | Applies to                                  |
| --------------------- | ----------------------- | ------------------------------------------- |
| `min-overall`         | `--min-overall`         | scenario context                            |
| `min-scenario`        | `--min-scenario`        | scenario context (every scenario and model) |
| `min-judge-agreement` | `--min-judge-agreement` | scenario context                            |
| `metrics`             | `--metric name=score`   | conversation, agent trace (only evidence)   |
| `thresholds-file`     | `--thresholds`          | all contexts                                |

Thresholds can also live in a committed JSON file so they are reviewed alongside code:

```json
{
  "minOverall": 4.0,
  "minScenario": 3.5,
  "minJudgeAgreement": 0.66,
  "metrics": { "factuality": 4.0 }
}
```

Individual flags/inputs override file values (per-metric maps are merged, flag wins per metric). At least one threshold must be set. For scenario evals an unavailable score fails the gate rather than passing silently. For conversation and agent trace an unavailable score, a missing metric, or `has_data: false` is `INCONCLUSIVE` and still blocks the release; it is never coerced to zero.

### Metrics used

- **scenario** — canonical overall, per-scenario minimum, and judge-agreement checks. Overall uses the primary model from model performance, falling back to the comparison summary mean; the per-scenario minimum comes from the scenario comparison reader.
- **conversation** — configured `per_metric.<metric>.score` values only, requiring `has_data: true`. `outcome.achieved` and `outcome.score` come from a separate outcome-judge path and are never gated on.
- **agent trace** — the same per-metric evidence as conversation. Summary/insights, model-performance confidence intervals, and the trajectory score are reported but never gated on.

This is the same evidence model the suite gate uses, so `autoeval gate` and `autoeval suite gate` agree for both session context types.

### Custom gates from JSON results

For policies beyond the built-in threshold flags, capture the structured result payload and apply
your own CI logic:

```bash
autoeval --json results <evaluation-id> <run-id> > autoeval-results.json
```

Branch on `contextType` before reading context-specific evidence. Scenario results expose model
scores and their `mean`, `sample_size`, `std_dev`, and 95% confidence-interval fields under
`modelPerformance.models[].scores`; per-scenario model performance under
`scenarioComparison.scenarios[].model_scores[].score`; and response status, best-run score, and
token, cost, and latency metadata under `modelResponses.outputs[].model_responses[]`. A custom gate
can combine only the fields its policy needs—for example, a metric floor plus a confidence bound
or variability limit—and return a nonzero CI exit code when the policy is not met. Treat missing
data or `has_data: false` explicitly rather than coercing it to a passing score.

### Exit codes

| Code | Meaning                                               |
| ---- | ----------------------------------------------------- |
| 0    | Every configured threshold met                        |
| 1    | A threshold was not met, or the gate was inconclusive |
| 2    | Usage or validation error                             |
| 3    | Authentication, authorization, or plan restriction    |
| 4    | Network, upstream, or timeout                         |
| 5    | The run ended in a non-completed state                |

`fail-on-timeout: 'false'` turns a polling timeout into a neutral (passing) job; the run keeps going server-side and can be inspected with `autoeval status`.

### Job summary

The action appends a markdown summary containing the verdict, evaluation and run UUIDs, context type, duration, and a threshold table with failing rows marked. On infrastructure failures it prints the error message and its remediation hint plus the `autoeval status` command to resume checking. Only the CLI's redacted JSON output is used, so no credentials or raw upstream payloads reach the summary.

### Example workflow

```yaml
name: Autoeval release gate

on:
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write

jobs:
  evaluate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/autoeval-gate
        with:
          evaluation-id: ${{ vars.AUTOEVAL_EVALUATION_ID }}
          api-key: ${{ secrets.AUTOEVAL_API_KEY }}
          min-overall: '4.0'
          min-scenario: '3.5'
          metrics: |
            factuality=4.0
```

---

## Suite execution and release gating: `autoeval suite gate`

### 1. Three-plane suite architecture

A suite manifest names a workspace and lists eval files. Running it moves each eval through
three planes. Each plane reads only what the previous one produced, so each is separately
testable and no plane re-implements a capability that already exists.

```text
manifest ──► execution plane ──► results plane ──► gate plane ──► CI exit code
 (files)      create/run/poll      fetch results     pure decision
```

#### 1.1 Execution plane

`packages/cli/src/suite/execution.ts` (`runTwoPlaneSuite`) drives a bounded worker pool over
the manifest's eval files. Per eval it calls the injected `execute` callback, which in
`packages/cli/src/actions/suite.ts` composes the existing actions: read and validate the eval
file, `createEvaluation`, then `runConfiguredEvaluation` (which submits the configured run and
polls to a terminal execution state).

- Concurrency: `--concurrency` (default `3`) caps how many evals execute at once.
- Stagger: `--stagger-ms` (default `250`) spaces successive starts so a suite does not
  submit a burst of runs at the same instant.
- A slot is held **only while an eval is executing**. The moment an eval reaches a terminal
  execution state the slot is released and the next queued eval starts.

What it hands off: `SuiteEvalExecution` — evaluation ID and name, context type, run ID,
terminal state, elapsed time, and `statusRaw`, the terminal run-status payload the gate plane
later reads convergence evidence from.

#### 1.2 Results plane

As soon as an eval finishes executing, a result fetch is enqueued **off the execution plane**
with its own concurrency budget (`resultConcurrency`, defaulting to the execution budget). The
fetch calls the existing `getResults` action, which waits for results to become ready and
normalizes the payload per context type.

Because the results plane never occupies an execution slot, result fetching for finished evals
overlaps with evals that are still running. Wall-clock time for a suite is therefore bounded by
execution, not by serialized result retrieval.

#### 1.3 Gate plane

`packages/cli/src/gate/decision.ts` plus `packages/cli/src/actions/suite-gate.ts`. It runs after
both planes are drained and is **pure**: no I/O, no new backend fields. It maps each eval's
terminal status, result payload, and raw run status to `PASS | FAIL | INCONCLUSIVE | ERROR`,
then rolls those up into one suite decision and a process exit code.

#### 1.4 Data flow between planes

| Stage           | Produced by                   | Consumed by     | Payload                                                                   |
| --------------- | ----------------------------- | --------------- | ------------------------------------------------------------------------- |
| eval file paths | manifest parser               | execution plane | absolute paths resolved against the manifest directory                    |
| execution       | `createEvaluation` + run/poll | results, gate   | `evaluationId`, `runId`, `contextType`, `state`, `elapsedMs`, `statusRaw` |
| results         | `getResults`                  | gate            | normalized `EvaluationResults` per context type                           |
| decision        | `decideEvalGate` + roll-up    | output, exit    | per-eval checks, evidence, reason; suite verdict and counts               |

#### 1.5 Failure isolation

Each eval carries its own record with a status of `completed`, `execution_failed`, or
`result_failed`, plus an error message. A failure in either plane is recorded against that eval
only; every other eval keeps going and the suite still produces a complete summary. `suite run`
reports `completed` versus `failed` counts; `suite gate` converts both failure statuses into an
`ERROR` decision for that eval.

#### 1.6 Why execution `COMPLETED` is not a quality `PASS`

`COMPLETED` means the backend finished the run: prompts were sent, judges scored, and results
are available. It says nothing about whether the scores clear the bar a release requires — a
run can complete perfectly and still score 2.1 against a 4.0 threshold, or complete with a
confidence interval too wide to decide anything. Quality is a separate judgement made in the
gate plane against thresholds the developer committed next to the eval files. Missing or
unusable evidence blocks the release rather than passing quietly.

---

### 2. Release-gating logic

Thresholds come from the manifest's `gate` blocks (`packages/cli/src/gate/policy.ts`):
`minOverall`, `minScenario`, and `metrics` (a map of metric name to minimum score). A per-eval
`gate` block overrides the suite default field by field.

#### 2.1 Scenario, single trial

Run mode is detected from `progress.totalRuns` in the terminal run status, falling back to
whether the result cells carry confidence intervals. With a single trial, comparison is a point
estimate:

- `mean >= threshold` → `PASS`
- `mean < threshold` → `FAIL`
- `mean` null / absent, `has_data: false`, or an errored scenario cell → `INCONCLUSIVE`

A missing score is never treated as zero. `minOverall` applies to the primary model's overall
cell; `minScenario` applies to every scenario cell for that primary model.

#### 2.2 Scenario, multiple trials

With multiple trials the point estimate is not defensible on its own, so gating compares the
95% confidence interval against the threshold:

| Condition                        | Decision       | Meaning                                 |
| -------------------------------- | -------------- | --------------------------------------- |
| `ci95_lower >= threshold`        | `PASS`         | the whole interval clears the bar       |
| `ci95_upper < threshold`         | `FAIL`         | the whole interval is below the bar     |
| interval straddles the threshold | `INCONCLUSIVE` | evidence cannot separate pass from fail |
| interval bound null/absent       | `INCONCLUSIVE` | required evidence unavailable           |

#### 2.3 Convergence enabled versus fixed-N

`classifyConvergence` reads `evaluationMetrics.autoStopTriggered.reason`,
`achievedConsistency`, `targetConsistency`, `targetConsistencyOperator`, and
`failureDetails.failureReason`:

- `OPTIMAL_CONFIDENCE_REACHED` → `CONVERGED`.
- No consistency target (absent, null, or `<= 0`) → `NOT_APPLICABLE`: convergence was never
  enabled, this is a run with a fixed number of trials and interval-only gating applies.
- A target exists → compare `achievedConsistency` using `targetConsistencyOperator`.
  `MAX_RUNS_REACHED` on its own does **not** prove a convergence failure.
- A failure reason, or a non-terminal/failed run state → `ERROR`.
- None of the fields present → `UNKNOWN` with `fieldsUnavailable: true`; gating falls back to
  interval-only and does not claim convergence awareness.

When convergence is `NOT_CONVERGED`, an otherwise-passing eval becomes `INCONCLUSIVE`; an
already-`FAIL` eval stays `FAIL`. `ERROR` convergence makes the eval `ERROR`.

#### 2.4 Conversation per-metric gating

Gates on `per_metric.<metric>.score` for the metrics named in the policy, and nothing else.
Score at or above threshold passes, below fails, and a metric missing from the payload or
carrying `has_data: false` is `INCONCLUSIVE`.

#### 2.5 Agent Trace per-metric gating

Identical rules and identical field path as conversation. Agent Trace model-performance
confidence intervals are not used.

#### 2.6 Decision semantics

| Decision       | Meaning                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `PASS`         | every configured criterion was met on usable evidence                                                                                    |
| `FAIL`         | evidence is usable and a criterion was not met                                                                                           |
| `INCONCLUSIVE` | evidence exists but cannot decide — missing score, straddling interval, unmet convergence, or **no thresholds configured for this eval** |
| `ERROR`        | execution failed, results could not be fetched, or the run reported a failure                                                            |

An eval with no threshold applicable to its context, or whose applicable thresholds produce no
gate checks, is `INCONCLUSIVE`, never a silent pass. A mixed policy can contain both scenario and
session-metric thresholds; each eval uses only the thresholds for its own context.

#### 2.7 Suite roll-up and CI exit codes

Roll-up precedence is `ERROR > FAIL > INCONCLUSIVE > PASS`; an empty suite is `INCONCLUSIVE`.
There is no averaging and no synthetic suite score. Only `PASS` releases.

| Suite decision | Error code                | Exit |
| -------------- | ------------------------- | ---- |
| `PASS`         | —                         | 0    |
| `FAIL`         | `SUITE_GATE_FAIL`         | 1    |
| `INCONCLUSIVE` | `SUITE_GATE_INCONCLUSIVE` | 1    |
| `ERROR`        | `SUITE_GATE_ERROR`        | 5    |

`FAIL` and `INCONCLUSIVE` share exit `1` (both block a release for a quality reason) but stay
distinguishable through the error code, the human report, and the JSON payload.

#### 2.8 Fields explicitly excluded from gating

| Excluded field                      | Why                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `outcome.achieved`, `outcome.score` | backend defects make these unreliable for conversation and agent trace today   |
| generated summaries and insights    | prose produced by a model; not a stable release signal                         |
| Agent Trace model-performance CI    | not a per-metric quality bar; per-metric scores are the gating surface         |
| judge agreement in suite gating     | belongs to the single-eval `autoeval gate` threshold set, not the suite policy |

---

### 3. CLI usage

#### 3.0 `doctor` pre-flight

```bash
autoeval doctor --manifest autoeval.suite.yaml [--json]
```

A suite costs time and evaluation usage, so the failures worth catching are the ones knowable
before the first run is submitted. `doctor` runs four read-only checks — authentication and scopes,
workspace reachability, the model catalog, and manifest plus eval-file syntax including whether
each declared model ID is actually enabled for the account — and reports all of them in one pass
rather than stopping at the first. It creates nothing and submits no runs.

Each check is `pass`, `fail`, or `skipped` (a check that depends on a failed one is skipped, not
reported as a second failure) and a failing check carries an actionable hint. The report is `ready`
or `blocked`; `blocked` exits `2` with `DOCTOR_BLOCKED`. Run it as the CI step immediately before
`suite gate`.

Implementation: `packages/cli/src/actions/doctor.ts`, tests in `packages/cli/tests/doctor.test.ts`.

#### 3.1 `suite run`

```bash
autoeval suite run --manifest autoeval.suite.yaml [--concurrency 3] [--stagger-ms 250] [--json]
```

Creates and runs every eval in the manifest, then prints a per-eval summary: source file,
evaluation ID, run ID, context type, terminal execution state, status, and fetched results.
Execution-only; it makes no release judgement.

#### 3.2 `suite gate`

```bash
autoeval suite gate --manifest autoeval.suite.yaml [--concurrency 3] [--stagger-ms 250] [--json]
```

Runs the same two planes, then adds the gate plane and exits non-zero for any non-`PASS`
verdict.

#### 3.3 Manifest gate-policy example

```yaml
workspace: ffffffff-ffff-4fff-8fff-ffffffffffff
gate:
  minOverall: 4.0
  minScenario: 3.5
evals:
  - ./evals/refund-policy.autoeval.json # inherits the suite defaults
  - file: ./evals/support-conversation.autoeval.json
    gate:
      metrics:
        factuality: 4.0
        relevance: 3.8
  - file: ./evals/agent-tool-use.autoeval.json
    gate:
      minOverall: 4.5 # overrides the suite default for this eval only
      metrics:
        tool_selection: 4.0
```

YAML and JSON are both accepted; paths resolve relative to the manifest. `gate` blocks are read
by the CLI only and are never sent to the backend.

#### 3.4 Human output

```text
Suite release gate: ERROR
Workspace      ffffffff-ffff-4fff-8fff-ffffffffffff
PASS           1
FAIL           0
INCONCLUSIVE   0
ERROR          1

Blocking evals
- Agent Trace tool use [ERROR]
  context: agent_trace
  run: 66666666-6666-4666-8666-666666666666
  reason: results endpoint returned 500
```

Passing evals are not listed individually; the counts plus the blocking list are what a CI log
reader needs.

#### 3.5 JSON output

`--json` emits exactly one payload:

```json
{
  "workspaceId": "ffffffff-ffff-4fff-8fff-ffffffffffff",
  "suiteDecision": "FAIL",
  "counts": { "PASS": 2, "FAIL": 1, "INCONCLUSIVE": 0, "ERROR": 0 },
  "perEvalDecisions": [
    {
      "index": 0,
      "inputFile": "/repo/evals/refund-policy.autoeval.json",
      "evaluationName": "Refund policy",
      "evaluationId": "…",
      "runId": "…",
      "contextType": "scenario",
      "decision": "FAIL",
      "reason": "Scenario Checkout: score is below the required threshold",
      "checks": [
        {
          "metric": "scenario:Checkout",
          "label": "Scenario Checkout",
          "threshold": ">= 3.50",
          "actual": "3.20",
          "basis": "mean",
          "decision": "FAIL",
          "reason": "score is below the required threshold",
          "evidence": { "mean": 3.2, "ci95Lower": null, "ci95Upper": null }
        }
      ],
      "evidence": { "runMode": "single_run", "runState": "COMPLETED", "totalRuns": 1 }
    }
  ]
}
```

#### 3.6 Failure clustering

A blocked suite usually has fewer causes than failures. `suite gate` therefore ends its report with
a cluster table, and `--json` adds a `failureClusters` array; `suite run` emits the same field for
execution and result-plane errors.

Every blocking eval contributes one seed: an execution or result-plane error, a failed threshold
check, or an inconclusive verdict. Seeds are grouped on a normalized signature — identifiers, UUIDs,
numbers, and magnitudes are stripped — so `HTTP 502` and `HTTP 504` from the same outage collapse
into one cluster instead of two, and one metric failing across ten evals reads as one cause.

```text
Failure clusters
Cause                                             Category      Count  Evals
Metric factuality below threshold                 threshold         4  refund-policy, support-conversation, …
Upstream error while fetching results             execution         2  agent-trace-tool-use, …
No threshold configured                           inconclusive      1  smoke-scenario
```

Each cluster carries a category (`threshold`, `inconclusive`, `execution`), a count, the
contributing eval labels in suite order, and one verbatim exemplar message so the original wording
is never lost. Clusters are ordered by count, so the first row is the one worth fixing first.
Clustering is presentation only: it never changes a per-eval decision, the suite roll-up, or the
exit code.

Implementation: `packages/cli/src/suite/reporting.ts` (`clusterSuiteFailures`,
`clusterExecutionFailures`), rendered by `packages/cli/src/output/human.ts`.

#### 3.7 GitHub Actions usage

```yaml
name: Release gate

on: [pull_request]

permissions:
  contents: read

jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22.13'
      - run: npm install -g @plumloom/cli
      - name: Gate the release on the suite
        env:
          AUTOEVAL_API_KEY: ${{ secrets.AUTOEVAL_API_KEY }}
          AUTOEVAL_PR_RELIABILITY_COMMENT: 'true'
          AUTOEVAL_REPORT_MATRIX_ID: default
          GITHUB_TOKEN: ${{ github.token }}
        run: autoeval suite gate --manifest autoeval.suite.yaml --json
```

The key is passed as an environment variable only — never on the command line, echoed, or
persisted (see [ADR 0002](../internal/adr/0002-cli-credential-storage.md)). A non-zero exit fails the job;
`FAIL`, `INCONCLUSIVE`, and `ERROR` remain distinguishable in the emitted JSON. The composite
action in `.github/actions/autoeval-gate/` covers the single-evaluation `autoeval gate` flow and
is documented in the [release gate guide](#single-evaluation-gate-autoeval-gate).

For a same-repository pull request, the opt-in reporting variables make `suite gate` create or
update one context-aware PR comment for the manifest, job, and matrix identity. Give each matrix
cell a stable, unique `AUTOEVAL_REPORT_MATRIX_ID`. The report displays the existing gate verdict
and only the reliability evidence applicable to each evaluation context; it does not pool evidence
across contexts. Fork pull requests are ineligible, and comment permission or API failures never
change the gate verdict or exit code. Use the guarded adopter workflow in
`.github/workflows/autoeval-suite-gate.yml.example` rather than granting write access to untrusted
fork code.

---

### 4. Implementation map

| File                                            | Responsibility                                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `packages/cli/src/suite/manifest.ts`            | Parse and validate YAML/JSON manifests, resolve eval paths, merge suite and per-eval gate policies. |
| `packages/cli/src/gate/policy.ts`               | `SuiteGatePolicy` schema, emptiness check, field-by-field policy merge.                             |
| `packages/cli/src/suite/execution.ts`           | Generic two-plane engine: bounded execution pool, stagger, off-plane result pool, per-eval records. |
| `packages/cli/src/actions/suite.ts`             | Wires the engine to real actions and produces `SuiteSummary`.                                       |
| `packages/cli/src/gate/decision.ts`             | Pure gate plane: run-mode detection, mean and CI checks, convergence classification, roll-up.       |
| `packages/cli/src/actions/suite-gate.ts`        | Applies policies to a `SuiteSummary`, produces the report and the CI exit error.                    |
| `packages/cli/src/reliability/evidence.ts`      | Extracts public-safe, context-aware reliability evidence from exact-run and result payloads.        |
| `packages/cli/src/github/reliability-report.ts` | Renders deterministic PR Markdown without changing gate decisions.                                  |
| `packages/cli/src/github/pr-comment.ts`         | Resolves eligible same-repository PRs and upserts one bot-owned REST issue comment per identity.    |
| `packages/cli/src/output/human.ts`              | `renderSuiteSummary` and `renderSuiteGateReport`.                                                   |
| `packages/cli/src/commands/program.ts`          | `suite run` / `suite gate` command definitions and option parsing.                                  |
| `packages/cli/src/commands/executor.ts`         | Command dispatch, concurrency/stagger defaults (`3` / `250 ms`), JSON versus human output.          |
| `packages/cli/src/pre-execution/`               | Change-aware gating: policy, path rules, Git reading, evidence, fingerprint, and the decision.      |
| `packages/cli/tests/suite-two-plane.test.ts`    | Plane behaviour: concurrency, stagger, off-plane fetching, failure isolation.                       |
| `packages/cli/tests/suite-gate.test.ts`         | Gating contract: every decision rule, roll-up precedence, exit codes, manifest policy merging.      |

#### Reuse of existing paths

Nothing in the suite layer re-implements evaluation lifecycle logic:

- **Create** — `createEvaluation` from `src/actions/evaluations.ts`, including the derived
  `userSystemId` behaviour.
- **Run and poll** — `runConfiguredEvaluation` from `src/actions/configured-runs.ts`, which uses
  the same configured-input validation and polling bounds as `eval create-from --run`.
- **Results** — `getResults` from `src/actions/results.ts`, with the same readiness polling and
  per-context normalization the standalone `results` command uses.
- **Errors and exit codes** — `AutoevalError` kinds map to the established exit-code table; the
  gate adds only the `gate_failed` kind used by `autoeval gate`.

---

### 5. Live validation findings

The gate was exercised end-to-end against the real backend with a suite containing a scenario
eval with a single trial, a scenario eval with multiple trials and convergence enabled, a conversation eval, and an
agent-trace eval (`examples/smoke/fixtures/`, including
`smoke-scenario-multirun.json`).

**Real convergence payload with multiple trials.** The terminal run status reported
`autoStopTriggered.reason: MAX_RUNS_REACHED` together with `achievedConsistency: 0.02`,
`targetConsistency: 0.1`, and `targetConsistencyOperator: "<"`.

**`targetConsistencyOperator` `<`.** The backend reports consistency as a _spread to stay
under_, not a score to exceed. A lower achieved value is therefore a better, converged run.

**Bug found and corrected.** `classifyConvergence` originally assumed higher-is-better and
compared `achieved >= target`, so this genuinely converged run was classified `NOT_CONVERGED`,
which downgraded a legitimately passing eval to `INCONCLUSIVE` and blocked the release.
The fix honours `targetConsistencyOperator` (`<`, `<=`, `>`, default `>=`) and is locked in by
regression tests covering both a met and a missed lower-is-better target.

**Final live suite behaviour.** After the fix the eval with multiple trials classified as `CONVERGED` and
passed on `ci95_lower >= threshold`; the scenario eval with a single trial and the conversation and agent-trace
evals gated on means and per-metric scores as designed; the suite verdict and exit code matched
the per-eval evidence. Result fetching for finished evals overlapped with still-running evals as
intended.

---

### 6. Packaging, CI, and release setup

#### npm publish flow

`@plumloom/cli` is the published package. `publishConfig` marks it public, package metadata
points at `https://github.com/plumloom-org/plumloom-autoeval`, and `prepublishOnly` runs the
public-boundary, build, test, and pack checks so a local publish cannot skip them.
`scripts/check-package-contents.mjs` and `scripts/check-public-boundary.mjs` reject any
closed-surface file that reaches the tarball.

#### Repository CI (`.github/workflows/ci.yml`)

- **Lint, typecheck, test** — `format:check`, `lint`, `typecheck`, `build`, `test` on Node 22.13.
- **Public package boundary** — `pnpm verify:public` builds, tests, and packs `@plumloom/cli`
  alone and fails on any closed-surface leak.
- **CLI smoke** — matrix over `ubuntu-latest`, `macos-latest`, `windows-latest`.

#### Cross-platform smoke tests

The smoke job installs and executes the built binaries so the native keyring dependency is
proven to install and load on every published platform. It runs `--version`, `--help`,
`suite gate --help`, and `eval create-from --help`, then boots the MCP server over stdio.

#### MCP `initialize` smoke test and the dummy key

The MCP stdio server resolves credentials when it boots its action context, before reading the
first JSON-RPC message. A CI runner has no keyring entry (nobody ran `autoeval login`) and no
TTY for the interactive prompt, so the server refuses to start and the step exits `1`.

The step therefore sets `AUTOEVAL_API_KEY: pl_sk_ci_smoke_placeholder`, a literal dummy value in
the workflow YAML scoped to that one step. It satisfies startup validation and is never used for a
backend request — the `initialize` handshake returns server capabilities and makes no API call,
and the assertion is only that the response contains `"result"`. It is not a secret and is not
stored in GitHub secrets or repository variables. A real key was rejected as unnecessary
credential exposure; skipping the step would leave the stdio server untested on Windows and macOS;
deferring credential resolution would be a production behaviour change made to satisfy a smoke
test.

#### Release workflow requirements (`.github/workflows/release.yml`)

- Triggered by a `v*` tag push, or manually with a dry-run input.
- Runs in the `npm-publish` environment with `id-token: write` for npm provenance.
- Re-runs `pnpm verify:public` so a failure is attributed to a named step.
- Fails when the tag does not match the `@plumloom/cli` version.
- Publishes with `--access public --provenance --ignore-scripts`, using `NPM_TOKEN`.

---

### 7. Known limitations and follow-ups

- **No retry or resume.** A suite that loses a run to a transient failure must be re-run in
  full; there is no `--from-run-ids` and no resumption from a partially completed suite. Re-runs
  are billable.
- **Convergence evidence depends on the API response.** The gate reads
  `autoStopTriggered.reason`, `achievedConsistency`, `targetConsistency`, and
  `targetConsistencyOperator` from the run status. If the backend stops emitting them, gating
  silently degrades to interval-only (`UNKNOWN`, `fieldsUnavailable: true`) rather than failing
  loudly.
- **`outcome.achieved` excluded.** Conversation and Agent Trace outcome fields are unreliable
  in the current backend, so they are deliberately not gated on. Revisit once the defects are
  fixed; that would be a gating-semantics change and needs an ADR update.
- **No per-eval timeout, and threshold coverage is still unchecked.** A slow eval is bounded only
  by the shared polling timeout. `autoeval doctor` now catches unparseable manifests, invalid eval
  files, and disabled model IDs before any billable run, but it does not check that every eval has
  a threshold — a manifest with no thresholds is still discovered as `INCONCLUSIVE` _after_ the
  runs have executed. Extending `doctor` with that check is the intended follow-up.
- **Remaining GitHub Actions items.** Nothing is failing today. Node 20 deprecation warnings
  from the runner's own actions appear in every job, including passing ones, and are outside
  this repository's control. The release workflow has not yet executed a real tagged publish, so
  the provenance path is verified only through dry runs.

---

## Change-aware gating: skip evaluations a change cannot affect

By default `suite gate` evaluates on every run, so a README fix costs as many tokens as a prompt
change. A suite can opt in to a pre-execution step that runs before any API key is read and decides
whether this change needs fresh evaluations:

| Decision   | When                                                                                                                                                                                                                                              | What happens                                         | Exit                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------- |
| `ALLOW`    | every changed path is allowed, and an earlier statistical `PASS` still covers this configuration                                                                                                                                                  | nothing is submitted; no key and no network are used | `0`                         |
| `EVALUATE` | anything else may affect behavior, or the evidence is missing, expired, or does not match                                                                                                                                                         | the suite runs and the statistical gate decides      | unchanged: `0`, `1`, or `5` |
| `BLOCK`    | the approved manifest, eval files, or files they reference cannot be verified, a protected field differs (the evaluation methodology and test data of each eval included), or the eval inputs are not committed regular files inside the checkout | nothing is submitted                                 | `1`, `PRE_EXECUTION_BLOCK`  |

An invalid manifest or eval file is a `BLOCK` too; it keeps its existing error and exits `2`, before
anything runs. `ALLOW` is a rule-based decision: human and JSON output label it as such, never as a
suite `PASS`, and it never produces new evidence. Without a policy, `suite gate` behaves exactly as
described above.

`--decision-only` stops after the decision. It reports `ALLOW`, `EVALUATE`, or `BLOCK` in the form
shown in [Output](#6-output) and exits without reading a key, contacting the API, or submitting
anything: `0` for `ALLOW` and `EVALUATE`, `1` for `BLOCK`. It cannot be combined with
`--evidence-out`, and a manifest without a policy is a usage error. Because `EVALUATE` exits `0`,
`--decision-only` is not a release gate on its own: read `preExecutionDecision`. CI uses it to decide
in a job that holds no credentials, and evaluates in another job only when the decision is
`EVALUATE`.

### 1. Opt in with a policy

```yaml
workspace: ffffffff-ffff-4fff-8fff-ffffffffffff
gate:
  metrics:
    factuality: 4.0
evals:
  - ./support-conversation.autoeval.json
preExecution:
  allowPaths:
    - README.md
    - docs/**
  evidenceMaxAgeHours: 24
```

- `allowPaths` lists the only paths that may change without a new evaluation. Patterns are relative
  to the repository root, use `/`, and are case-sensitive on every OS. `*` and `?` match within one
  path segment and `**` matches any number of segments; wildcards never match a name that starts
  with `.`, and `docs/**` covers what is inside `docs/`, not `docs` itself. Absolute paths, `..`,
  negation, braces, character classes, and backslashes are rejected.
- `evidenceMaxAgeHours` is how long an earlier `PASS` may be reused. It also bounds changes the CLI
  cannot see; see [Limits](#7-limits).

List only paths that cannot influence the application you evaluate. A path that does not match, a
dependency or lockfile included, always evaluates.

### 2. What always evaluates

Even inside an allowed path, these changes run the suite:

- an eval file, or an `artifactFile` or `referenceDocumentFiles` entry it names, unless the change
  is to its evaluation methodology or test data, which gives `BLOCK`
  ([Changing a protected field](#5-changing-a-protected-field));
- a symbolic link that changes, or a changed path that a symbolic link leads to;
- a submodule, file-type, or otherwise unclassifiable change;
- a rename out of an allowed directory, because both sides of a rename are checked.

The decision also needs a clean checkout, the evidence commit in local history, and that commit to
be an ancestor of the one checked out. If any of these cannot be established, the suite evaluates.

### 3. Evidence of an earlier PASS

`--evidence-out <file>` writes a JSON record after a statistical `PASS`, and only then: never for
`ALLOW`, `BLOCK`, `FAIL`, `INCONCLUSIVE`, or `ERROR`. It names the repository, the evaluated commit,
the suite, the workspace, each evaluation and run ID, the completion time, and a fingerprint of the
configuration: the API origin, the workspace and model overrides, every gate policy, the
pre-execution policy, the content of every eval file and file it references, and the CLI version.

- The file must not exist yet; an existing path stops the command with `EVIDENCE_OUTPUT_EXISTS`
  before anything is evaluated.
- Nothing is recorded from an unclean checkout, when the checkout changes while the evaluations run,
  or when what an eval sent differs from what the record describes. The evals send the bytes the
  pre-execution check verified, never a file as it is later on disk. The reason is in the output, and
  the release decision is not affected.
- `--prior-evidence <file>` offers a record for reuse. A record that is missing, unreadable, over
  1 MiB, malformed, of another version, dated in the future, expired, or recorded for another
  repository, workspace, suite, or configuration leads to `EVALUATE`. Reusing a record never changes
  its `evaluatedAt`.

### 4. Trusted baseline and evidence

The record proves nothing about where it came from, so your CI has to. Two inputs must come from
outside the checkout being gated:

- `--trusted-manifest <file>`: the approved version of the manifest, from the protected branch,
  stored with the approved eval files at the paths it lists, relative to it, and with the files those
  reference at the same relative paths, as an export of the approved commit holds them. Its
  workspace, suite membership, gate policies, and pre-execution policy must match the candidate
  manifest, and each eval's [evaluation methodology and test data](#5-changing-a-protected-field)
  must match its approved copy. Otherwise the decision is `BLOCK`, also when the candidate removes
  the policy. An approved eval file, or a file it references, that is missing, invalid, or inside the
  checkout gives `BLOCK` with `TRUSTED_EVAL_UNAVAILABLE`. When the trusted manifest sits at the
  manifest's own path in an export of the approved commit, as in the sample workflow, an absolute path
  that an approved eval names inside the checkout is read from the same place in the export; with any
  other layout, reference files by paths relative to the eval file. The trusted manifest, the
  approved files, and the evidence file are read only as regular files, never through a link to a
  network path.
- `--prior-evidence <file>`: an artifact from a CI run on the protected branch, never from a pull
  request run, because a pull request can change the workflow that produces it. Check that the
  record's `commit` is the commit that run was for: the CLI accepts any ancestor of the checked-out
  commit, so a record naming a commit of the pull request would hide the pull request's own changes.

The checkout is the Git repository that holds the manifest. An unknown checkout root gives `BLOCK`.
Every eval file and every file it names must be inside that checkout, committed as a regular file in
`HEAD`, and hold the committed bytes, or the same lines with CRLF endings where Git converted them.
The CLI verifies the eval files before reading their references, then verifies the files they name
before validation. Files outside the checkout, uncommitted files or edits, and files under `.git`
give `BLOCK`, including when reached through a symbolic link. Links are followed one segment at a
time, so a link to a Windows network path is refused without connecting to it, and `..` is applied
as the system opening the path applies it: on Linux and macOS to the directory the walk has reached,
after any link before it, and on Windows as text, before any link is followed. Each file is opened
where the walk ended and read through that handle only when it is the regular file the walk found
there: a directory, FIFO, or device gives `BLOCK` with `INPUT_NOT_COMMITTED`, and a file replaced in
between gives `BLOCK` with `INPUT_CHANGED_DURING_CHECK`. If Git cannot verify which inputs are
committed, the decision is `BLOCK` with reason `GIT_UNAVAILABLE`.

Each input is read once. Validation, the comparison with the approved copies, and the evaluations an
`EVALUATE` decision starts all use the bytes that were verified, so what is sent is what was checked.
A file that could not be read during the check is not read later either: validation reports it with
its existing error. Once the inputs are verified, missing evidence or uncertainty about what changed
still gives `EVALUATE`.

[`.github/workflows/autoeval-change-aware-gate.yml.example`](../../.github/workflows/autoeval-change-aware-gate.yml.example)
does both for GitHub Actions, in three jobs:

- `decide` runs `suite gate --decision-only` with no API key and a read-only token, so `ALLOW` and
  `BLOCK` never involve a credential.
- `evaluate` runs only for `EVALUATE`, and only there is `AUTOEVAL_API_KEY` available, as a secret
  of a GitHub environment. Give each environment its own key. Pushes to `main` use `autoeval-main`,
  which only `main` may use, so no pull request run can reach that key whatever it changes in the
  workflow. Pull requests use `autoeval-pull-request`. With required reviewers and "Prevent
  self-review" on it, whoever triggered a run cannot approve it, so another reviewer approves each
  pull request's evaluation, after reading the pull request and its `.github/` changes, before it
  gets the key. Without reviewers,
  anyone who can push a branch to the repository can use that key, as with a repository secret.
  Environment secrets, branch rules, and required reviewers depend on your plan: GitHub Free offers
  environment secrets and branch rules on public repositories only, and Free, Pro, and Team offer
  required reviewers on public repositories only.
- `release-gate` always runs and passes only when the decision was `ALLOW` or the evaluation passed.

The workflow runs only for pushes to `main` and pull requests into `main`. Any other event fails the
`decide` job instead of being gated as if it were `main`: `pull_request_target` would check out
`main` instead of the pull request, and merge queues (`merge_group`) are not supported. Both jobs
that run the CLI export the approved commit outside the checkout, and install the CLI with `npm ci`
from `.github/autoeval/package-lock.json` in that commit, so a pull request cannot change which CLI
or dependency versions run. The comments at the top of the workflow show how to create that file.
Each action is pinned to the commit of a release.

To use the example as a required gate, an administrator needs to set up an active organization or
enterprise ruleset targeting the repository and branch being gated. Under **Require workflows to
pass before merging**, select the workflow file from a protected source branch. The rule requires
that version of the workflow. A required status check named `release-gate`, even with GitHub Actions
as its expected source, can be reported by a workflow from the pull request. See
[GitHub's ruleset workflow requirements](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-workflows-to-pass-before-merging).

If your plan does not offer required workflows, run the gate in a trusted CI service. Have its
GitHub App report the verdict for the candidate commit and require the check from that App. Keep
the App credentials outside pull request workflows. See
[setting the expected source of a status check](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging).

Runs on `main` record evidence. A pull request reads the approved manifest and eval files from the
commit of `main` it is merged into, and accepts evidence only from a successful run for a commit of
`main` that had the same `.github/` as is approved now, when the record names that same commit.
Protect `.github/`, the manifest, the eval files, and every file an eval references with
`CODEOWNERS` and required code owner reviews, and keep `.github/` out of `allowPaths`; the CLI does
not check whether a review happened. A pull request from a fork never receives secrets,
`AUTOEVAL_WORKSPACE_ID` included, so unless the workspace comes only from the manifest its decision
is `EVALUATE`; `release-gate` then fails and says to gate it from a branch of your repository.

On another CI system, copy the approved manifest, with its eval files at the same relative paths,
and the artifact to directories outside the checkout, make the same checks, and pass
`--repository-id` with a stable identity, such as the project ID. On GitHub Actions the identity
defaults to `GITHUB_REPOSITORY_ID`.

Once a policy is set, a local `suite gate` needs the approved manifest and eval files as well:

```bash
mkdir /tmp/approved && git archive origin/main | tar -x -C /tmp/approved
autoeval suite gate --manifest evals/autoeval.suite.yaml --trusted-manifest /tmp/approved/evals/autoeval.suite.yaml
```

### 5. Changing a protected field

A pull request that changes the workspace, a threshold, the set of evals, `preExecution`, or the
evaluation methodology or test data of an eval is blocked by design, so that the run it starts
cannot approve a change to its own gate or to what it is tested on. Land it through the reviewed
route your branch protection defines for such changes. The next run on the protected branch uses
the merged files as the baseline, evaluates the suite, and records new evidence.

The evaluation methodology of an eval is how it is judged: its `methodology` block (judge model and
judge model ID, evaluator instructions, runs per scenario, user system, and change log), which
Autoeval stores as the evaluation's methodology version; `configuration.selectedMetrics` as written,
order and repeats included; and the context type, which decides whether the overall and scenario
thresholds or the metric thresholds apply. An unset value equals its default, such as one run per
scenario, and an eval without `contextType` is a scenario eval. A `--workspace` or
`--judge-model-id` given to both runs replaces the manifest's workspace or the judge model ID before
they are compared.

The test data of an eval is what it is tested on: the scenarios of a scenario eval as written,
order included, with the expected answer each one carries, whether they are in `artifact`, in the
file `artifactFile` names, or in the configuration of an eval without `contextType`; the
`configuration.expected` of a conversation or agent trace eval, which the run sends with it (a
scenario eval sends none); and the reference documents the run sends, written in the eval file or
read from `referenceDocumentFiles`, compared as text with CRLF line endings read as LF. Scenarios
are compared as written, so a reordered field or a change to a later group of a nested scenario list
is a change too.

Everything else is what gets judged, and a change to it gives `EVALUATE`: the application, including
the prompt text, model IDs, and temperature in a scenario eval, and for conversation and agent trace
evals the artifact, the newly captured conversation or trace that is scored. Keep every file an eval
references under `CODEOWNERS`, since a pull request can still change what is scored.

### 6. Output

`ALLOW` and `BLOCK` are complete results on their own:

```json
{
  "preExecutionDecision": "ALLOW",
  "preExecution": {
    "reasonCode": "ALLOWED_CHANGES_WITH_VALID_EVIDENCE",
    "reason": "All 1 changed path(s) are allowed by preExecution.allowPaths, and the statistical PASS from 2026-01-02T03:04:05.000Z still applies.",
    "changedPathCount": 1,
    "priorEvidence": {
      "file": "/tmp/evidence.json",
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "evaluatedAt": "2026-01-02T03:04:05.000Z"
    }
  },
  "decisionSource": "RULE_BASED"
}
```

For `EVALUATE`, `preExecutionDecision` and `preExecution` are added to the existing suite gate
payload, and `evidenceOutput` reports whether `--evidence-out` was written and, if not, why. In human
output the reason is printed before the evaluations start. With `--decision-only`, `EVALUATE` is
reported in the same form as `ALLOW`, with `decisionSource` `RULE_BASED` and no suite fields.

### 7. Limits

- **Changes on the Plumloom side are not visible.** The workspace's quality standard, and the model
  behind a model ID, can change without any change in your repository. Reading them would need an API
  call, which `ALLOW` must not make. `evidenceMaxAgeHours` bounds how long an earlier `PASS` can hide
  such a change, so choose an age you would accept for that.
- **A new CLI version evaluates once**, because the version is part of the fingerprint.
- **Merge queues are not supported.** The sample workflow fails for `merge_group`.
- **Eval inputs must be checked out as committed.** Git may convert their line endings to CRLF; a
  smudge filter such as Git LFS, `ident`, `working-tree-encoding`, or mixed line endings that Git
  converts give `BLOCK`.
- **Path checks assume nothing rewrites the checkout while the gate checks it.** Each input is read
  once, through a handle opened on the file the walk reached, and only those bytes are sent, so a
  file changed later is not sent. Node.js cannot open a file relative to a directory it has already
  checked, though, so a process that keeps swapping directories or links while the gate walks a path
  can still race the walk. Do not run code from the pull request in the job that runs the gate; the
  sample workflow does not.
- **The protection needs this CLI version or later.** The sample workflow checks the version it
  installs; another CI setup has to install a recent enough CLI itself.
- **On Windows, a link whose target applies `..` after another link cannot be resolved.** Windows
  may apply `..` to the target as text, where Linux and macOS apply it after following the link, so
  such a link gives `EVALUATE`, or `BLOCK` for an eval input. In a path itself, Windows always applies
  `..` as text, and so does the CLI.
- **Evidence follows file content.** A checkout that converts line endings does not match evidence
  recorded without the conversion, and evaluates.
- **Pull request runs do not produce evidence**, so within one pull request every push after a
  behavior change evaluates again.
- **A reliability report comment from an earlier run stays as it is.** `ALLOW` and `BLOCK` do not
  contact GitHub.
- **Evidence contains IDs.** On a public repository, anyone signed in to GitHub can download the
  artifact and read the workspace, evaluation, and run IDs in it.
