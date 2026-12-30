# Quick start

You need a test run that writes an lcov or Cobertura report. This page takes a project with vitest to a pull
request check. For another runner, copy a workflow for [jest, pytest, .NET or cargo](../examples/workflows/) or read
[Coverage](coverage.md).

These pages describe the code on `main`, and the workflow below pins the latest release, `v0.18.0`. Where the two differ,
the page says so. The full list is **Unreleased** in the [changelog](../CHANGELOG.md).

Working with Claude Code? The `pharn-guard-install` skill can do this setup for you: [Agent skills](agent-skills.md).

## The workflow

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

# One run per pull request at a time (a newer push cancels the older run); every push to the default branch and every merge-queue entry gets its own group, so its run is never cancelled or replaced.
concurrency:
  group: pharn-guard-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  pharn-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      # ...set up your toolchain and run tests with lcov or Cobertura output, e.g.:
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
      - run: npm ci
      - run: npx vitest run --coverage --coverage.reporter=lcov
      - uses: pharn-dev/pharn-guard@v0.18.0 # or, better, the tag's full commit SHA
        timeout-minutes: 5
        with:
          coverage-file: coverage/lcov.info
          threshold: 80
          test-integrity: block
```

`@vitest/coverage-v8` must be a dev dependency of the project. Without it `vitest run --coverage` writes no report.

## What the lines do

- `fetch-depth: 0` checks out the full history. Several checks read the text of the change and need it. Without it
  they do not run: a warning in `test-integrity: warn`, and a failed check in `block` when the change edits a test file or
  a test-runner config ([which checks](#without-the-full-history)).
- `threshold: 80` fails the check when fewer than 80% of the added lines ran in your tests. Exactly 80% passes.
  Leave it out and coverage is reported but never fails the check.
- `test-integrity: block` fails the check when a change deletes, skips or empties a test, edits an expected value to match
  a source change, adds an assertion that always passes, loosens the runner or stops CI from running tests. Leave it out
  and the default `warn` shows those findings but never fails the check on them. A weakened matcher (TI06), a mocked
  module under test (TI12) and injection phrases in agent files (PI02, PI03) only warn even in `block`; the policy in
  [`examples/policy-strict.json`](../examples/policy-strict.json) raises them to block. The full table:
  [What fails in the quick start](checks/test-integrity.md#what-fails-in-the-quick-start).
- `timeout-minutes: 5` bounds a slow GitHub API. A stuck step would otherwise run until the job's 6-hour limit.
- `push` runs Pharn Guard on each merge too. Put your default branch there:
  [Runs on the default branch](action.md#runs-on-the-default-branch).
- `concurrency` cancels an older run of the same pull request, and never a run on the default branch or in the merge
  queue. Keep the `|| github.sha` part.
- The tag after `@` is an exact version. Tags are never moved or deleted, but they are not signed. Pin the tag's full commit
  SHA for integrity; Dependabot keeps either up to date.
- `coverage-file` may be left out. Pharn Guard then looks at [the usual paths](#where-it-looks-for-the-report).

**Status:** pre-1.0; the latest release is `v0.18.0` ([changelog](../CHANGELOG.md)). The [versioning policy](RELEASING.md#inputs-outputs-and-message-codes) says what may change before 1.0.

## The PR comment

The top of the comment on a pull request that skips an existing test and leaves new lines uncovered:

<!-- readme-example:start -->
> ## 🛡️ Pharn Guard · ❌ Fail
>
> > [!CAUTION]
> > **Fail** · Diff coverage of this change is 40% against a threshold of 80%; 1 test-integrity finding, 1 blocking; 1 agent setup file found.
>
> | Verdict | Diff coverage | Test integrity | Agent setup |
> | --- | --- | --- | --- |
> | ❌ Fail | 40% (threshold 80%) | ❌ 1 finding, 1 blocking | 1 file |
>
> ### 🧪 Diff coverage
>
> `▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱` 40%
>
> **40%** of changed lines covered (2/5, threshold 80%)
>
> <details open>
> <summary>Changed files (1)</summary>
>
> | File | Coverage | Covered | Uncovered lines |
> | --- | ---: | ---: | --- |
> | `src/cart.ts` | 40% | 2/5 | 4-6 |
>
> </details>
>
> ### 🔍 Test integrity
>
> - ❌ **TI03** `src/cart.test.ts:9` — An unconditional skip was added to a test that the diff shows existed before this change, so that test no longer runs.
>   - Hint: Remove the skipping of the test so it runs again, or say in the PR why it must stay, for example a test that fails in CI; a reviewer who is not the PR author can record that sign-off by applying the accept label `pharn/accepted`.
<!-- readme-example:end -->

Below it come the tests that changed, every message with a hint, and the agent setup files. The same report goes to the
job summary and to a JSON file that scripts and agents can read ([Report v2](output.md)).

## Accept a blocked test change

Some test changes are right. A reviewer who is not the author can accept a test-integrity block with the label
`pharn/accepted`. The label counts in a run that starts after it was applied, and the workflow above does not start one
for a label. Add the two label events to its trigger:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]
```

