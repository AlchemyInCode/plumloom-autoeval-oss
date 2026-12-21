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
  unusable, inside the checkout, or differs in suite membership, gate policies, or the pre-execution
  policy. An invalid manifest or eval file is also a `BLOCK`, with its existing error and exit `2`.

The earlier `PASS` is an evidence record (version 1) that `suite gate` writes with `--evidence-out`
only after a statistical `PASS` of a clean checkout. It is bound to the commit and to a fingerprint of
the configuration, including the content of every eval file and file it references. Reusing it never
refreshes it, and `ALLOW` never writes one.

Trust is supplied by CI. The CLI checks the evidence's content, not its origin, and accepts neither
the approved manifest nor the evidence from inside the checkout. The sample workflow takes the
approved manifest from the protected branch, and accepts evidence only for the commit of a run on
that branch that had the same `.github/` as is approved now. A merged pull request can contain commits
whose workflow was never reviewed, so being part of the branch is not enough. Branch protection with code
owner review guards the workflow, the manifest, and the branch.

Backend settings that the CLI cannot see are bounded by `evidenceMaxAgeHours`, as agreed for the
first version, instead of being checked with an API call that `ALLOW` must not make.

Git is run read-only with a fixed argument list, no shell, a timeout, and an output limit, by an
absolute path that is not inside the checkout, and without the API key or the GitHub token in its
environment. Any Git problem leads to `EVALUATE`.

## Consequences

- An allowed change costs no tokens and needs no secret, so its check also passes when the backend is
  unavailable.
- An error in classification could only skip evaluations when every changed path is explicitly
  allowed; every other uncertainty evaluates.
- A change to the gate itself is blocked in its own pull request and has to land through the reviewed
  route the repository defines. Its effect is evaluated on the protected branch.
- Changes to a quality standard or to a model behind the same ID stay invisible for up to
  `evidenceMaxAgeHours`.
- The evidence artifact contains workspace, evaluation, and run IDs. Public repositories expose
  artifacts to anyone signed in to GitHub.
- Upgrading the CLI invalidates existing evidence once, because the fingerprint includes the version.
- An unreadable eval file stops an opted-in suite with exit `2` before anything is evaluated, instead
  of being reported as an `ERROR` after the other evaluations have run.
