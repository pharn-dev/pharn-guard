# Pharn Guard documentation

The [README](../README.md) gets you to a working check. These pages are the reference.

## Getting started

- [Quick start](quick-start.md): the choices behind the README's workflow (`fetch-depth`, timeouts, pinning,
  coverage auto-discovery).
- [Coverage](coverage.md): the coverage report per ecosystem, monorepos, and making untested files count.
- [How Pharn Guard works](how-it-works.md): what it reports, the agent setup inventory, the data flow and an example PR
  comment.

## Reference

- [Action reference](action.md): every input and output, the accept label, and fork PRs through `workflow_run`.
- [CLI](cli.md): `pharn-guard check` and `pharn-guard test`.
- [Agent loops](loops.md): `pharn-guard check` as the stop condition of your own agent loop, with a script CI runs.
- [Config](config.md): `.pharn/ci.yml`, coverage files and globs, excluding files.
- [Report v2](output.md): the JSON report, every message code, fix hints and agent-PR detection.

## Checks

- [Test integrity](checks/test-integrity.md): TI01 to TI17 (TI15 is not emitted).
- [Secrets in agent configs](checks/secrets.md): A7, S01 to S11.
- [Stale agent instructions](checks/stale-instructions.md): SI01 to SI03 (SI04 is not emitted).
- [Prompt-injection scan](checks/prompt-injection.md): PI01 to PI05.
- [Flaky tests and JUnit results](checks/flaky-tests.md).
- [Dependency safety](checks/dependencies.md): D01 to D05.
- [Task contract](checks/spec.md): what a pull request was asked to do, read from its description or pharn.dev, whether the tests its criteria name ran and passed (SC02), whether the change stayed inside its paths (SC03), and a reviewer's approval of it.
- [Org policy](policy.md): P01 to P16 and policy mode.
- [Unattended fixes](unattended-fixes.md): what an agent pull request that names an incident is held to under `agents.unattended_fixes`.
- [Upload to pharn.dev](upload.md).
- [The fix task](fix-task.md): `schema/fix-task.v1.json`, the one task for a fix run, from an incident or a finding.

## Trust and limits

- [What it proves, and what it does not](what-it-proves.md), and why a model's review is only advice.
- [Safety model](safety.md).
- [LIMITS.md](LIMITS.md): what each check misses.
- [THREAT-MODEL.md](THREAT-MODEL.md): trust boundaries and the test behind each claim.
- [Agent pull requests and weakened tests: the data](agent-pr-data.md): how often agent pull requests weaken tests, how
  often a pull request is blocked wrongly, and the commands that recount every table and rate.
- [PRECISION.md](PRECISION.md): how the test-integrity signals and the task contract checks were measured.

## Project

- [Agent skills](agent-skills.md): the pharn-guard plugin for Claude Code.
- [Development](development.md): commands and packages.
- [RELEASING.md](RELEASING.md): versioning, the contract 1.0 will freeze, and the release process.
- [Spike: the swap check](spikes/swap-check.md): can the test job show that a changed test fails without the fix
  (CORE-471). The result and the design notes for L3.5.
