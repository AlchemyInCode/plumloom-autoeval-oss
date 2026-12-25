<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.png" />
    <img src="assets/banner-dark.png" alt="Plumloom Autoeval — the release-confidence layer for AI-agent changes" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@plumloom/cli"><img src="https://img.shields.io/npm/v/@plumloom/cli?style=flat-square&labelColor=1b1e22&color=1fa3c4&label=npm" alt="npm" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-b23c8c?style=flat-square&labelColor=1b1e22" alt="License" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-a8a832?style=flat-square&labelColor=1b1e22" alt="Node" />
  <img src="https://img.shields.io/badge/MCP-server-1fa3c4?style=flat-square&labelColor=1b1e22" alt="MCP" />
  <img src="https://img.shields.io/badge/CI-release%20gate-b23c8c?style=flat-square&labelColor=1b1e22" alt="CI gate" />
</p>

<p align="center">
  <code>&gt;_</code>
  <a href="docs/public/docs-home.md"><b>Docs</b></a> ·
  <a href="docs/public/quickstart.md"><b>Quickstart</b></a> ·
  <a href="docs/public/commands.md"><b>Commands</b></a> ·
  <a href="https://plumloom.ai/free-pilot"><b>Free Pilot</b></a> ·
  <a href="https://plumloom.ai"><b>plumloom.ai</b></a>
</p>

## Demo

