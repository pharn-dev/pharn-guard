# Turning a policy on (pharn-ci 0.4.x to 0.13.x, pharn-gate 0.14.x, pharn-guard 0.15.x to 0.18.x)

Source: pharn-ci v0.4.0 at commit `a9314e9fda1ae220e42fa0d7e6ff5c0a04e1d756`,
v0.12.0 at `a370515e32f8040771ccf4b6f737d3d25f62749f`, v0.13.0 at
`ac9a52e8f238c7756fe7dcde6b32034bf6452504`, pharn-gate v0.14.0 at
`8a54419776665de3ce43e6266586c069a7e80fe6`, pharn-guard v0.15.0 at `8a3b43796c62706f94316c0f0fbb3c28763d2c45`,
v0.16.0 at `94ef53047465529255121bdc5ed6c1c597a6c2e4`, v0.17.0 at `0807e747652ccb2c15b3ab42ee41fbc2114e0091` and
v0.18.0 at `6a6d6d3b686580321a73ba6cee9551fb56d09805`: README and `docs/policy.md` ("Org policy",
"Policy mode", "Upload to pharn.dev" (that app is now closed), "Action reference"), CHANGELOG and
`docs/LIMITS.md`. pharn-ci 0.1.x to 0.3.x have no `policy` input and read no
policy. The `policy` input and its values are unchanged from 0.4.0 to 0.18.0.

A policy reaches a run in one way: the repository carries it in a file
(`policy: file:<path>`). The pharn.dev app that served policies is closed
(2026-12-28), and releases after 0.18.0 have no code that asks it.

## The `policy` input

| Value | What happens |
| ----- | ------------ |
| `file:<path>` | Read a policy document from the workspace (the CLI's `--policy-file`). The pull request can change that file, so it can only raise the gate (from 0.12.0 an edited file is united with its base copy, the stricter value winning). Nothing is fetched. |
| `never` | Use no policy, and fetch nothing. The default after 0.18.0. |
| `auto` | Do not write it. Up to 0.18.0 it is the default and asks the closed app, only when the job grants `id-token: write`. Later it means `never`, with a notice. |
| `required` | Do not write it. Up to 0.18.0 it fails the check with `POLICY_UNAVAILABLE`, since the app cannot answer. Later it fails the step. |

Any other value fails the step. The input is the workflow's: it is not read from
`.pharn/ci.yml`. The CLI never fetches a policy; `--policy-file <path>` applies
a file, `--no-policy` applies none, and giving both exits `2`.

Never add `id-token: write` for Pharn Guard. With it, releases up to 0.18.0 send
the job's OIDC token, and by default the redacted report, to pharn.dev. When a
workflow has it, offer to remove it (unless another step of the job needs it),
or to set `policy: never` or `file:<path>` together with `upload: never`.

## A `file:<path>` policy

The path is relative, stays inside the
repository, goes through no symbolic link and names a regular file of at most
1 MiB; anything else fails the step with a fixed message that never names the
path. Because the pull request carries the file, it can only tighten:

- it may raise `coverage.threshold`, set `setup.require: true`, raise the
  test-integrity mode, add `setup.expect` tools and raise severities; from
  0.6.0 lower an agent PR size cap (P14); from 0.7.0 add injection phrases;
  from 0.17.0 turn P15 on; from 0.18.0 turn P16 on and raise
  `spec.signals.SC02` and `spec.signals.SC03`;
- a `file:` policy may not set exclusions (`coverage.exclude`), a `coverage.root`,
  an accept label (`test_integrity.accept_label`), `policy.required`,
  `injection.exempt` (0.7.0), `dependencies.registries` (0.8.0),
  `dependencies.allowed_hosts` (0.10.0) or `agents.unattended_fixes` (0.18.0), and a value
  lower than the workflow inputs give is ignored; both are named in
  `POLICY_OVERRIDE_IGNORED`;
- P11 always blocks under a `file:` policy, and the policy file is also read at
  the merge base, so editing the file in the pull request removes nothing. P13
  cannot be lowered by a `file:` policy, and when the pull request edits the
  file each P14 cap is the smaller of its merge-base and head values.
- From 0.12.0 a pull request that edits the file cannot loosen any setting the
  file may carry: the Action and the CLI read the file at the base commit and
  unite the two copies key by key, so the stricter value applies (lists are
  unions, `agents.task_contract_exempt` keeps only the entries both copies
  name, a threshold or a lookup minimum takes the higher value, a size cap
  the smaller, a switch is on when either copy turns it on, a severity or mode
  takes the stricter level). Each value the pull request's copy has looser (a
  lower value, a deleted key, a list that lost an entry) is named in
  `POLICY_OVERRIDE_IGNORED` and not applied. When the base copy is absent (the
  pull request adds the file), cannot be read or is not a valid policy, or
  there is no local diff to name the base (PR-number mode, a compare-API
  diff), only the pull request's copy applies. In 0.4.x to 0.11.x only the
  agent lists, the P14 caps and the injection phrases were united, so an edit
  could lower the threshold, the mode or a severity for that pull request.

A pull request that edits the policy file it is graded by raises `POLICY_P09`
at `block`, whatever the edit does, so change the policy in a pull request of
its own (pharn-ci 0.12.0's `docs/policy.md`, "Changing a `file:` policy").
Offer CODEOWNERS for the policy file and for `.github/workflows/`, since the
`policy` input is the workflow's.

## Policy mode

With a policy in force, Pharn Guard reads, as committed at `HEAD` and never
following a symbolic link:

- `.claude/settings.json` and `.claude/settings.local.json`, at the root and in
  nested directories, for P02 to P06;
- `.mcp.json`, `.cursor/mcp.json` and `.vscode/mcp.json`, when the policy lists
  MCP servers (P04 and P05), and the agent instruction files for P07 (only their
  inline code spans and shell blocks);
- from 0.6.0, for an agent pull request, the agent settings, MCP, workflow and
  CODEOWNERS files the diff touches, at the merge base and at `HEAD`, for P13
  (the CLI runs P13 only with `--agent-pr`, from 0.18.0).

For P16, SC02 and SC03 (0.18.0) the Action reads the pull request's
description (and, for an approval, its labeling events), which needs
`pull-requests: read`; the CLI reads only the file `--task-contract` names. A
policy with one of those keys at any level but `off` turns that read on whatever
the workflow's `spec` input says. The workflow's `types` need `edited`,
`labeled` and `unlabeled`, so a changed description or an approval starts a
run.

Nothing it reads leaves the job: a finding carries only the rule id, the path,
the line, fixed words and the policy's own text, never a value from a file. An
unparseable file is `POLICY_SETTINGS_INVALID`. Without a policy, `policy: never`,
or an unavailable policy, none of these files is read.

## Precedence

The workflow inputs beat `.pharn/ci.yml`; a `file:` policy can only raise them. Since 0.6.0 `.pharn/ci.yml` may itself only
tighten the threshold, `setup.require` and the test-integrity mode (see
[keys.md](keys.md)). A setting of a lower layer that the policy beat is named in
one `POLICY_OVERRIDE_IGNORED` warning (a threshold with both numbers; never a
pattern, root or label).
