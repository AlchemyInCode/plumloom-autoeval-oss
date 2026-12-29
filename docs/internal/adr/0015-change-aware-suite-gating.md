# ADR 0015: Decide before evaluating whether a suite needs fresh evaluations

## Status

Accepted

## Context

`autoeval suite gate` evaluates every eval in the manifest on every run. In CI that means a
documentation-only commit consumes as many tokens as a prompt change, although its result cannot
differ. Teams respond by running the gate less often or on fewer branches, which weakens it.

The CLI can see which files changed. It cannot see anything on the Plumloom side without an API call:
not the workspace's quality standard, and not which model a model ID resolves to.

## Decision

A manifest may carry a suite-level `preExecution` policy. When the candidate or the approved manifest
has one, `suite gate` runs a pre-execution step before it resolves a credential, and decides:

- `ALLOW` when every path changed since an earlier statistical `PASS` matches `allowPaths`, and that
  `PASS` still describes the current configuration. Nothing is submitted.
- `EVALUATE` when a change may affect behavior or anything is uncertain. The existing statistical
  gate runs unchanged and its result keeps its existing keys.
- `BLOCK` (`gate_failed`, `PRE_EXECUTION_BLOCK`, exit `1`) when the approved manifest is missing,
  unusable, inside the checkout, or differs in workspace, suite membership, gate policies, or the
  pre-execution policy; when an eval's evaluation methodology or test data differs from the
  approved copy of the eval file that sits beside the approved manifest, or that copy or a file it
  references is missing; when the checkout's root cannot be found, so that the approved manifest
  cannot be shown to be outside it; or when an eval file or a file it references cannot be verified
  as a regular file committed in `HEAD` inside the checkout, holding the committed bytes, and as the
  file its path led to when it is opened. Git verifies each file before the CLI reads it. Each file
  is read once, and validation, the comparison, and the evaluations use those bytes.
  An invalid manifest or eval file is also a `BLOCK`, with its existing error and exit `2`.

The evaluation methodology is how an eval is judged: its `methodology` block, which Autoeval stores
as the methodology version, its selected metrics as written, and its context type, which decides
which thresholds apply. The test data is what an eval is tested on: its scenarios with the expected
answer each carries, the `configuration.expected` that a conversation or agent trace eval sends, and
its reference documents. The approved baseline fixes both. Everything else in an eval file is what
gets judged, so changing it evaluates rather than blocks: a pull request may change the
application, and capture a new conversation or agent trace from it, but not what it is tested on
or how the result is scored.

`--decision-only` reports the decision and stops before any credential, network access, or
evaluation, so CI can decide in a job that holds no secret.

The earlier `PASS` is an evidence record (version 1) that `suite gate` writes with `--evidence-out`
only after a statistical `PASS` of a clean checkout. It is bound to the commit and to a fingerprint of
the configuration, including the content of every eval file and file it references, and it is written
only when every file the evaluations read had exactly that content. Comparing the checkout before and
after the run alone would miss a file changed and restored in between. Reusing a record never
refreshes it, and `ALLOW` never writes one.

Trust is supplied by CI. The CLI checks the evidence's content, not its origin, and accepts neither
the approved manifest nor the evidence from inside the checkout. The sample workflow takes the
approved manifest from the protected branch, and accepts evidence only for the commit of a run on
that branch that had the same `.github/` as is approved now. A merged pull request can contain commits
whose workflow was never reviewed, so being part of the branch is not enough. Branch protection with code
owner review guards the workflow, the manifest, and the branch.

A pull request run executes the workflow file of the pull request, so a secret in that run is
available to whoever wrote it. The sample workflow therefore decides in a job with no API key and a
read-only token, and reads the key only in a separate job that runs for `EVALUATE`, from a GitHub
environment: one, with its own key, that only the protected branch may use for its runs, and one for
pull requests whose required reviewers, where the plan offers them, approve each evaluation first.
Its last job always runs and reports the verdict. It runs only for pushes to the protected branch
and pull requests into it, and fails for any other event, so that an event such as
`pull_request_target`, which checks out the protected branch, is never gated as that branch. Both
jobs that run the CLI install it with `npm ci` from a lockfile in the approved commit, and every
action is pinned to a commit. To require the gate for merges, a GitHub ruleset
requires the workflow from a protected source branch. A job name alone does not identify that
workflow. Repositories without required workflows can require a check from a trusted GitHub App.
An eval may read only files committed in the checked-out commit, because other files on the runner
could hold secrets.

Backend settings that the CLI cannot see are bounded by `evidenceMaxAgeHours`, as agreed for the
first version, instead of being checked with an API call that `ALLOW` must not make.

Git is run read-only with a fixed argument list, no shell, a timeout, and an output limit, by an
absolute path that is not inside the checkout, and without the API key or the GitHub token in its
environment. Its output is decoded exactly, a leading byte order mark included, so a path is never
read as a different one. Git failures that prevent verifying input provenance give `BLOCK`. Once
the inputs are verified, Git failures during evidence or change checks give `EVALUATE`.

## Consequences

- An allowed change costs no tokens and needs no secret, so its check also passes when the backend is
  unavailable.
- An error in classification could only skip evaluations when every changed path is explicitly
  allowed; every other uncertainty evaluates.
- A change to the gate itself, the evaluation methodology included, is blocked in its own pull
  request and has to land through the reviewed route the repository defines. Its effect is evaluated
  on the protected branch.
- CI has to supply the approved eval files, and the files they reference, with the approved
  manifest. A setup that copies only the manifest gets `TRUSTED_EVAL_UNAVAILABLE` until it is
  updated.
- Changes to a quality standard or to a model behind the same ID stay invisible for up to
  `evidenceMaxAgeHours`.
- The evidence artifact contains workspace, evaluation, and run IDs. Public repositories expose
  artifacts to anyone signed in to GitHub.
- Upgrading the CLI invalidates existing evidence once, because the fingerprint includes the version.
- An unreadable eval file stops an opted-in suite with exit `2` before anything is evaluated, instead
  of being reported as an `ERROR` after the other evaluations have run.
- An opted-in suite can no longer reference a file outside its repository, or one that is not
  committed.
- Where the plan offers no required reviewers for the repository, anyone who can push a branch can
  use the pull request key, as with any repository secret; the decision itself never needs it.
- A pull request from a fork that needs evaluations fails the required check, and has to be gated
  from a branch of the repository.
