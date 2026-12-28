<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.png" />
    <img src="assets/banner-dark.png" alt="Plumloom Autoeval" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@plumloom/cli"><img src="https://img.shields.io/npm/v/@plumloom/cli?style=flat-square&labelColor=1b1e22&color=1fa3c4&label=npm" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-b23c8c?style=flat-square&labelColor=1b1e22" alt="Apache-2.0 license" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-a8a832?style=flat-square&labelColor=1b1e22" alt="Node.js 22.13 or later" />
</p>

[Quickstart](#quickstart) · [Coding agents](#coding-agent-integrations) · [Documentation](#documentation) · [Plumloom](https://plumloom.ai)

# Autoeval

Autoeval is an open-source CLI and MCP server for evaluating LLM and agent behavior. Powered by Plumloom's hosted EvalEngine, it helps you make evidence-based release decisions in CI.

A score from a single trial can shift on the next run because both model responses and judge scores can vary. Multiple scenario trials help you measure that variation before making a release decision.

- **Scenario** evaluates model responses to prompts against a rubric. Scenario evaluations support multiple execution trials.
- **Conversation** grades a recorded conversation and its outcome.
- **Agent trace** grades an agent's recorded execution path and task outcome.

## Research evidence

Model-choice instability occurs when the selected model changes across comparisons of the same case under equivalent conditions. The benchmark covered 45 controlled single-turn chat cases with a fixed model pair, judge, and evaluation setup.

| Evaluation method      | Unstable model choices | Instability rate |
| ---------------------- | ---------------------: | ---------------: |
| Single trial           |               11 of 45 |           24.44% |
| Multiple trials (10)   |                3 of 45 |            6.67% |
| **Relative reduction** |                        |       **72.73%** |

[![Model choice changed in 11 of 45 cases with one trial and 3 of 45 cases with 10 trials](assets/evaluation-reliability-benchmark.png)](https://plumloom.ai/research/evaluation-reliability-benchmark)

[Read the benchmark and methodology](https://plumloom.ai/research/evaluation-reliability-benchmark).

## How Autoeval measures reliability

- **Judge isolation** requires the judge model to differ from the primary and comparison models in a scenario evaluation.
- **Judge calibration (Quality Standard)** uses labeled Accept and Reject anchors and evaluation criteria to align the judge with your quality expectations when a Quality Standard is configured.
- **Multi-judge scoring** combines multiple assessments of the same output by the same judge model to reduce grading variability.
- **Statistical reliability** measures trial-to-trial variation across multiple scenario trials, supports consistency-based auto-stop, and reports 95% confidence intervals when enough observations are available.

Judging trials score an existing output. Scenario execution trials generate new outputs within an evaluation run.

## Quickstart

Use Node.js 22.13 or later. In Plumloom, [connect a provider](https://app.plumloom.ai/ai-providers) (OpenAI, Anthropic, or Together.ai) and [create a CLI key](https://app.plumloom.ai/api-keys).

```bash
npm install --global @plumloom/cli
autoeval login
autoeval quickstart
```

`quickstart` runs a bundled evaluation and prints the results. See the [quickstart guide](docs/public/quickstart.md) for setup and source builds.

### Watch the video demo

[![Watch the Autoeval demo, from setup to CI release gating](assets/autoeval-demo-thumbnail-v1.png)](https://vimeo.com/1237844316)

## Coding agent integrations

Run `autoeval` from an agent's terminal, connect [`autoeval-mcp`](docs/public/mcp.md) to call evaluation tools directly, or install the [Autoeval skill](docs/public/integration-agent-skill.md) for guided CLI workflows.

![Reliability evidence inside your agent workflow, from agent changes through Autoeval scoring to CI decisions.](assets/reliability-evidence-agent-workflow.png)

- **End-to-end workflows** in [Codex and Claude Code](docs/public/integration-codex-and-claude-code.md), [Cursor](docs/public/integration-agent-skill.md#cursor), and [Kiro](docs/public/integration-agent-skill.md#kiro). The Codex directory listing installs the skill only. Use the setup guide to connect MCP.
- **MCP and trace import** for [DeepSeek Harness](docs/public/integration-deepseek-harness.md).
- **Skill activation only** in [Gemini CLI](docs/public/integration-agent-skill.md#gemini-cli).
- **CLI workflow for Lovable.** Install Autoeval using npm and ask Lovable to follow the [CLI documentation](docs/public/cli-reference.md).

Install the Claude Code plugin from this repository.

```bash
claude plugin marketplace add AlchemyInCode/plumloom-autoeval-oss
claude plugin install plumloom-autoeval@plumloom
```

## Your coding agent and your team work in the same workspace

Coding agents use Autoeval to iterate on prompts, run evaluations, and inspect results. Plumloom records the methodology, configurations, and results in one workspace. Engineering teams, product teams, and domain experts can review the same evidence, refine evaluation criteria, and make release decisions together.

Configured evaluation submissions save new methodology and configuration versions. Ordinary reruns use the existing versions.

Teams can share eligible native evaluations and workspaces with internal and external reviewers. View-only access does not require a paid seat. Editing requires the appropriate permissions and an available seat.

![Coding agents and teammates contribute to versioned evaluations in a shared Plumloom workspace, with read-only access for viewers.](assets/plumloom-shared-workspace.png)

## How Autoeval works

The CLI and local MCP server submit evaluations to Plumloom's hosted EvalEngine, which runs and scores them. The CLI applies the release policy to the results and returns an exit code for CI.

<p align="center">
  <a href="assets/how-autoeval-works.png"><img src="assets/how-autoeval-works.png" alt="Eval files and a suite manifest feed Autoeval, which submits runs to hosted EvalEngine and uses the scored results for a CI release gate." width="100%" /></a>
</p>

### File-driven evaluation

Save this example as `freezing-point.autoeval.json`. It configures five trials for one scenario. Replace the sample judge name and both model UUIDs with two distinct enabled models from `autoeval models`.

<details>
<summary>Five-trial scenario JSON</summary>

```json
{
  "methodology": {
    "judgeModel": "Example judge",
    "judgeModelId": "11111111-1111-4111-8111-111111111111",
    "runsPerScenario": 5,
    "evaluatorInstructions": "Score the factual accuracy of the answer."
  },
  "configuration": {
    "contextName": "Freezing point",
    "primaryModelId": "22222222-2222-4222-8222-222222222222",
    "promptText": "Answer the question in one sentence.",
    "scenarios": [
      {
        "id": "freezing-point",
        "name": "Freezing point of water",
        "prompt": "At standard atmospheric pressure, at what temperature does pure water freeze?",
        "expected": "Pure water freezes at 0 degrees Celsius."
      }
    ],
    "selectedMetrics": ["factuality"]
  }
}
```

</details>

Set `WORKSPACE_ID` to an ID from `autoeval workspace list`, then validate and run the file.

```bash
autoeval eval validate --input freezing-point.autoeval.json
autoeval eval create-from --workspace "$WORKSPACE_ID" --input freezing-point.autoeval.json --run
```

Set `EVALUATION_ID` and `RUN_ID` to the values printed by `create-from`, then retrieve the scores.

```bash
autoeval results "$EVALUATION_ID" "$RUN_ID"
```

[Write your own evaluation](docs/public/examples/write-and-run-your-own-eval.md).

## CI release gating

Commit the evaluation file and an `autoeval.suite.yaml` manifest alongside it. Replace the sample workspace ID with yours.

```yaml
workspace: ffffffff-ffff-4fff-8fff-ffffffffffff
gate:
  minOverall: 4.0
evals:
  - ./freezing-point.autoeval.json
```

```bash
autoeval doctor --manifest autoeval.suite.yaml
autoeval suite gate --manifest autoeval.suite.yaml
```

For scenarios with multiple trials, the suite gate compares the 95% confidence interval with each configured threshold. A check passes when the lower bound meets the threshold, fails when the upper bound is below it, and is `INCONCLUSIVE` when the interval crosses the threshold. An unmet consistency target can also make an otherwise passing evaluation `INCONCLUSIVE`. Conversation and agent-trace gates use per-metric thresholds.

| Suite verdict after evaluation | Exit code |
| ------------------------------ | :-------: |
| `PASS`                         |    `0`    |
| `FAIL`                         |    `1`    |
| `INCONCLUSIVE`                 |    `1`    |
| `ERROR`                        |    `5`    |

### Autoeval Reliability Report

The [example GitHub Actions workflow](.github/workflows/autoeval-suite-gate.yml.example) can post an Autoeval Reliability Report on same-repository pull requests. See the [CI setup guide](docs/public/examples/gate-a-release-in-ci.md).

![Example Autoeval Reliability Report showing two passing evaluations, one failing agent trace, and confidence intervals for the scenario.](assets/autoeval-reliability-report-example.png)

_Example report generated from test fixtures._

### Change-Aware CI Gating

A statistical `PASS` comes from evaluated results. In v0.1.8, an optional `preExecution` policy makes a rule-based decision before the suite runs.

- `ALLOW` exits `0` without running the suite when every changed path is allowed and trusted, unexpired evidence from an earlier `PASS` matches the suite configuration.
- `BLOCK` stops the gate before evaluations run if protected settings changed or the approved manifest or evaluation inputs cannot be verified.
- `EVALUATE` runs the suite and returns a suite verdict, including when prior evidence is missing, expired, or mismatched.

[Configure change-aware gating](docs/public/release-gating.md#change-aware-gating-skip-evaluations-a-change-cannot-affect) or start with the [example workflow](.github/workflows/autoeval-change-aware-gate.yml.example).

## Documentation

- [Docs home](docs/public/docs-home.md), [command guide](docs/public/commands.md), and [CLI reference](docs/public/cli-reference.md)
- [Example evaluations](examples/evals/), [release gating reference](docs/public/release-gating.md), and [troubleshooting](docs/public/troubleshooting.md)
- [Contributing](.github/CONTRIBUTING.md), [security policy](.github/SECURITY.md), and [Apache-2.0 license](LICENSE)

## Support

- [Plumloom privacy policy](https://plumloom.ai/privacy-policy)
- [support@plumloom.ai](mailto:support@plumloom.ai)