Without them nothing happens when the label is applied. The next push starts a run, but a push also makes the label stale:
the reviewer has to look at the new commits and apply it again. A run below its coverage threshold still fails ([the accept label](action.md#accept-label)).

In `v0.18.0` the label counts on the pull request only: the same change blocks again in a merge queue and in the run on
your default branch. [Merge queues and concurrency](#merge-queues-and-concurrency) says what to do.

## Most-used inputs

| Input            | Default         | What it does                                                                                   |
| ---------------- | --------------- | ---------------------------------------------------------------------------------------------- |
| `coverage-file`  | auto-discovered | Coverage report paths or globs, one per line; all are merged                                   |
| `threshold`      | none            | Minimum diff coverage %, inclusive                                                             |
| `exclude`        | none            | Globs of changed files to leave out of diff coverage                                           |
| `test-integrity` | `warn`          | `block`, `warn` or `off`: how strictly to treat weakened tests                                 |
| `dependencies`   | `auto`          | `auto` runs the offline checks, `lookup` also asks the public registries, `never` runs nothing |
| `junit-paths`    | none            | JUnit XML files the test step wrote, for the Flaky section                                     |
| `policy`         | `never`         | `file:<path>` applies the org policy file at that path; `never` applies none. In `v0.18.0` the default is `auto` ([what it does](#what-leaves-the-job)) |
| `comment`        | `true`          | Post or update one sticky PR comment per workflow and job                                      |
| `fail-on-verdict`| `true`          | Fail the step when the verdict is `fail`                                                       |

`.pharn/ci.yml` can hold some of these settings. A pull request can edit it, so each key meets the workflow's input by a
rule of its own, and an edit applies only after merge: [Config](config.md).

## What leaves the job

There is no backend and no telemetry. The report stays in the job: its paths and line numbers go into the job summary,
the pull request comment and `report.json`. The Action makes these network calls, and the CLI makes none:

- **The GitHub API.**
- **Public registries, only with `dependencies: lookup`** (the input, `dependencies.lookup: true` in `.pharn/ci.yml`, or an
  org policy). One `GET` per added unscoped package goes to `registry.npmjs.org/<name>`,
  `api.npmjs.org/downloads/point/last-week/<name>` or `pypi.org/pypi/<name>/json`. It sends the package name in the path
  and nothing else: no token, no repository name.

The job needs no `id-token: write`. Releases up to 0.18.0, the one pinned above included, also call an app at pharn.dev,
which is closed, when the job grants that permission. The workflow above does not grant it, so nothing goes there. If your
job needs the permission for another step, set `policy: never` and `upload: never`
([Security](../SECURITY.md#releases-up-to-0180)). From the next release on the call is gone: leave `upload` out then,
because it only gives a notice.

[Data handling](../SECURITY.md#data-handling) lists what Pharn Guard reads, sends and stores. The
[Safety model](safety.md) says how it treats untrusted input.

## Details

### Without the full history

`fetch-depth: 0` is required for TI02, TI05, TI06, TI07, TI09, TI12, P13, dependency safety, the stale-instruction check
(SI01–SI03) and the base copy of a `file:` policy. A7 and P02–P07 read the committed files at `HEAD`, so they need the
checkout to be the pull request head. Without it the diff comes from the GitHub compare API.

On such a checkout, a pull request that edits, deletes or renames away the Pharn Guard config fails in every
`test-integrity` mode with `CONFIG_BASE_UNREADABLE`, because the config's copy at the merge base cannot be read
([Config](config.md)). A local `git diff` that fails against a base that is in the checkout fails the step in every mode.

### Merge queues and concurrency

With a merge queue, add `merge_group` to `on:`. Pharn Guard diffs the queued change against the queue's base
(`merge_group.base_sha`).

**An accepted test change in the queue and on the default branch.** With `test-integrity: block`:

- Up to `v0.18.0` a `merge_group` or `push` run never reads the [accept label](action.md#accept-label). A pull request a
  reviewer accepted still blocks there, so with Pharn Guard as a required check it cannot leave the queue. Use
  `test-integrity: ${{ github.event_name == 'merge_group' && 'warn' || 'block' }}`: the pull request's own check still
  blocks. An org policy file that sets `block` overrides that. For a default-branch run that only reports, see
  [Runs on the default branch](action.md#runs-on-the-default-branch).
- After `v0.18.0` the sign-off counts there too, when the run holds exactly one commit and that commit is one pull request's.
  Merge with squash or merge commits, and in a queue set the maximum group size to 1, so that each push to the default branch
  lands one pull request. A run with several stays blocked, because one sign-off must not cover another pull request.
- When the reviewer applies the label after the merge, re-run the failed run on the default branch.

A `push` or `merge_group` event has no pull request number, and GitHub keeps at most one waiting run per group and
replaces it when a newer one queues. The commit SHA gives each push and each queue entry a group of its own, so none
drops another's run. Without the `concurrency` group, two runs that each post the comment are cleaned up to one, but the
older run may write last.

### Timeouts

Each GitHub API request is aborted after 30 s, and a 5xx, a network error or a rate limit that asks for at most 60 s is
retried once. Each `git` call is killed after 2 minutes.

### Where it looks for the report

With no `coverage-file` input and no `coverage.file` in the config, Pharn Guard looks at five paths, relative to the repo
root: `coverage/lcov.info`, `lcov.info`, `coverage.xml`, `coverage/cobertura-coverage.xml` and
`**/coverage.cobertura.xml` (anywhere in the repo outside `.git` and `node_modules`; several matches are read and merged).

- Reports at more than one of those paths: it refuses to guess and asks you to set the path.
- None: the report carries a `COVERAGE_FILE_MISSING` message.

Each file it reads is logged as `coverage: <path> (auto-discovered)`.
