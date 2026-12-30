# Action reference

Use the Action as `uses: pharn-dev/pharn-guard@<tag or commit SHA>`. The repository was named `pharn-gate` (and
`pharn-ci` before that). `uses: pharn-dev/pharn-gate@…` still resolves through GitHub's redirect for a renamed
repository, which GitHub does not promise for actions, so move the pin to the new path when you next update it.

| Input               | Default                     |                                          |
| ------------------- | --------------------------- | ---------------------------------------- |
| `coverage-file`     | `coverage.file` from config, then auto-discovery (`coverage/lcov.info`, `lcov.info`, `coverage.xml`, `coverage/cobertura-coverage.xml`, `**/coverage.cobertura.xml`; several kinds found fails the step) | Coverage report paths or globs (`*`, `**`, `?`), one per line, relative to the workspace; all are merged ([Coverage per ecosystem](coverage.md#coverage-per-ecosystem)) |
| `coverage-format`   | `coverage.format`, then `auto` | `lcov`, `cobertura` or `auto` (detect it from the start of the file) |
| `coverage-root`     | `coverage.root`, then the repo root | Directory relative coverage paths start from, e.g. `packages/core` in a monorepo |
| `threshold`         | `coverage.threshold` from config, then none | Minimum diff coverage %, inclusive. A higher `coverage.threshold` in `.pharn/ci.yml` applies over it |
| `base-ref`          | PR base; merge queue base; on `push`, the previous head (`before`) | Ref or SHA to diff against. A `base-ref` found neither in the checkout nor through the GitHub API fails the step |
| `pr-number`         | none                        | Pull request to measure when the event has no `pull_request` payload (`workflow_run`, `workflow_dispatch`). The PR, its diff and its file list come from the GitHub API and no PR code is checked out. See [Fork PRs](#fork-prs-comment-from-workflow_run) |
| `head-sha`          | none                        | Commit SHA the PR head must be; the step fails otherwise. Set it to `${{ github.event.workflow_run.head_sha }}`. Only valid with `pr-number` |
| `exclude`           | none                        | Globs of changed files to leave out of diff coverage, comma or newline separated; added to `coverage.exclude` |
| `require-agent-setup` | `setup.require`, then `false` | Fail when the repo has no agent setup files; the step fails through `fail-on-verdict`. `false` does not turn off a `setup.require: true` in `.pharn/ci.yml` |
| `expect-agent-setup` | `setup.expect`, then none  | Agent tools that must have a setup file, comma or newline separated; added to `setup.expect`; a missing one is `AGENT_SETUP_EXPECTED_MISSING` |
| `test-integrity`    | `warn`                      | How strictly to treat weakened tests: `block`, `warn` or `off`. `test_integrity.mode` in `.pharn/ci.yml` can only make it stricter, never looser (a looser value is ignored with `TEST_INTEGRITY_MODE_IGNORED`). In `block` a block-level finding fails the check, in `warn` it warns, in `off` nothing is checked. The signals so far are TI01 (a test file deleted), TI02 (a test removed from a test file that stays), TI03 (a skip added to a test), TI04 (a `.only`, `fit` or `fdescribe` added), TI05 (a test emptied of its assertions, or with fewer), TI06 (a test weakened), TI07 (an expected value of a test edited to match the source), TI08 (snapshots regenerated or updated in bulk), TI09 (a test-runner setting loosened), TI10 (a test script in `package.json` weakened), TI11 (CI stopped running tests), TI12 (a module under test mocked), TI13 (a coverage-ignore comment added to source), TI14 (a lower coverage threshold or a wider exclusion in the config), TI16 (a lint or type suppression comment added to a test file) and TI17 (an assertion that always passes) |
| `dependencies`      | `auto`                      | [Dependency safety](checks/dependencies.md) for the packages a change adds or changes: `auto` runs the offline checks D04 (lockfile drift) and D05 (a source outside the npm and PyPI registries); `lookup` also looks each added unscoped package up in `registry.npmjs.org`, `api.npmjs.org` and `pypi.org` (D01 to D03; only the package name is sent); `never` runs nothing. `dependencies.lookup: true` in `.pharn/ci.yml` turns lookups on over `auto`, never over `never`. Any other value fails the step |
| `dependency-allowed-hosts` | none               | Registry hosts your team runs (Artifactory, Nexus, a private PyPI index) whose URLs [D05](checks/dependencies.md) accepts besides the four public ones, comma or newline separated. Each is an exact host name matched case-insensitively (the letters A-Z and a-z, digits, `.` and `-`; no scheme, path, port, user name or wildcard), at most 50, and a URL on it still has to be `https` with no user name, password or port. Neither `.pharn/ci.yml` nor an org policy can add to the list. An entry that is not a host name fails the step |
| `accept-label`      | `pharn/accepted`            | Name of the pull request label a reviewer who is not the PR author applies to sign off `test-integrity: block` findings, at most 50 characters. Never read from `.pharn/ci.yml` or an org policy. See [Accept label](#accept-label) |
| `policy`            | `never`                     | Where the [org policy](policy.md) comes from: `never` uses none, `file:<path>` reads a policy document from the workspace (the pull request can change it, so it can only tighten). Nothing is fetched. Two values of releases up to 0.18.0 are still known: `auto` means `never` and gives a notice, and `required` fails the step ([Removed inputs](#removed-inputs-and-values)). Any other value fails the step |
| `junit-paths`       | none                        | JUnit XML files the test step wrote, as paths or globs (`*`, `**`, `?`) relative to the workspace, newline or comma separated; a path outside the workspace fails the step. Fills the [Flaky](checks/flaky-tests.md) section and `flaky`. Test results change the verdict only through a [task contract](checks/spec.md) that names the test. Not read from `.pharn/ci.yml` |
| `swap-report`       | none                        | The JSON file a test step wrote with `pharn-guard test --swap-check --swap-report <path>` ([swap check](output.md#swap-check): do the pull request's changed tests fail on the base code), relative to the workspace or absolute. Read into `report.json`'s `swapCheck` with a `SWAP_CHECK_RESULT` note; a file that is missing, not a regular file, over 1 MiB or not a valid swap check is a `SWAP_REPORT_UNUSABLE` warning and no `swapCheck`, never a failed step. `proof` is evidence, never a pass by itself. The Action does not run the swap check itself and does not offer its base-only mode. Not read from `.pharn/ci.yml` |
| `spec`              | `off`                       | `on` reads the pull request's [task contract](checks/spec.md): one `pharn-task-contract` block, with the whole contract, in the pull request description. With `junit-paths`, every test a criterion names has to be in the results and have passed (SC02), and every changed path has to be inside the contract's paths (SC03); both warn unless an org policy says otherwise. The report's `spec` and the comment hold the source, the task id, counts, the criterion and test ids of what did not pass, the paths outside the scope and the login of a reviewer who [approved the contract](checks/spec.md#a-reviewers-approval), never the contract's other text. An org policy that sets `spec.signals.SC02`, `spec.signals.SC03` or [P16](policy.md#p16-an-agent-pr-must-carry-a-task-contract) to any level but `off` turns the read on whatever this says. Read on `pull_request` runs and `pr-number` runs. Not read from `.pharn/ci.yml`, and never a file of the repository |
| `comment`           | `true`                      | Post/update one sticky PR comment per workflow and job |
| `fail-on-verdict`   | `true`                      | Fail the step when the verdict is `fail`, whatever made it fail: diff coverage, a test-integrity block, or an org policy violation or error. With `false` the step reports and never gates |
| `fail-on-threshold` | none                        | Deprecated old name of `fail-on-verdict`, still read with a warning when `fail-on-verdict` is not set; ignored (with a warning) when both are |
| `config`            | `.pharn/ci.yml`, may be absent | Config file path; a file named here that does not exist fails the step. A pull request that edits the config is checked with its copy at the merge base; one that adds it is checked with none. One that edits it while its copy at the merge base cannot be read (as on a checkout without the base commit) fails with `CONFIG_BASE_UNREADABLE`; `fetch-depth: 0` on `actions/checkout` lets the base copy be read ([Config](config.md)) |
| `github-token`      | `github.token`              | Token for the comment and diff fallback, and in `pr-number` mode always for reading the pull request, its diff and its file tree; `pull-requests: write` for the comment (`pull-requests: read` is enough for `pr-number` mode without one), may be empty with `comment: false` and a local diff outside `pr-number` mode. On every run that has a pull request (an event payload with one, such as `pull_request` and `pull_request_target`, or `pr-number` mode) it also lists the pull request's commits (`GET /repos/{owner}/{repo}/pulls/{n}/commits`, at most 3 pages) for [agent-PR detection](output.md#agent-prs), which needs `pull-requests: read`; with an empty or under-scoped token the commits cannot be read and every pull request counts as an agent PR. With `test-integrity: block` the [accept label](#accept-label) also reads the pull request and its issue events (`GET /repos/{owner}/{repo}/issues/{issue_number}/events`), which `pull-requests: read` (or `issues: read`) allows; a `push` run first asks which pull request the pushed commit came from (`GET /repos/{owner}/{repo}/commits/{sha}/pulls`, `pull-requests: read`), and a `push` or `merge_group` run reads when that pull request's head was pushed (`GET /repos/{owner}/{repo}/activity` of its head repository, `contents: read`). With `spec: on`, or a policy that sets SC02, SC03 or P16, it reads the pull request for its description and its issue events (`pull-requests: read`) |

| Output          |                                                       |
| --------------- | ----------------------------------------------------- |
| `report-path`   | Path to `report.json` (Report v2)                     |
| `verdict`       | `pass`, `warn` or `fail`                              |
| `diff-coverage` | Diff coverage percent, or empty when not computed     |

## Removed inputs and values

Releases up to 0.18.0 could fetch an org policy and a task contract from the pharn.dev app and upload the run there. The
app is closed and that code is gone:

| Removed | A workflow that still sets it | Instead |
| ------- | ----------------------------- | ------- |
| `upload`, `upload-codeowners`, `app-url` | runs, with one notice that names the inputs; no value fails the step | Remove them. To keep a report, store the file at `report-path` with `actions/upload-artifact` |
| `policy: auto` | runs as with `never`, with a notice | Remove it, or set `file:<path>` |
| `policy: required` | fails the step, also with `fail-on-verdict: false`: the policy it requires cannot be fetched | `file:<path>` for a policy file of the repository, or `never` |
| the output `run-url` | reads an empty string | Link the workflow run |

The job needs no `id-token: write` for Pharn Guard. Remove it unless another step uses it.

## Accept label

In `test-integrity: block` a block-level finding fails the check. A reviewer who is not the PR author can sign it off
by applying the accept label (`pharn/accepted`, or the name in the `accept-label` input) to the pull request. The
Action then downgrades every block finding to `warn`, adds `TEST_INTEGRITY_ACCEPTED` (`info`) and records who accepted
it in `testIntegrity.accepted`; the comment says `Accepted via label ... by @login`. The label also lowers a per-file
`TEST_INTEGRITY_INDEX_UNAVAILABLE` error and a `TEST_INTEGRITY_TEXT_TRUNCATED` error to `warn`, but never the error that
says TI02 and TI05, or TI09, did not run. Diff coverage and every other
check are unaffected, so a run below its threshold still fails.

- **Who counts.** The newest `labeled` event for the label decides. Its actor must be a user account (not a bot or an
  organization) and not the PR author, compared case-insensitively. Otherwise the label is ignored, the blocks stand,
  and `TEST_INTEGRITY_ACCEPT_IGNORED` (`warn`) says why: the author applied it, a non-user account applied it, no
  labeling event was found, or the pull request or its events could not be read. Anything the Action cannot read counts
  as ignored. A login is read as GitHub spells it: a letter or digit, then up to 38 letters, digits or `-`, or an
  Enterprise Managed User login `handle_shortcode` (such as `reviewer_acme`: the handle, one `_` and a shortcode of 3
  to 8 letters or digits, at most 39 characters). An actor whose login is neither is unreadable.
- **Where it is set.** The `accept-label` input in the workflow. `test_integrity.accept_label` in `.pharn/ci.yml` is refused with an error,
  and in a `file:` policy it is not applied (`POLICY_OVERRIDE_IGNORED`), because the change under review can edit
  those files.
- **When it is looked at.** On `pull_request` runs and `pr-number` runs, in `test-integrity: block`, with at least one
  block finding, or one of those two errors, and only when the pull request carries the label. A push run
  (`synchronize`) in `test-integrity: block` looks at the label also with no block finding, only to remove it when it is
  stale; that never changes the report. `merge_group` and `push` runs look at it for the pull request they land (next
  point; after `v0.18.0`). `pull_request_target` and
  `workflow_run` runs without `pr-number` never ask, so a block there stays a block. The CLI has no pull request and no
  labels and never honours the label; `--accept-label` is an unknown option.
- **In a merge queue and on the default branch (after `v0.18.0`).** A `merge_group` or `push` run with a finding the label
  can lower looks for the pull request it lands and applies the same rules to that pull request's label. The run has to
  hold exactly one commit: the event's own, whose first parent is the base of the diff. A queue run takes the number from
  the queue's branch name; a push run asks GitHub which merged pull request has that commit as its merge commit. With
  several pull requests or commits in one run, a direct push of a commit that is no pull request's merge, a shallow checkout or an answer that cannot be read, the
  block stands and the log says `accept label not looked at`. A push run that GitHub lists no merged pull request for asks
  twice more, after 2 s and 5 s, because GitHub may not have listed a merge it just made. These runs only read: a stale
  label is ignored but not removed. No push starts such a run, so for a label that would count it asks GitHub when the
  pull request's head branch came to its head commit (`GET /repos/{owner}/{repo}/activity` of the head repository, the
  newest 100 changes of that branch): a label applied before that push, or in the same second, is stale, and when the
  time cannot be read the label is ignored as unreadable. The report's `meta.prNumber` stays `null`.
- **Triggers.** The label counts on a run that happens after it is applied, so list `labeled` and `unlabeled` next to
  the defaults: `on: pull_request: types: [opened, synchronize, reopened, labeled, unlabeled]`.
- **Token.** `pull-requests: read` (or `issues: read`) reads the label; a push run needs `pull-requests: read` to find the
  pull request; a merge queue or push run needs `contents: read` to read the push time. The workflow's own token can read it for a
  public fork's branch but not for a private fork's, which takes a `github-token` with access to that fork; removing a stale label needs
  `pull-requests: write` or `issues: write`, which the quick start's `pull-requests: write` has. A read-only token, such
  as a fork pull request's, cannot remove it: the label then stays, the removal's outcome is one fixed info line, and
  the step does not fail. A retried 5xx, rate limit or network error first logs the retry line (method, URL and
  GitHub's error message) that every GitHub API call of the Action logs.
- **Not tied to a commit.** The label stops counting after a push: a `synchronize` run counts it only when it was
  applied after the push, a merge queue or push run only when it was applied after the pull request's last push, and a
  force push or a change of the base branch after it makes it stale on every run. The Action removes the stale label
  from the pull request, so a reviewer applies it again for the new commits. See [docs/LIMITS.md](LIMITS.md).

## Runs on the default branch

The quick start also runs on `push` to the default branch, so each merge leaves a run that records what landed.

- **What is compared.** The pushed commit against the branch's previous head, `before` in the push event (the
  `base-ref` default above): all the commits of one push are measured together as one change. In `report.json`,
  `meta.headSha` is the pushed commit and `meta.baseSha` is `before`.
- **No pull request.** A push run posts no comment. It reads a pull request through the GitHub API only in
  `test-integrity: block`, when it has a finding the [accept label](#accept-label) can lower (after `v0.18.0`). The job summary and
  `report.json` carry the report, with `meta.event: push` and `meta.prNumber: null`. A block finding signed off with
  the label on the pull request is a warning here too when the push landed that pull request as one commit; up to
  `v0.18.0`, and for any other push, it blocks again.
- **The step result.** `fail-on-verdict` defaults to `true` on every event, so a `fail` verdict fails a push run
  too: a change that landed past a failing check (an admin merge, a direct push) turns the default branch red. To
  have a push run report only, set `fail-on-verdict: ${{ github.event_name != 'push' }}` on the pharn-guard step: it
  is `false` on `push` and stays `true` on pull requests and merge-queue entries, which keep gating.
- **The cost.** Your tests run once more for each push to the default branch, on top of the pull request's runs.
- **Concurrency.** The quick start's group line, `pharn-guard-${{ github.event.pull_request.number || github.sha }}`,
  groups a pull request's runs by its number and gives every push and merge-queue entry a group of its own (its
  commit SHA), and `cancel-in-progress` is true only for `pull_request`, so a default-branch run is never cancelled
  or replaced by a newer merge. What a push run misses (a first push, a force push, a squash merge) is in
  [docs/LIMITS.md](LIMITS.md#2-when-an-input-is-missing).

## Fork PRs: comment from workflow_run

On a PR from a fork the `pull_request` token is read-only, so Pharn Guard can only write the job
summary. To get the sticky comment on fork PRs without ever running PR code with a write token,
split the work in two workflows. Do not use `pull_request_target` for this: it checks out the base
branch with a write token, and checking out the PR head there would run fork code with that token.

The first workflow runs on `pull_request` with a read-only token, runs your tests and uploads the
coverage file together with the PR number:

```yaml
# .github/workflows/pharn-guard.yml
name: pharn-guard
on: pull_request

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      # ...set up your toolchain and run tests with lcov or Cobertura output, e.g.:
      - run: npx vitest run --coverage --coverage.reporter=lcov
      - uses: pharn-dev/pharn-guard@v0.18.0 # or, better, the tag's full commit SHA
        with:
          coverage-file: coverage/lcov.info
          threshold: 80
          comment: false
      - env:
          PR_NUMBER: ${{ github.event.pull_request.number }}
        run: echo "$PR_NUMBER" > pr-number
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: pharn-guard-input
          path: |
            coverage/lcov.info
            pr-number
```

The second workflow runs on `workflow_run` in the context of your default branch, with a token that
can comment. It downloads the artifact into the runner's temp directory and never executes it:

```yaml
# .github/workflows/pharn-guard-comment.yml
name: pharn-guard comment
on:
  workflow_run:
    workflows: [pharn-guard]
    types: [completed]

permissions:
  contents: read
  pull-requests: write
  actions: read

jobs:
  comment:
    if: github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      # The default branch: your trusted config and .pharn/ci.yml, never the PR.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: pharn-guard-input
          path: ${{ runner.temp }}/pharn-guard-input
          run-id: ${{ github.event.workflow_run.id }}
          github-token: ${{ github.token }}
      # Keep digits only. The artifact is attacker-controlled: never put its text into a script.
      - id: pr
        env:
          PR_FILE: ${{ runner.temp }}/pharn-guard-input/pr-number
        run: echo "number=$(tr -dc '0-9' < "$PR_FILE" | head -c 10)" >> "$GITHUB_OUTPUT"
      - uses: pharn-dev/pharn-guard@v0.18.0 # or, better, the tag's full commit SHA
        with:
          coverage-file: ${{ runner.temp }}/pharn-guard-input/coverage/lcov.info
          pr-number: ${{ steps.pr.outputs.number }}
          head-sha: ${{ github.event.workflow_run.head_sha }}
          fail-on-verdict: false # the first workflow already gates
```

The artifact comes from the fork and is attacker-controlled, so Pharn Guard treats `pr-number` and the
coverage file as untrusted. It checks that `pr-number` is a plain number, reads the PR's base and
head through the GitHub API, and fails the step when `head-sha` (the tested commit, from the trusted
`workflow_run` event) is not the PR's head. The diff and the file list also come from the API; no
PR code is checked out or run. What it cannot check is that the coverage file is what the tests
produced: a fork can upload a coverage file that flatters its own PR. The comment reports what the
`pull_request` run uploaded, and that run's verdict is the gate.

The test text cannot be read in `pr-number` mode, so with `test-integrity: block` a PR that modifies a test file or a
test-runner config fails the check there (`TEST_INTEGRITY_INDEX_UNAVAILABLE`, an error). Use `test-integrity: warn` for
that flow and keep the block gate on the `pull_request` run.
