# Org policy

A policy sets one gate for every repository of an organization, so a pull request cannot loosen it. It is a JSON
document ([`schema/policy.v1.json`](../schema/policy.v1.json)) that the pharn.dev app serves, or that a pull request
carries in a file. This release applies the coverage, setup (including the lists that P02 to P06 check, and
`setup.consistency` for P07) and test-integrity keys, and `agents.labels`, `agents.extra_logins`,
`agents.protected_paths`, `agents.protected_paths_mode`, `agents.max_files`, `agents.max_changed_lines`,
`agents.task_contract`, `agents.task_contract_exempt` and `agents.unattended_fixes`, and
`flaky.quarantine` (whether the app's quarantine list applies to the [JUnit results](checks/flaky-tests.md)),
and the `dependencies` keys ([Dependency safety](checks/dependencies.md)), and `spec.signals` ([Task contract](checks/spec.md)). The one other `agents` key,
`agents.require_human_approval`, and rule P12 that it is meant for are validated and not applied: they change nothing.

**What is sent.** With `policy: auto` (the default) or `required`, and only when the job grants `id-token: write`, the
Action makes one `GET` of `/api/v1/policy?repo=<owner>/<name>` on the pharn.dev app. Only the OIDC token and the repository name
leave the job: no file content, diff, coverage file or log. The token is for the audience `pharn.dev` and is masked in
the log. Without `id-token: write` (a fork pull request never gets it) nothing is sent, one info line says why, and the
check runs with the workflow inputs and `.pharn/ci.yml`. When the job grants `id-token: write` but the token request
fails, times out (30 s) or returns no token, nothing is sent either, and the report says so: one `POLICY_UNAVAILABLE`
warning with the reason `no-oidc-token` (an error with `policy: required`), and one info line that names the error's
class and nothing else of it. The `policy` and `app-url` inputs are in the
[Action reference](action.md). `app-url` takes an `https` origin only: no credentials, path, query or fragment.
The CLI never fetches a policy.

**Turn it on.** The [quick start](../README.md#quick-start) workflow grants no `id-token: write`, so a first run
makes no call to pharn.dev. To fetch a served policy, grant the job that permission, as the `permissions:` block below
does, and install the Pharn GitHub App for the repository:

```yaml
# .github/workflows/pharn-guard.yml
name: pharn-guard
on:
  pull_request:
  push:
    branches: [main] # your default branch: its runs record what landed

permissions:
  contents: read
  pull-requests: write
  id-token: write # lets pharn-guard fetch the org policy and, with the default upload: auto, upload the redacted run

jobs:
  pharn-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
      - run: npm ci
      - run: npx vitest run --coverage --coverage.reporter=lcov
      - uses: pharn-dev/pharn-guard@v0.17.0 # or, better, the tag's full commit SHA
        timeout-minutes: 5
        with:
          coverage-file: coverage/lcov.info
          threshold: 80
          test-integrity: block
```

**Precedence.** The app's policy beats the workflow inputs, which beat `.pharn/ci.yml`. `coverage.threshold` (the
larger value applies), `setup.require` (`true` wins) and the test-integrity mode are merged to the stricter value, so
for these three the config may raise an input but never lower it. An input still replaces the config's `file`, `root`
and `format`, and `coverage.exclude` is the config's patterns plus the input's. With no input the config's values apply
as written, a lower threshold or a wider `exclude` included. `.pharn/ci.yml` comes from the pull request, so pin a
threshold you rely on with the `threshold` input or a policy (docs/THREAT-MODEL.md §3, item 37). A served policy:

- raises `coverage.threshold` (the larger value applies) and `setup.require` (`true` wins), and raises the
  test-integrity mode above the input and the config (`block > warn > off`);
- replaces `coverage.exclude` and `coverage.root` (`null` is the repo root) and sets per-signal severities
  (`test_integrity.signals`) and the `test_integrity.accept_label` (not `pharn/contract-approved`, which approves a
  [task contract](checks/spec.md#a-reviewers-approval): with that name the step warns and the input's label applies);
- adds its `setup.expect` tools to the others.

A setting of the workflow inputs or `.pharn/ci.yml` that the policy beat is named in one `POLICY_OVERRIDE_IGNORED`
warning (a threshold with both numbers; never a pattern, root, label or registry host).

**No policy, or no way to read it.** A repository with no policy (`204` or `404`) is silent under `auto` and its report is the
same as with `policy: never`; after a `404` (the Pharn GitHub App is not installed) the PR comment and the job summary
end with the install hint. Any other failure (a network error, a timeout, a `429`, a `5xx`, a response over 1 MiB, one that does
not validate, a failed token request) is one `POLICY_UNAVAILABLE` warning, last in the report, and the check runs with the workflow inputs and
`.pharn/ci.yml`. With `policy: required` every one of these, and a missing token, is a `POLICY_UNAVAILABLE` error and
the check fails. A request is retried once after a network error or a `5xx`; it never follows a redirect, and nothing the
app answers is quoted in the report.

**A policy newer than the pinned Action.** The app serves one policy to every version of the Action, and a repository
pinned to an older commit may meet keys that version does not know: a newer signal id in `test_integrity.signals`, a
newer rule in `policy.rules`, a new key anywhere in the policy or in the response around it, or a new tool in
`setup.expect`. That version skips them and applies the rest of the policy (the threshold, the mode, the protected
paths and every other key it knows), and one `POLICY_KEYS_UNKNOWN` warning names what it skipped: up to 20 dotted
paths such as `policy.test_integrity.signals.TI18` or `policy.setup.expect[new-tool]`, sorted, each cut to 64
characters, and a count of the rest. A skipped key is not enforced until the pin is updated. A key it knows with a value
it cannot use (a threshold that is a string, a mode it has no name for) still makes the response invalid: that is a
`POLICY_UNAVAILABLE` warning, or an error under `policy: required`. The envelope's `version`, `policy`, `quarantine`,
`settings.uploadJunit` and `settings.messageMaxBytes` are required; `etag`, `updatedAt` and `settings.redactMessages`
are not read, so they are optional and whatever they hold is skipped (versions up to 0.11 still require them, so the
app keeps sending them). A `file:` policy is not lenient: an unknown key there fails the step, as before.

**`policy: file:<path>`.** A policy document read from the workspace (in the CLI, `--policy-file <path>`). The pull
request carries the file, so it can only tighten: a higher threshold, `setup.require: true`, a stricter mode, more
`setup.expect` tools and higher signal severities. Exclusions, a root, an accept label, `policy.required`, `agents.unattended_fixes`, `dependencies.registries`, a non-empty
`dependencies.allowed_hosts` and `injection.exempt` are not allowed from a file, and a value lower than the workflow inputs give is ignored; both are named in
`POLICY_OVERRIDE_IGNORED`. Nothing is fetched. The path is relative, stays inside the repository, goes through no
symbolic link and names a regular file of at most 1 MiB; anything else fails the step (the CLI exits `2`) with a fixed
message that never names the path. What the policy does not cover is in [`docs/LIMITS.md`](LIMITS.md).

**Changing a `file:` policy.** Every pull request that edits the policy file, or renames it away, gets a P09 violation
at `block` (a `POLICY_P09` error), whatever the edit does, a tightening included. The file can only raise P09's
severity, never lower or switch it off, and the accept label does not lift it, so that pull request always fails the
check. Change the policy in a pull request of its own, have it reviewed, and have an admin merge it past the failing
check as your branch protection allows. The pull requests after it are checked against the merged file. A policy
served by the app is changed in the app, where no pull request can edit it.

The Action and the CLI also read the file at the base commit the diff is taken against (the base branch's copy), and
unite that copy with the pull request's, key by key, before anything is applied, so a pull request that edits the file cannot loosen any setting the file may carry. The
stricter of the two copies applies:

- Lists are unions (the pull request's entries, then the base's the pull request lacks): `setup.expect`,
  `setup.forbidden_permissions`, `setup.required_permissions_deny`, `setup.forbidden_mcp_servers`,
  `setup.required_hooks` (an entry is its event and matcher), `setup.forbidden_files`, `agents.labels`,
  `agents.extra_logins`, `agents.protected_paths` and `injection.phrases`. At most 100 policy phrases are scanned; the
  base copy's are kept first, so phrases the pull request adds cannot push them out.
- `setup.allowed_mcp_servers` is the servers both copies name; when they share none it is the base's list, and when
  only one copy sets it, that copy's.
- `agents.task_contract_exempt` is the entries both copies name, compared as written, because an exemption loosens
  [P16](#p16-an-agent-pr-must-carry-a-task-contract): one counts once it is on the base branch, and removing one counts at once.
- Numbers: `coverage.threshold`, `dependencies.min_age_days` and `dependencies.min_weekly_downloads` take the higher
  value; `agents.max_files` and `agents.max_changed_lines` the smaller.
- Switches: `setup.require`, `dependencies.lookup` and `agents.require_human_approval` are on when either copy says
  `true`; `flaky.quarantine` is off when either says `false`.
- Severities take the stricter value: `setup.consistency`, `test_integrity.mode`, `test_integrity.signals.<id>`,
  `policy.rules.<id>`, `agents.protected_paths_mode`, `agents.task_contract`, `injection.signals.<id>` and `spec.signals.<id>`.
- Head copy only, because a file may not set them: `coverage.exclude`, `coverage.root`, `test_integrity.accept_label`,
  `policy.required`, `dependencies.registries`, `dependencies.allowed_hosts` and `injection.exempt`. The base's value
  of these is neither applied nor named.

A setting the pull request's copy has looser than the base copy's (a lower value, a deleted key or object, a list that
lost an entry, a wider allowlist, an added exemption) is named in `POLICY_OVERRIDE_IGNORED` and not applied; a lower threshold is named
with both numbers. Looser is judged on what applies, the default included: a base value equal to the setting's default
that the pull request deletes is not named. Two exceptions: a base `agents.protected_paths_mode: block` the pull
request deletes or lowers is named, though `block` is the default; and a `test_integrity.mode` the pull request sets
below the base's mode is named, even when the inputs give `off`. Where the base copy is `absent` (a pull request that adds the file), cannot be read, or
there is no local diff to name the base (the Action in PR-number mode, a compare-API diff), only the pull request's copy
applies, as before.

**Rules.** A policy also runs rules. P01, P08, P09, P10, P11, P14 and P15 read what the check already has (the agent
setup inventory, the tracked files, the diff, the pull request's metadata, the touched test files the test-integrity
signals read, and the policy itself). P16 reads the pull request's [task contract](checks/spec.md). P02 to P06 read the agent
settings and MCP files, P07 reads the inline code and shell blocks of the agent instruction files, and P13 reads the
agent settings, MCP, workflow and CODEOWNERS files an agent pull request touches, at the merge base and at HEAD, only in
[policy mode](#policy-mode): the agent setup inventory never reads a setup file. Each finding is in the report's
`policy.violations` and in the comment's Policy section. `policy.rules` sets a rule's severity (`block`, `warn`,
`info` or `off`); a `file:` policy can only raise it. In the PR comment and the job summary the Policy section lists
at most 20 findings, blocks first (fewer when the Action shrinks a comment or summary that is too large), and counts
the rest. The Messages section leaves out a rule's message (`POLICY_P08` and the like) while the Policy section lists
at least one finding of that rule; when every finding of the rule was cut, the message and its hint are shown there.
`report.json` keeps every message.

- **P01**, required agent setup: `setup.require` or `setup.expect` set by the policy and not met; it reports the policy's own requirement in `NO_AGENT_SETUP_FILES` and `AGENT_SETUP_EXPECTED_MISSING` messages marked `rule: "P01"`, at the rule's severity (`error` by default). The requirement of the `require-agent-setup` and `expect-agent-setup` inputs and of `.pharn/ci.yml` keeps its own message and level, so P01 at `warn` or `info` lowers only the policy's requirement, never the workflow's (CORE-1251; [Setup messages per source](output.md#setup-messages-per-source)).
- **P02**, forbidden permission allowed: an `allow` rule of a settings file is equal to, broader than or inside a `setup.forbidden_permissions` entry, `permissions.defaultMode` is `bypassPermissions` or `auto`, or `permissions.additionalDirectories` is not empty (`POLICY_P02`, `error`; `warn` for `additionalDirectories`).
- **P03**, required deny missing: in a repository that uses Claude Code (or when the diff deletes or renames a Claude Code file, or is unavailable), a settings directory has no `deny` rule equal to or broader than a `setup.required_permissions_deny` entry (`POLICY_P03`, `error`).
- **P04**, MCP server not allowlisted: a server of an MCP file (`.codex/config.toml` included), or an `enabledMcpjsonServers` name, is not in `setup.allowed_mcp_servers`, or `enableAllProjectMcpServers` is on (`POLICY_P04`, `error`).
- **P05**, forbidden MCP server: a server's name, command, command line or URL (a Codex server: its name) matches a `setup.forbidden_mcp_servers` entry (`POLICY_P05`, `error`).
- **P06**, required hook missing: in a repository that uses Claude Code (or when the diff deletes or renames a Claude Code file, or is unavailable), a settings directory has no command hook for a `setup.required_hooks` event whose matcher covers the required one, or `disableAllHooks` is on (`POLICY_P06`, `error`).
- **P07**, agent instruction files disagree: instruction files in one directory name different package managers or JavaScript test runners (`POLICY_P07`, `warn`; `setup.consistency` sets its severity). See [Policy mode](#policy-mode).
- **P08**, forbidden file tracked: a tracked file matches a `setup.forbidden_files` pattern (`POLICY_P08`, `error`).
- **P09**, the pull request loosens the policy it is graded by: it edits the policy file, the config while it sets a value looser than the policy, a workflow while a workflow input is looser than the policy, or an agent settings or MCP file the policy checks (`POLICY_P09`; `error` when the file fails P02 to P06 or could not be checked, `warn` when it only warns, and `warn` when the files were not read; an edited file that complies or supplies a required deny rule or hook is no finding).
- **P10**, policy unavailable: the policy could not be read (`POLICY_UNAVAILABLE`). It fails the check only under the workflow input `policy: required`: a policy that could not be read cannot ask for that. The policy's own `policy.required` (app policy only) makes agent settings files that could not be read a `POLICY_SETTINGS_INVALID` error instead of a warning.
- **P12**, agent PR needs a human approval: validated and not applied. `agents.require_human_approval` and `policy.rules.P12` are accepted and change nothing; no P12 finding is produced.
- **P11**, agent PR changes a protected path: an agent pull request changes a path that `agents.protected_paths` lists (`POLICY_P11`, `error`).
- **P13**, agent self-modification: an agent pull request widens its own or another agent's powers in an agent settings file, an MCP config, a workflow or CODEOWNERS (`POLICY_P13`, `error`). See [P13](#p13-agent-self-modification).
- **P14**, agent PR too large: an agent pull request changes more files than `agents.max_files` or more lines than `agents.max_changed_lines` (`POLICY_P14`, `error`). Off until the policy sets a cap; lockfiles, snapshots and generated files do not count.
- **P15**, a fix must change a test that exercises it: a pull request that names an incident it fixes changes a source file that no test file it adds or modifies imports and asserts on (`POLICY_P15`, `warn` at most in this release). Off until the policy sets `policy.rules.P15`. See [P15](#p15-a-fix-must-change-a-test-that-exercises-it).
- **P16**, agent PR without a task contract: an agent pull request carries no usable [task contract](checks/spec.md), from pharn.dev or in its description (`POLICY_P16`, at the level the policy sets). Off until the policy sets `agents.task_contract` or `policy.rules.P16`. See [P16](#p16-an-agent-pr-must-carry-a-task-contract).

The CLI takes an org policy as a file (`--policy-file`). It does not fetch one. Agent-only rules run on the CLI only
when the caller passes `--agent-pr`. The Action has no such input: it detects an agent pull request from the pull
request itself, which can [declare it](#declaring-an-agent-pull-request).

| Rule | Applied by the Action | Applied by the CLI |
| --- | --- | --- |
| P01 required agent setup | yes | yes, with `--policy-file` |
| P02 to P07 agent settings and instructions | yes, in policy mode | yes, with `--policy-file` |
| P08 forbidden file tracked | yes | yes, with `--policy-file` |
| P09 pull request loosens the policy | yes | yes, with `--policy-file` |
| P10 policy unavailable | yes | no: the CLI never fetches a policy; a bad `--policy-file` exits `2` |
| P11 agent pull request changes a protected path | yes, for a detected agent pull request | yes, only with `--agent-pr` and a policy file |
| P12 agent pull request needs a human approval | not applied | not applied |
| P13 agent self-modification | yes, for a detected agent pull request with a local diff | yes, only with `--agent-pr`, a policy file and a local diff |
| P14 agent pull request too large | yes, when the policy sets a cap and the pull request is an agent pull request | yes, only with `--agent-pr` and a policy file that sets a cap |
| P15 a fix must change a test that exercises it | yes, when the policy turns it on and the pull request names an incident | no: the CLI has no `meta.fixes` |
| P16 agent pull request without a task contract | yes, when the policy turns it on, for a detected agent pull request | yes, only with `--agent-pr`, `--task-contract` and a policy file that turns it on; without `--task-contract` one note says it was not judged |
| [Unattended fixes](unattended-fixes.md) (`agents.unattended_fixes`) | yes, under an app policy, for a detected agent pull request that names an incident; one whose commits could not be read fails | no: a policy file cannot set the key, and the CLI makes no network call |

**SC02 and SC03, the task contract.** `spec.signals.SC02` sets the level of [SC02](checks/spec.md#sc02-the-tests-of-the-criteria), the
tests of its criteria, and `spec.signals.SC03` that of [SC03](checks/spec.md#sc03-the-changed-paths), its paths
(both default to `warn`). Any value but `off` makes the Action read the pull request's task contract whatever the workflow's `spec`
input says, and so does [P16](#p16-an-agent-pr-must-carry-a-task-contract). With an app policy the Action then asks pharn.dev for the task the description names. `block` binds a
contract from pharn.dev and one in the description that [a reviewer approved](checks/spec.md#a-reviewers-approval) with the label
`pharn/contract-approved`; there, missing or partly unread JUnit results (SC02) or a missing diff (SC03) fail the check too. For the
author's own contract without an approval it warns. A description that cannot be read, and an approval that no longer fits the
contract, fail the check under either `block`, whatever kind of policy sets it. A `file:` policy can raise a level and never lower
it (`POLICY_OVERRIDE_IGNORED`). A version older than a key skips it in an app policy (`POLICY_KEYS_UNKNOWN`) and refuses a policy
file that has it. The accept label never touches SC02 or SC03.

**P11.** `agents.protected_paths` is a list of globs (the syntax of `coverage.exclude`) of the paths an agent pull
request may not change, and `agents.protected_paths_mode` (`block` or `warn`, default `block`) sets the severity; the
stricter of it and `policy.rules.P11` applies, and `off` in `policy.rules.P11` alone switches the rule off.

```json
{
  "version": 1,
  "agents": {
    "protected_paths": [".github/workflows/**", "migrations/**", "**/*.lock"],
    "protected_paths_mode": "block"
  }
}
```

Every path of the diff that matches a glob is one violation (a rename counts by both its old and its new path), and one
`POLICY_P11` message names up to 20 of them and the evidence that made the pull request an agent PR, as fixed words,
never a glob, label or login. A person's pull request is never subject to P11. A missing diff fails closed: an agent
pull request whose diff is unavailable gets one violation that says so. A `file:` policy always blocks: a lower
`protected_paths_mode` or `policy.rules.P11` is named in `POLICY_OVERRIDE_IGNORED` and does not apply, and the policy
file is also read at the base commit so that editing it removes nothing. Dependabot and Renovate count as agent PRs, so
protecting `package.json` or a lockfile blocks them: do not protect files those bots must update. At most 50 violations
are listed (the rest are counted in the message). The accept label never touches P11.

## Declaring an agent pull request

P11, P13, P14 and P16 judge only a pull request the Action counts as an agent's ([Agent PRs](output.md#agent-prs)). An
agent that works under a person's account, with no login or e-mail on the known list, has to say so. Two ways count
without any setting:

- **The label `agent`**, put on the pull request by the agent or by the tool that opens it.
- **The commit trailer `Pharn-Agent: <id>`** in any commit of the pull request, for example `Pharn-Agent: codex`.

A label is read as the event delivered it, and a tool may add it just after the pull request opens. Add `labeled` to the
workflow's `pull_request` `types`, or the pull request may be judged as a person's until the next push. Keep the types
you already list. The list that covers every label and the [task contract](checks/spec.md) is
`[opened, synchronize, reopened, edited, labeled, unlabeled]`: without `unlabeled`, a green check stays after the
[accept label](action.md#accept-label) is taken off, and without `edited`, a changed description starts no run. A label
added with a workflow's own `GITHUB_TOKEN` starts no run, so use the trailer there.

Re-running an earlier run replays its event, so a run from before the label was added still judges the pull request as a
person's. A trailer is read from the API on every run, so it has no such gap. It needs no extra event either, and it
also works where the author may not add labels, such as on a pull request from a fork.

The id is one of `claude-code`, `copilot`, `codex`, `devin`, `cursor`, `gemini` or `jules`, and sets `meta.agentHint` when
no known login or e-mail does. Any other value, or none, still declares the pull request, leaves the hint `null` and never
reaches the report. No rule reads which agent it is. The label, the key and the id may be in any letter case, and the
key and the id may follow spaces or tabs. A declaration is voluntary and only adds rules
([`docs/LIMITS.md`](LIMITS.md) §9).

## P13, agent self-modification

P13 needs no setting: under any app or file policy it compares, for an agent pull request, each file of these four
kinds that the diff adds, modifies, renames or deletes, between the merge base and HEAD (an added file against nothing,
a deleted one against nothing, a rename as the old path deleted and the new path added). It reads JSON and YAML
structure, never what a command does. One violation per file names what widened, in fixed words:

- **Agent settings** (`.claude/settings.json`, `.claude/settings.local.json`, at any depth): an `allow` rule added, a
  `deny` rule removed, `defaultMode` set or changed, an `additionalDirectories` entry added, any change to `hooks` other
  than reordering (a rewritten hook can be a neutered hook), `disableAllHooks` or `enableAllProjectMcpServers` turned
  on, a name added to `enabledMcpjsonServers` or removed from `disabledMcpjsonServers`.
- **MCP configs** (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, at any depth): a server added, or a server's
  `command`, `args`, `url` or `type` changed.
- **Workflows** (`.github/workflows/*.yml|yaml`): a secret referenced that was not before (`secrets: inherit` and the
  whole `secrets` context count), a permission scope raised at the workflow or job level (none < read < write; a job
  without a block inherits the workflow's), `read-all` or `write-all` newly appearing, a `permissions:` block removed
  from a workflow or job that is still there, or a `pull_request_target` trigger added.
- **CODEOWNERS** (`CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`): any change but owners added to an unchanged
  rule line (comments and blank lines aside); an added or deleted CODEOWNERS counts.

Narrowing changes give nothing, and a person's pull request is never subject to P13. It fails closed: a missing diff is
one violation, and a file that could not be read or parsed on a side it exists on (a YAML anchor, alias or flow-mapped
job included) is one violation that says it could not be compared. The default is `block`; a `file:` policy cannot
lower it (`POLICY_OVERRIDE_IGNORED`), an app policy can set `policy.rules.P13`. A violation never carries a permission
rule, server name, secret name, owner or hook command. The Action reads the files from committed objects (`git
cat-file`) only when the diff came from the local checkout, with the caps of the test sources (200 files, 512 KiB each,
16 MiB in all); PR-number mode and a compare-API diff leave every touched file uncompared. The CLI reads the same files
under `--policy-file` and runs P13 only when the caller passes `--agent-pr`. What it misses is in [`docs/LIMITS.md`](LIMITS.md).

## P14, agent PR size cap

Review capacity is what large agent pull requests break, and a cap is the deterministic form of "split large
PRs". P14 is opt-in: set `agents.max_files` / `agents.max_changed_lines` to turn it on. There is no default cap
(except for an [unattended fix](#unattended-fixes)), so a repository whose policy sets neither sees no change. Each cap is checked only when it is set; a pull request at the cap
passes, and one over it fails.

```json
{
  "version": 1,
  "agents": { "max_files": 25, "max_changed_lines": 800 }
}
```

A file is a diff entry (a rename counts once); its lines are the added plus the removed lines the diff shows (a binary
file counts as a file with no lines). Generated files do not count: lockfiles (`package-lock.json`,
`npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `uv.lock`,
`Pipfile.lock`, `composer.lock`, `Gemfile.lock`, `go.sum`, in any directory), snapshots (anything under
`__snapshots__/`, and `*.snap`) and `*.generated.*` files, nor do paths the run's `coverage.exclude` matches. On an
[unattended fix](#unattended-fixes) all of these count, except a lockfile its fix task lists by its own path. A pull
request that edits the config in use or a workflow could exclude its own files, so then `coverage.exclude` is not used
and every such file counts, unless the exclusions are the app policy's (which a pull request cannot change).

Each exceeded cap is one path-less violation, for example `agent PR changes 31 files (cap 25); split it by area:
docs, packages`. The areas are the top-level directories of the counted files (`.` for a file at the root), at most 10
and then a count; nothing of a file's text is named. One `POLICY_P14` message carries the counts, the areas and the
evidence that made the pull request an agent PR, as fixed words. A person's pull request is never subject to P14. A
missing diff fails closed with one violation that says so. The severity is `block`; an app policy may set
`policy.rules.P14` to `warn`, `info` or `off`, and a `file:` policy can only raise it (a lower value is named in
`POLICY_OVERRIDE_IGNORED`). A `file:` policy can lower a cap but never raise or remove one: when the pull request edits
the file, each cap is the smaller of its value at the base commit and at head (a cap set on one side only applies), and
an edited file that cannot be read at the base commit fails closed. What P14 misses is in
[`docs/LIMITS.md`](LIMITS.md).

## P15, a fix must change a test that exercises it

A fix with no test is a fix nobody can check. P15 asks a pull request that names an incident it fixes to change a test
that exercises what it changes. It is opt-in: there is no default, so a policy that does not set `policy.rules.P15`
changes nothing.

```json
{
  "version": 1,
  "policy": { "rules": { "P15": "warn" } }
}
```

A pull request names an incident with a `Pharn-Incident: <id>` trailer in one of its commits or a
`pharn/incident-<id>` label ([`meta.fixes`](output.md#incidents-a-pull-request-fixes)); only the Action reads them, on a
pull request run, so the CLI and a push run never judge P15. For such a pull request, each changed source file that the
[tests-exercise check](LIMITS.md#what-the-tests-exercise-check-misses) asks about must be imported directly by a test
file the pull request adds or modifies, and that test file must keep or raise its assertion count: an added test file
with at least one assertion, or a modified one whose head has at least as many assertions as its base. Each file that
is not is one violation with its path and the fix kind `add-test`, and one `POLICY_P15` message names up to 20 of them.
A change that asks about nothing (a config, docs or lockfile change, a test-only change) gives nothing (an [unattended fix](#unattended-fixes) is asked about more files, and needs a test line even then). P15 reads the
same files and the same evidence as the tests-exercise warning, with three differences:

- **It asks about Python files without a Python interpreter too.** Their test files then give no evidence, so the
  Python files are violations instead of going unasked.
- **`coverage.exclude` is not used when the pull request edits the config in use or a workflow,** unless the exclusions
  are the app policy's, as for P14: a pull request cannot exclude its own change from the rule.
- **It fails closed.** When the change asks about a source file and the diff is unavailable, or the test files were
  not read (test integrity `off`, a compare-API diff, PR-number mode) or could not be compared (the merge base
  unreadable), there is one path-less violation that says so. A change that asks about nothing gives nothing even then.

**P15 ships at `warn` only.** On the precision corpora it would falsely block more than 1 % of pull requests: 2.7 %
of the TypeScript pull requests and none of the Python ones
([`docs/PRECISION.md`](PRECISION.md#p15-after-the-resolution-fixes-core-470-follow-up-2026-12-16)), mostly tests that
import only types from the changed file, which do not count as a direct import. So `warn` and `info` apply as set, and `block` is accepted and applies as `warn`: the violations are warnings,
the check does not fail on them, and the `POLICY_P15` message says the policy asked for `block`. A later release that
measures under 1 % (for example with the swap check's evidence, below) makes `block` apply as
written; a policy that sets `block` today needs no change then. The one exception is an [unattended fix](#unattended-fixes), which P15
blocks: nobody asked for that change, so a wrong flag costs a person's look, not a person's work.

An app policy's value applies as given; a `file:` policy can turn P15 on, and when the pull request edits the file, the
stricter of its value at the base commit and at head applies (a lower head value, a deleted key, is named in
`POLICY_OVERRIDE_IGNORED`). When the pull request edits the file and its copy at the base commit cannot be read
(PR-number mode, a compare-API diff, a copy that does not parse), the base value is unknown, so P15 judges a pull
request that names an incident at its strictest level whatever the head copy sets. When that gives a violation, one
more path-less violation says why; a pull request whose tests exercise its change gets none, as with any other
policy. A P15 violation or message never names an incident id.

**The swap check as evidence.** When the run reads a swap report (`pharn-guard check --swap-report`, the Action's
`swap-report` input; [Swap check](output.md#swap-check)), P15 reads its `result` and nothing else. `proof` (a changed
test passed on the head and failed on the base code) satisfies P15 for the whole pull request: no violation, even for
an integration test that imports no changed file directly, and even for flagged files that test never reaches. A
`proof` of the base-only mode (`--swap-head-junit`) does not count: there the caller's own head JUnit says which tests
passed on the head, a trust the Action does not offer, so P15 falls back to the import evidence.
`tests-do-not-detect-change` (the changed tests pass on the base too) is one path-less violation even when the imports
and the assertion counts are there. `no-proof`, `not-applicable` or no swap report leave the import and the assertion
count as the evidence, and a change with no source file P15 asks about gives nothing, whatever the result. A `proof` is
evidence, never a pass by itself: the pull request writes the tests that run on the base, so a test written to fail
there forges one ([`docs/THREAT-MODEL.md`](THREAT-MODEL.md), residual 53); it removes P15's own violations and nothing
else. Otherwise the evidence is an import and an assertion count, not a run of the tests; what P15 misses is in
[`docs/LIMITS.md`](LIMITS.md#what-p15-misses).

## P16, an agent PR must carry a task contract

[SC02 and SC03](checks/spec.md) check a change against its task contract, and an author avoids both by leaving the contract out. P16
asks an agent pull request to carry one. It is opt-in: a policy that sets neither key changes nothing.

```json
{
  "version": 1,
  "agents": {
    "task_contract": "block",
    "task_contract_exempt": ["docs/**", "**/package.json", "pnpm-lock.yaml"]
  }
}
```

`agents.task_contract` is `block`, `warn`, `info` or `off`. `policy.rules.P16` sets the same level, and the stricter of the two
applies. No workflow input and no `.pharn/ci.yml` key does.

**What passes.** A contract in use: pharn.dev's own for the task the description names, a whole block in the description, or in the
CLI the file `--task-contract` names. It does not matter who approved it, and P16 does not judge what it says. A contract file in
the repository is never read, so it does not count.

**What needs none.** A person's pull request, and a change whose every path matches a glob of `agents.task_contract_exempt` (the
syntax of `coverage.exclude`). A rename needs both of its paths to match. There is no built-in list, and an empty or unavailable
diff is not exempt. Only paths are read, so an exempt `package.json` may change its scripts.

**What fails.** Everything else is one violation with no path, and it says why: no block, a block that cannot be used, or only a task
id for which pharn.dev gave no contract. It fails closed too when the description cannot be read (the job needs
`pull-requests: read`) and on `pull_request_target`, which reads none. While pharn.dev does not answer, a whole block passes
and a block with only an id does not. Under a `file:` policy, or without an OIDC token, pharn.dev is not asked, so a block with
only an id never passes. At `block`, the `TASK_CONTRACT_UNUSABLE` message about a broken block is an error as well. A
`push` or `merge_group` run has no pull request, so P16 does not run there. The accept label does not lift it.

**It turns the read on.** At any level but `off` the Action reads the contract of every pull request, a person's too, whatever the
workflow's `spec` says. So the comment gets its Spec section, SC02 and SC03 run at their levels (`warn` by default), and with an
app policy the Action asks pharn.dev for the task a usable block names. List `edited` in the workflow's `pull_request` `types`:
without it, a block written after the pull request was opened is seen only on the next push or re-run.

**Dependabot and Renovate count as agents** and write no contract. Exempt the manifests and lockfiles they change, or `block` stops
their updates. Do not exempt `.github/workflows/**` for action updates: those need a contract, or a person.

**In a `file:` policy** that the pull request edits, the stricter level of its base and head copies applies, and only the exemptions
both name. When the base copy cannot be read, a head copy that sets P16 applies it at `block` with no exemption. A head copy that does
not set it leaves P16 off for that run, which fails on P09 all the same. What P16 misses is in
[`docs/LIMITS.md`](LIMITS.md#what-p16-misses).

## Unattended fixes

`agents.unattended_fixes: true` holds an agent pull request that names an incident to the fix task pharn.dev wrote for it.
P13, P14, P15 and P16 then apply at `block`, and so does SC03 against the task's `allowed_paths`, whatever `policy.rules`,
`spec.signals` and the other `agents` keys set. P16 asks for the fix task instead of a task contract, with no exemption, and
fails when pharn.dev does not answer. It also fails a pull request whose author or label shows an agent when its commits could
not be read, because whether it names an incident is then unknown. A size cap the policy does not set is 25 files or 800 lines.
Every changed file counts there, but for a lockfile the task lists by its own path, and P15 asks about generated, vendored and
excluded files and about files that only lose lines. Only an app policy can set
the key. What it checks, what it cannot tell and how to turn it on: [Unattended fixes](unattended-fixes.md).

## Policy mode

With a policy in force, Pharn Guard reads the tracked `.claude/settings.json` and `.claude/settings.local.json` files
(at the root and in nested directories) and, when the policy lists MCP servers, `.mcp.json`, `.cursor/mcp.json`,
`.vscode/mcp.json` and `.codex/config.toml` (these too at the root and in nested directories; the three after
`.mcp.json` are a cross-tool scan), all as committed at HEAD. For an agent pull request, P13 also reads the agent
settings, MCP, workflow and CODEOWNERS files the diff touches, at the merge base and at HEAD
([P13](#p13-agent-self-modification)). P02, P03 and P06 read the JSON of the settings files; P04 and P05 also read the
TOML of `.codex/config.toml`, its server names only. P07's read of the Markdown instruction files is described in
[Policy mode: agent instruction files](what-it-proves.md#policy-mode-agent-instruction-files).
A tracked symbolic link is never followed.

| Rule | What it reads | Agents |
| ---- | ------------- | ------ |
| P02 | `.claude/settings.json` and `.claude/settings.local.json` (`allow` rules, `defaultMode`, `additionalDirectories`) | Claude Code |
| P03 | `.claude/settings.json` and `.claude/settings.local.json` (`deny` rules) | Claude Code |
| P04 | The Claude Code settings (`enabledMcpjsonServers`, `enableAllProjectMcpServers`), `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` and `.codex/config.toml` (the server names only) | Claude Code, Cursor, VS Code, Codex |
| P05 | The Claude Code settings (`enabledMcpjsonServers`), `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` and `.codex/config.toml` (the server names only) | Claude Code, Cursor, VS Code, Codex |
| P06 | `.claude/settings.json` and `.claude/settings.local.json` (`hooks`, `disableAllHooks`) | Claude Code |
| P08 | Path patterns: `setup.forbidden_files` over the tracked files | Whatever the agent |
| P09 | No pattern of its own: it reads the diff for edits of the policy file, the config in use, the workflows and the files P02 to P06 read (`.codex/config.toml` among them) | Whatever the agent |
| P11 | Path patterns: `agents.protected_paths` over the paths an agent pull request changes | Whatever the agent |
| P13 | Four classes: agent settings (`.claude/settings.json`, `.claude/settings.local.json`), MCP configs (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`), workflows and CODEOWNERS | Claude Code, Cursor, VS Code; workflows and CODEOWNERS whatever the agent |

- **P02** compares each `allow` rule with `setup.forbidden_permissions`; a deny rule never excuses an allow rule. Its fixed
  checks need no list: `defaultMode` set to `bypassPermissions` or `auto`, and a non-empty `additionalDirectories`.
- **P03** and **P06** judge each settings directory on its own (a nested `.claude/` gets no fallback from the root) and
  report a missing deny rule or hook at its `settings.json`. In a repository with no tracked Claude Code settings file
  (root or nested) and no tracked Claude Code setup file (such as `CLAUDE.md` or `.claude/hooks/`), P03 and P06 do not
  fire, so a Codex-only or other non-Claude-Code repository under an org policy does not have to commit a placeholder
  `.claude/settings.json`; deleting or renaming a Claude Code file in the diff, or running without a diff, still fails
  closed and judges the root `.claude/settings.json`. Organizations that want to guard Codex paths (`.codex/**`,
  `.agents/**`, `AGENTS.override.md`) can use `setup.forbidden_files` (P08) and `agents.protected_paths` (P11). A deny
  rule counts when it is equal to or broader than the required one, a hook counts when it is a command hook without an
  `if` condition whose matcher covers the required one, and `disableAllHooks` is one finding in place of the missing
  hooks. A hook whose command runs a missing script or an untracked file still counts as present for P06; the
  stale-instruction check reports it as SI01 or SI02 (`warn`), with or without a policy.
- **P04** and **P05** read the MCP servers: P04 also flags `enableAllProjectMcpServers`, and P05 never reads `env` or `headers`.
  Of `.codex/config.toml` only a server's name is read, so P05 matches a Codex server by its name.

Rules are compared with rules, never with what a command does. In a rule, `/x` is relative to the settings file's
project directory and `//x` is absolute, so a policy forbids the system `/etc` with `Edit(//etc/**)`. Nothing read from a
file leaves the job: a finding carries only the rule id, the path, the line, fixed words and the policy's own text. An
unparseable file is `POLICY_SETTINGS_INVALID` (never a crash), and a file Pharn Guard could not read counts against the
policy. **P02–P06 are text guards, not a security boundary**: a `Bash(curl:*)` deny does not stop
`/usr/bin/curl` or `sh -c`, and sandboxing is the boundary. What they miss is in [`docs/LIMITS.md`](LIMITS.md).
