<div align="center">

<img alt="Pharn Guard" src="./docs/assets/pharn-guard-logo.svg" width="110" />

# Pharn Guard

**The merge gate for agent-written pull requests.**

[![CI](https://github.com/pharn-dev/pharn-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/pharn-dev/pharn-guard/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pharn-guard)](https://www.npmjs.com/package/pharn-guard)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-green)](./LICENSE)

</div>

![A pull request: the agent fixes the code and skips a failing test, Pharn Guard fails the check and names the line, the agent restores the test, and the check passes.](./docs/assets/demo.gif)

<p align="center"><sub>The verdicts and messages are Pharn Guard's own, shortened. The pull request around them is drawn, and its two commits were written for the demo.</sub></p>

Did the agent fix the bug or skip the test that caught it? Pharn Guard fails the check when a change deletes or skips a
test, loosens the test runner, or adds too many lines your tests never run.

## Start

Add this step after your tests, in a job that checks out the full history (`fetch-depth: 0`) and has
`pull-requests: write`:

```yaml
- uses: pharn-dev/pharn-guard@v0.19.0
  with:
    coverage-file: coverage/lcov.info
    threshold: 80
    test-integrity: block
```

Or copy a full workflow for [vitest, jest, pytest, .NET or cargo](examples/workflows/). The
[quick start](docs/quick-start.md) explains each line. An agent can also
[run the same check in its own loop](docs/loops.md), before it opens the pull request.

Working with a coding agent? `npx skills add pharn-dev/pharn-guard --skill 'pharn-guard-*'` adds five
[skills](docs/agent-skills.md) that set up the check and explain its results.

## Good to know

- The rules are code you can read. No language model is involved.
- It reads the lcov or Cobertura file your tests already write.
- A reviewer who is not the author can accept a blocked test change with a label, once your workflow
  [also runs on `labeled`](docs/quick-start.md#accept-a-blocked-test-change).

[Documentation](docs/README.md) · [What it misses](docs/LIMITS.md) ·
[Do agents weaken tests? The data](docs/agent-pr-data.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
