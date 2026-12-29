# Pharn Guard documentation

## Start here

| Page                                               | The question it answers                                           |
| -------------------------------------------------- | ----------------------------------------------------------------- |
| [Quick start](quick-start.md)                      | How do I add the check, and what does each line do?               |
| [Coverage](coverage.md)                            | How do I get a coverage report from my test runner or monorepo?   |
| [Test integrity](checks/test-integrity.md)         | Which test changes fail the check, and which only warn?           |
| [Other checks](checks/README.md)                   | What else does it look at?                                        |
| [Limits](LIMITS.md)                                | What does it miss?                                                |

## Set it up your way

- [Action](action.md): every input and output, the accept label, and pull requests from forks.
- [Config file](config.md): `.pharn/ci.yml`, coverage files and globs, excluding files.
- [CLI](cli.md): `pharn-guard check` and `pharn-guard test`.
- [Organization policy](policy.md): rules a pull request cannot loosen, P01 to P16.
- [Agent loops](loops.md): `pharn-guard check` as the stop condition of your own agent loop.
- [Agent skills](agent-skills.md): the pharn-guard plugin for Claude Code.

## Look something up

- [Report and message codes](output.md): the JSON report, every message code, fix hints and agent-PR detection.
- [Secrets in agent configs](checks/secrets.md): S01 to S11.
- [Stale agent instructions](checks/stale-instructions.md): SI01 to SI03.
- [Prompt-injection scan](checks/prompt-injection.md): PI01 to PI05.
- [Dependency safety](checks/dependencies.md): D01 to D05.
- [Flaky tests and JUnit results](checks/flaky-tests.md).
- [Task contract](checks/spec.md): what a pull request was asked to do, and whether the named tests passed. SC02, SC03.

## Decide if you trust it

- [How Pharn Guard works](how-it-works.md): what it reads, the agent setup inventory and a full example comment.
- [What it proves, and what it does not](what-it-proves.md).
- [Safety model](safety.md) and [threat model](THREAT-MODEL.md).
- [Agent pull requests and weakened tests: the data](agent-pr-data.md), and [how the checks were measured](PRECISION.md).
- [Agent skills: verification runs](agent-skills-verification.md): what runs of the skills in Codex and Claude Code showed.

Pharn Guard is free and Apache-2.0: no account, license key, usage limit or paid tier.

## For contributors

- [Contributing](../CONTRIBUTING.md): setup, what CI checks, and how to propose a change.
- [Development](development.md): commands, packages and the roadmap.
- [Releasing](RELEASING.md): versioning, the contract 1.0 will freeze, and the release process.
- [Spike: the swap check](spikes/swap-check.md): can the test job show that a changed test fails without the fix?