[![Watch Autoeval: quickstart to release gate](assets/autoeval-demo-thumbnail-v1.png)](https://vimeo.com/1237844316)

Quickstart, validate the setup, and see passing and failing release gates.

---

**Autoeval** is an open-source CLI and MCP server that turns committed evaluation files into versioned, gated checks on AI-agent behavior, scored by the Plumloom backend. It runs from your terminal, your CI, or your coding agent.

> [!NOTE]
> **A single evaluation tells you what happened. Repeated evaluation tells you what would happen again.**
>
> LLM outputs and judge scores vary between runs, so one passing score is one sample. Autoeval reports reliability evidence — confidence intervals and consistency statistics — so a release decision rests on more than a single number.

<p align="center">
  <img src="assets/reliability.png" alt="Autoeval release evidence: average score, 95% confidence interval, release bar, verdict" width="100%" />
</p>

## What you can evaluate

<p align="center">
  <img src="assets/contexts.png" alt="Scenario, Conversation and Agent trace evaluation contexts" width="100%" />
</p>

|                                                                       | Scenario | Conversation | Agent trace |
| --------------------------------------------------------------------- | :------: | :----------: | :---------: |
| **Supported evaluation context**                                      |    ✅    |      ✅      |     ✅      |
| **Multiple trials** — confidence intervals and consistency statistics |    ✅    |      —       |      —      |

> [!IMPORTANT]
> Multiple trials and statistical reliability evidence apply to **scenario evaluations**. Autoeval also supports conversation and agent-trace evaluation contexts.

## Where it runs

|                         |                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **`>_ CLI`**            | Author, validate, and run eval files; read scored results from the terminal.                                     |
| **`⑂ CI release gate`** | A suite manifest lists evals and thresholds. `autoeval suite gate` exits non-zero on anything other than `PASS`. |
| **`◇ Coding agents`**   | A local stdio MCP server exposes the same action layer as the CLI.                                               |
| **`⚿ AI providers`**    | Connect OpenAI or Together.ai so Plumloom can run evaluations.                                                   |

<p align="center">
  <img width="100%" alt="Autoeval architecture" src="https://github.com/user-attachments/assets/4dfac43a-3934-463d-a8d8-4516fd625004" />
</p>

Eval files and the suite manifest are the only inputs you author and commit. Autoeval submits runs to Plumloom, reads back scored results, and the gate turns them into a CI pass/fail.

## Quickstart

**Requirements:** Node.js 22.13+ and a Plumloom CLI key (`pl_sk_…`). pnpm 11 only if building from source.

1. [Connect an AI provider](https://app.plumloom.ai/ai-providers) (OpenAI or Together.ai).
2. [Create a Plumloom API key](https://app.plumloom.ai/api-keys).

```bash
npm install --global @plumloom/cli
autoeval login
autoeval quickstart
```

`quickstart` resolves a workspace and judge model, grades a bundled sample end to end, and prints the result. Autoeval connects to `https://api.plumloom.ai` automatically. → [Quickstart guide](docs/public/quickstart.md)

<details>
<summary><b>Build from source</b></summary>

```bash
pnpm install --frozen-lockfile && pnpm build
```

In the examples below, replace `autoeval` with `node packages/cli/dist/cli.js` when running from this repository.
</details>

## File-driven evaluation

An evaluation file uses the configured-run JSON accepted by `autoeval eval validate`. Artifact and reference-document paths resolve relative to the evaluation file.

```json
{
  "methodology": { "judgeModelId": "<judge-model-id>", "evaluatorInstructions": "..." },
  "configuration": {
    "contextName": "Support conversation",
    "contextType": "conversation",
    "artifactFile": "./data/conversation.json",
    "referenceDocumentFiles": ["./policy/refunds.md"]
  }
}
```

```bash
autoeval eval validate --input support.autoeval.json
autoeval eval create-from --workspace <workspace-id> --input support.autoeval.json --run
```

Model-ID fields take UUIDs; copy enabled IDs from `autoeval models`. → [Write and run your own evaluation file](docs/public/examples/write-and-run-your-own-eval.md)

## Gate a release in CI

A suite manifest names a workspace, lists evaluation files, and declares release thresholds.

```yaml
workspace: <workspace-id>
gate:
  minOverall: 4.0
  minScenario: 3.5
evals:
  - ./evals/refund-policy.autoeval.json
  - file: ./evals/support-conversation.autoeval.json
    gate:
      metrics:
        factuality: 4.0
        relevance: 3.8
```

```bash
autoeval doctor     --manifest autoeval.suite.yaml   # read-only pre-flight
autoeval suite run  --manifest autoeval.suite.yaml   # run, no release judgment
autoeval suite gate --manifest autoeval.suite.yaml   # apply thresholds
```

| Verdict   | `PASS` | `FAIL` / `INCONCLUSIVE` | `ERROR` |
| --------- | :----: | :---------------------: | :-----: |
| Exit code |  `0`   |           `1`           |   `5`   |

A suite can opt in to [change-aware gating](docs/public/release-gating.md#change-aware-gating-skip-evaluations-a-change-cannot-affect): a change that only touches paths you allow, such as documentation, reuses an earlier `PASS` and exits `0` without submitting evaluations.

<details>
<summary><b>CI setup details</b></summary>

Commit the manifest, every referenced eval file, and any artifacts or reference documents those evals load. Start from [`examples/suite/autoeval.suite.yaml`](examples/suite/autoeval.suite.yaml) and its fixtures under [`examples/smoke/fixtures/`](examples/smoke/fixtures/), then use `autoeval workspace list` and `autoeval models` to replace the synthetic IDs.

Copy [`.github/workflows/autoeval-suite-gate.yml.example`](.github/workflows/autoeval-suite-gate.yml.example) into your repository for a ready-to-use workflow, or [`autoeval-change-aware-gate.yml.example`](.github/workflows/autoeval-change-aware-gate.yml.example) for a suite with a `preExecution` policy. See [Gate a release in CI](docs/public/examples/gate-a-release-in-ci.md) and [Release gating for CI](docs/public/release-gating.md).

To require the change-aware workflow for merges, select it from a protected source branch in a [GitHub ruleset](docs/public/release-gating.md#4-trusted-baseline-and-evidence).

For same-repository pull requests, the example workflow also updates one context-aware Autoeval Reliability Report comment per suite and matrix job, showing the gate verdict alongside available Standard, Judgment, and Repeatability evidence. Comment failures never replace the gate verdict or exit code. Fork pull requests are excluded because they do not receive repository secrets.
</details>

<details>
<summary><b>Common commands</b></summary>

```text
autoeval workspace list
autoeval models
autoeval results <evaluation-id> <run-id>
autoeval --json results <evaluation-id> <run-id>
autoeval feedback <evaluation-id> <run-id>
autoeval --json feedback <evaluation-id> <run-id>
```

See the [command guide](docs/public/commands.md), [CLI reference](docs/public/cli-reference.md), [developer guide](docs/public/developer-guide.md), and [`.env.example`](.env.example). Smoke workflows: [`examples/smoke/`](examples/smoke/) · sample configs: [`examples/evals/`](examples/evals/).
</details>

## Import OpenAI evaluations

Add your OpenAI key once in the Plumloom UI under **AI Providers & Models**. The CLI uses only
your existing Plumloom CLI key; it never requests an OpenAI key or calls OpenAI directly.

```bash
autoeval import status
autoeval import connect
autoeval import review --search rubric
autoeval import run --all-new
autoeval import list
autoeval import insights --workspace <workspace-uuid>
autoeval import show <plumloom-eval-uuid> --show-outputs
```

Imports create a Plumloom copy and never write back to OpenAI. See the
[OpenAI import guide](docs/public/openai-import.md) for every command, exit code, safety limit,
and local/staging verification commands. This import surface is CLI-only.

Detail results use `--page` and `--size` (sent as backend `page_size`). Imported-run histories
show the backend's run dates and result totals. Removal reports success only after the backend
confirms `deleted: true`.

Human detail output uses numbered runs and shows `unknown` for missing model names. Add
`--json` for the full redacted record, including `raw_json`.
Result rows come from the backend's nested `results.items` page. Omit `--run` for the newest
run, or use the Plumloom run UUID from the run history, not an `eval_...` source evaluation ID.

Insights use spaced sections and readiness markers. The human flaky-graders panel shows only
backend-flagged entries; JSON retains the full insights envelope and grader evaluation IDs.

Interactive `import review`, `import run`, `import show`, and `import evals` display loading
progress on stderr;
`--json` stays machine-readable. Import runs show batch progress for IDs, text files, and
all-new selections.
Expanded detail output uses terminal-width input/expected/output columns with wrapped content.
Ctrl+C cancels review without displaying a late response.

## Use it from your coding agent

**MCP server** — a local stdio server exposing the same action layer as the CLI. Credentials resolve from `AUTOEVAL_API_KEY`, then the OS credential store; it never prompts. → [MCP guide](docs/public/mcp.md) · [Codex & Claude Code](docs/public/integration-codex-and-claude-code.md)

**Claude Code plugin**

```bash
claude plugin marketplace add AlchemyInCode/plumloom-autoeval-oss
claude plugin install plumloom-autoeval@plumloom
```

**Gemini CLI extension** (skill-only for now: install and trigger supported, end-to-end execution not yet)

```bash
gemini extensions install https://github.com/AlchemyInCode/plumloom-autoeval-oss
```

→ [Agent skill guide](docs/public/integration-agent-skill.md) · [Security and permissions](docs/public/agent-skill-security.md)

<!-- Kiro's power registry asks for a privacy policy link and a support contact in the README. -->

## Free Autoeval Pilot

> [!TIP]
> **Limited to ten teams.** Complimentary hands-on onboarding, evaluation support, and model access. Applications are considered in the order received.
> **[Sign up for the Free Pilot →](https://plumloom.ai/free-pilot)**

## Documentation

| Get started                                       | Integrate                                                               | Operate                                         |
| ------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------- |
| [Docs home](docs/public/docs-home.md)             | [MCP server](docs/public/mcp.md)                                        | [Release gating](docs/public/release-gating.md) |
| [Quickstart](docs/public/quickstart.md)           | [Codex & Claude Code](docs/public/integration-codex-and-claude-code.md) | [Troubleshooting](TROUBLESHOOTING.md)           |
| [Command guide](docs/public/commands.md)          | [Agent skill](docs/public/integration-agent-skill.md)                   | [Security policy](SECURITY.md)                  |
| [Developer guide](docs/public/developer-guide.md) | [Agent skill security](docs/public/agent-skill-security.md)             | [Contributing](CONTRIBUTING.md)                 |
| [CLI reference](docs/public/cli-reference.md)     | [DeepSeek Harness](docs/public/integration-deepseek-harness.md)         |                                                 |

## Support

- Privacy policy: [Plumloom Privacy Policy](https://plumloom.ai/privacy-policy)
- Support: [support@plumloom.ai](mailto:support@plumloom.ai)

---

<p align="center">
  <img src="assets/pmark.png" alt="Plumloom" width="32" />&nbsp;&nbsp;<sub><code>&gt;_ PLUMLOOM</code> &middot; Reliability for probabilistic software &middot; Apache-2.0</sub>
</p>
