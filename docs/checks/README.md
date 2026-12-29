# Checks

What Pharn Guard looks at in a pull request. Diff coverage and test integrity are the core. The rest runs beside them.

## What it checks

### Diff coverage

The share of the lines added in the PR that the coverage report marks as executed, compared exactly against an
optional, inclusive threshold (79.995% fails at 80). Files you exclude are left out. A new file no test imports is
missing from most coverage reports unless the runner is told where the source is:
[Make untested files count](../coverage.md#make-untested-files-count).

### Test integrity

Did the change make the tests weaker? Signals TI01 to TI17 (TI15 is not emitted) report a deleted test file, a removed or skipped test, a
`.only`, emptied assertions, a loosened test-runner setting, a weakened test script, CI that stopped running tests, a
coverage-ignore comment and more. The `test-integrity` input is `warn` by default; `block` fails the check on a
block-level finding, and a reviewer who is not the author can sign one off with the accept label. It catches
accidental and lazy weakening and makes tampering visible; it does not stop an author who sets out to get a green
check (what it misses is in [`docs/LIMITS.md`](../LIMITS.md#what-test-integrity-does-not-catch)).
[Test integrity](test-integrity.md).

## More checks

- Committed secrets in agent config files such as `.mcp.json` and `.claude/settings.json`: [Secrets in agent configs](secrets.md).
- Agent instructions that name a script, path or file the repository no longer has, and agent settings hooks that run one: [Stale agent instructions](stale-instructions.md).
- Invisible Unicode, hidden Markdown and known injection phrases in the added lines: [Prompt-injection scan](prompt-injection.md).
- JUnit results listed from `junit-paths`: [Flaky tests and JUnit results](flaky-tests.md). They change the verdict only when a [task contract](spec.md) (off by default) names a test that did not pass.
- Added or changed npm and Python dependencies, checked for lockfile drift and sources outside the public registries: [Dependency safety](dependencies.md).
- A policy file in the repository that tightens the checks, and that a pull request cannot loosen for its own run: [Org policy](../policy.md).
- The `CLAUDE.md`, `AGENTS.md`, `.cursor/rules` and MCP files the repo carries, listed as the agent setup inventory: [How Pharn Guard works](../how-it-works.md#what-pharn-guard-is).
