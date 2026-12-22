# Task contract (Spec)

A task contract says what a pull request was asked to do: the task, its acceptance criteria with the tests that prove
them, and the paths the change may and may not touch. Pharn Guard can read one, name it in the report and check that
**every test a criterion names ran and passed** ([SC02](#sc02-the-tests-of-the-criteria)) and that **the change stays inside
its paths** ([SC03](#sc03-the-changed-paths)). It is off by default.

## Turn it on

- **Action:** `spec: on` in the workflow. `.pharn/ci.yml` has no key for it, so a pull request cannot turn it on or off
  there.
- **CLI:** `pharn-guard check --task-contract <path>` names a file that holds the contract's JSON.
- **Org policy:** `spec.signals.SC02`, `spec.signals.SC03` or rule [P16](../policy.md#p16-an-agent-pr-must-carry-a-task-contract)
  (`agents.task_contract` or `policy.rules.P16`) at any level but `off` makes the Action read the contract whatever `spec` says,
  because a pull request can edit the workflow. P16 asks every agent pull request to carry one.

```yaml
on:
  pull_request:
    # edited: a changed description starts a run; labeled and unlabeled: so does a reviewer's approval
    types: [opened, synchronize, reopened, edited, labeled, unlabeled]

permissions:
  contents: read
  pull-requests: write # read is enough without the comment
  id-token: write # only to ask pharn.dev for a task that started there

# in the job's steps
- uses: pharn-dev/pharn-guard@<tag or commit SHA>
  if: ${{ !cancelled() }} # also after a failed test step, or a failed test is never compared
  with:
    spec: "on"
    junit-paths: reports/junit.xml # the JUnit XML your test step writes
```

The Action reads the description on a `pull_request` run and on a run with the `pr-number` input. Any other run (`push`,
`merge_group`, `pull_request_target`) reads nothing, and the comment or summary says "Not checked". The description comes
from the GitHub API at the time of the run, so a re-run sees an edit. An edit alone starts no run without `edited` in the
workflow's `types`.

## Where the contract comes from

| `spec.source` | What it is |
| ------------- | ---------- |
| `app` | pharn.dev's own contract for the task the description names |
| `description` | The block in the pull request description. It is the author's own statement |
| `file` | The file the CLI's caller names. It is the caller's own statement |
| `none` | No contract is in use; `spec.reason` says why |

Pharn Guard never looks for a contract in the repository. A committed file that holds one is not read.

**pharn.dev's answer wins.** Every block names a task id. When the job has an OIDC token and `policy` is `auto` or
`required`, the Action asks pharn.dev for that id, also when the block holds a whole contract. If the app has a contract for
it in this repository, that one is used and the rest of the block is ignored, so the description cannot widen it. The
request sends the token, the repository name and the task id, and nothing else. Otherwise a whole contract is used as it
stands, and the comment says why it is not the app's; a block with only an id gives no contract and one warning.

## SC02: the tests of the criteria

Every test a criterion names has to be in the JUnit results of this run (`junit-paths`, or `--junit` in the CLI) and to have
passed. Tests are compared by their exact [id](flaky-tests.md); nothing is normalised, so take the ids from the JUnit file of
your own test run. Each test that does not hold gives one SC02 finding with the criterion's id, the test's id and a result:

| Result | Meaning |
| ------ | ------- |
| `missing` | No test with this id is in the results: it was renamed, removed, not run, or ran in another job |
| `failed` | It failed or ended in an error. When the results hold the id more than once, every one has to pass |
| `skipped` | It was skipped, or it is a `todo`, which never runs. Some reporters (jest-junit) write a `todo` like a pass, so the JS/TS test files the change touches are read for it, also with `test-integrity: off`. That needs a checkout that holds the base (`fetch-depth: 0`) |
| `quarantined` | It is on the org's quarantine list, so its result proves nothing, a pass included |

**Not checked is said, never silent.** When results were left out (a refused file, a cap) and no named test failed in the rest,
the same note says that a pass is not certain. A file that is XML of another kind, a coverage report say, or that the
repository tracks holds no result of this run, so it does not count as left out. Without JUnit paths, without one usable JUnit file, or when no criterion names a test,
one `TASK_CONTRACT_TESTS_NOT_CHECKED` note says why. A criterion that names no test beside others that do is counted in the
comment.

**A committed JUnit file does not count.** The results have to come from this run, so a pass in a file the repository
tracks, or in a submodule, proves nothing, and the comment says so. A failure or a skip in one counts, since your run may have
written over it. The Flaky section still shows the file. Write the JUnit file to a path git ignores.

## SC03: the changed paths

Every path the change touches is compared with the contract's `allowed_paths` and `protected_paths`. A path outside gives one
SC03 finding with the path and a rule:

| Rule | Meaning |
| ---- | ------- |
| `protected` | A glob of `protected_paths` matches it, whatever its name and whether or not an allowed one does too |
| `outside-allowed` | The contract has `allowed_paths` and none matches it. Without that list every path that is not protected is fine |

- **Only the path counts,** not what was done to the file: an edit, a new file, a deletion, a mode change and a submodule are
  alike. A rename is judged by both of its paths, so moving a file out of the scope or into it is a finding. A path is one
  finding, however often the diff names it.
- **Lockfiles and generated files outside the allowed paths are no finding,** unless they are protected: the files policy
  rule [P14](../policy.md) leaves out (`pnpm-lock.yaml` and the like, `__snapshots__/`, `*.snap`, `*.generated.*`). The
  comment and the report count them. A protected path is always a finding, because a name proves nothing: GitHub runs
  `.github/workflows/x.generated.yml` like any other workflow. `coverage.exclude` hides nothing here, because a pull request
  can widen it.
- **Both lists come from the same document,** the one `spec.source` names. A list in a file of the repository is never read.
- **Not checked is said, never silent.** A contract with neither list gives one `TASK_CONTRACT_SCOPE_NOT_CHECKED` note, and so
  does a run without a diff.

## The level

SC02 and SC03 warn by default. On 24 merged pull requests of this repository, with contracts written by hand, SC02 gave a
false signal in 4 and SC03 in 9, so neither ships at `block`
([the measurement](../PRECISION.md#4-task-contract-checks-on-this-repositorys-pull-requests-core-478-2026-12-22)).
The [org policy](../policy.md) sets each one, and nothing else does:

```json
{ "version": 1, "spec": { "signals": { "SC02": "block", "SC03": "block" } } }
```

| Contract from | `block` in the policy |
| ------------- | --------------------- |
| `app` | Fails the check |
| `description`, approved by a reviewer ([below](#a-reviewers-approval)) | Fails the check |
| `description` without an approval that stands | Warns: the contract is the author's own statement. The report says that the block was not applied |
| `file` | Warns: it is the caller's own statement, and the CLI knows no reviewer |

Where a `block` applies, a run that cannot tell fails too, because a pull request can take the evidence away: for SC02 a run
without usable JUnit results, or with some that were not read, when a criterion names a test; for SC03 a run without a diff,
when the contract has path lists. A description that cannot be read fails under any policy's `block`.

When pharn.dev gives no usable answer to the request, though, or does not know the id, no contract of the app is
in use; an outage of pharn.dev does not fail your pull requests, but for an agent's that names only an id under P16 at `block`. An app policy may also set `info` or `off`. A `file:` policy can
only raise a level. pharn.dev is not asked under one, so there a `block` applies only to a contract a reviewer approved. The
accept label lifts neither SC02 nor SC03.

## A reviewer's approval

A contract in the description is the author's own statement until a reviewer reads it and applies the label
**`pharn/contract-approved`** to the pull request. Then an org policy's `block` applies to it, for SC02 and SC03 alike. Create the
label once in the repository. The name is fixed: no setting changes it, and `accept-label` refuses it, so that approving
a contract never signs off test-integrity findings.

**Who counts.** A user account that is not the pull request's author. The author's own label and a bot's do not count
(`TASK_CONTRACT_APPROVAL_IGNORED`, a note). When one of them applied it, a reviewer removes the label first and then applies it
again: GitHub records no event when a label that is already there is applied. Pharn Guard reads the pull request's labeling
events, not whether the label is there now: neither the author nor a bot can end a reviewer's approval by removing the label.

**What ends it.** A reviewer who removes the label. A push does not: the approval is of the contract, not of the code. An edit of
the description does not either, as long as the contract stays the same: the same task id, criteria (ids, texts and
tests) and path lists. The order of a list does not count, nor do `unassigned_tests`, `tests_declared_by` and `task.sha256`.

**When it cannot be used.** One `TASK_CONTRACT_APPROVAL_UNUSABLE` message, a warning, or an error when the policy sets SC02 or SC03 to
`block`:

| `spec.approval.reason` | Meaning |
| ---------------------- | ------- |
| `changed` | The contract the reviewer approved was edited, exchanged for another task's or deleted. Also when pharn.dev's contract is in use |
| `no-contract` | The description held no usable contract when the label was applied |
| `unreadable` | The labeling events or the earlier versions of the description could not be read, or do not tell. GitHub keeps the first and the 99 newest versions, and a version can be deleted; more than 1,000 events are not read |

To clear it, a reviewer reads the contract as it is now, removes the label and applies it again, or only removes it to take the
approval back. That does not help a pull request with more than 1,000 issue events: no label can be read there any more
([limits](../LIMITS.md#what-a-contract-approval-misses)). A run starts by itself only with `labeled` and `unlabeled` in the workflow's `types`.

**An approval only makes the check stricter.** It can turn a warning into an error or add one, never the reverse. A forged or
mistaken one gains an author nothing.

It needs `pull-requests: read`: one read of the issue events on every run that reads the description, and one GraphQL query for the
description's versions, only when a user ever used the label. The versions are held in memory and never logged or reported.

## The block

One fenced code block in the description, whose opening line is three backticks and `pharn-task-contract`. A person, an
agent or a tool can write it:

````markdown
```pharn-task-contract
{
  "schema": "task-contract.v1",
  "task": { "id": "CORE-1234" },
  "criteria": [
    {
      "id": "AC1",
      "text": "An expired token gives 401.",
      "tests": ["src/auth.test.ts::auth > rejects an expired token"]
    }
  ],
  "tests_declared_by": "agent",
  "allowed_paths": ["src/auth/**", "src/auth.test.ts"],
  "protected_paths": [".github/**"]
}
```
````

For a task that started on pharn.dev, the id is enough:

````markdown
```pharn-task-contract
{ "schema": "task-contract.v1", "task": { "id": "tsk_8f2c1a" } }
```
````

**Put the block first in the description.** A reviewer has to be able to see what is read, so a block is refused when the
text above it could fold it, hide it or change what it is, and also when Pharn Guard cannot tell. Nothing above the first
line can do that. Pharn Guard does not render Markdown. Further down, it lets these stand above a block:

- text, lists, quotes, tables and code blocks, and code spans that hold no HTML tag;
- HTML comments that are whole on their line, or start at the first column;
- HTML blocks whose lines start at the first column (`<details>`, `<p>`, `<table>` and the like) with every element
  closed again in order, up to the block;
- inline tags such as `<b>` and `<kbd>` that are closed again, on the same line or in the same kind of plain text, and
  words such as `Promise<string>` that are no element.

It refuses a block under anything else that could be HTML, such as an indented `</details>`, one after other text on its
line, a tag cut off at the end of a line, or a code block with HTML or JSX in a list. A `<details>` in backticks is fine
unless the paragraph also holds other HTML, a `|`, or a `$` or a backslash outside backticks. More than about 50 tags,
100 open emphases or 15 nested lists above the block are refused too, because GitHub drops what follows very deep nesting.

The rest of the rules:

- The opening line starts at the first column, in this letter case, with nothing after it but spaces. The next line that is
  only three backticks closes the block. Tildes, more backticks, an indent, another info string, or a block shown inside
  another code fence are not a block.
- Not in a list or a quote. A block that stands in one is refused, with the warning below.
- One block. With two or more, none is used, and also when something that looks like one stands beside it, because a reviewer
  could not tell which one counts: one of the forms above (an indented one, say), or other text with `"task-contract.v1"` in
  it, also when characters that do not show break it up.
- At most 32 KiB of UTF-8 between the fences. No `\u` escape, no blank line, no run of more than 40 characters of white space,
  and no invisible character.
- A block that breaks a rule gives one `TASK_CONTRACT_UNUSABLE` warning and no contract. It fails the step only when the org policy's P16
  blocks the pull request for having no contract; then it is an error.

## The fields

The schema is [`schema/task-contract.v1.json`](../../schema/task-contract.v1.json). Every object is closed: an unknown key
anywhere is refused, and so is a key given twice.

| Field | Rule |
| ----- | ---- |
| `schema` | Always `task-contract.v1` |
| `task.id` | 1 to 64 of `A-Z a-z 0-9 _ -`. Compared, never parsed |
| `task.sha256` | Optional: the sha256 of the task's text, in lowercase hex. Compared with nothing |
| `criteria` | 0 to 50, with distinct ids. An empty list says the task named none |
| `criteria[].id` | As `task.id` |
| `criteria[].text` | 1 to 500 characters |
| `criteria[].tests` | 0 to 50 distinct test ids. One test may prove several criteria |
| `unassigned_tests` | Optional, 0 to 200 distinct test ids: tests the change adds that no criterion names |
| `tests_declared_by` | `agent` or `person`: who said which test proves which criterion. Required when a criterion has a test |
| `allowed_paths` | Optional, 1 to 100 distinct globs: the only paths the change may touch |
| `protected_paths` | Optional, 1 to 100 distinct globs: paths it must not touch. A path in both lists is protected |

- A document with `criteria` is a whole contract. One with only `schema`, `task` and only `id` in `task` names a task on
  pharn.dev. Nothing else is valid.
- **Lengths** are in UTF-16 code units. No string holds a control, invisible or bidirectional character. That includes the
  variation selector in some emoji (`U+FE0F`).
- **A test id** is spelled as Pharn Guard writes it from JUnit results ([`flaky`](../output.md)): most often
  `<classname>::<name>`, at most 500 characters, with single spaces. Another spelling is refused, never corrected.
- **A glob** is one of [`coverage.exclude`](../config.md): `*`, `**` and `?`, against the whole path from the repository
  root, at most 256 characters, with no leading `./`. `[` and `]` are refused, so write a route file with `?`:
  `app/?id?/page.tsx`.

The CLI's file is the bare JSON of a whole contract under the same field rules, at most 32 KiB, and no symbolic link. The
CLI makes no network call, so a file with only an id gives no contract and one warning.

## What the report says

The report's `spec` ([Report v2](../output.md#task-contract)) holds the source, the task id, what pharn.dev said, and the
number of criteria, tests and paths, then SC02's outcome in `testResults`, SC03's in `scope`, what became of an approval in
`approval`, and the findings in `signals` (at most 200 together; the comment's Spec section lists 20 of each). An SC02 finding
holds the ids of the criterion and the test, which the contract's author wrote, and an SC03 finding a path of the change;
the upload redacts them like every other text. `approval` and the comment name the reviewer, in a code span, so nobody is
notified. No criterion's text and no glob of the contract is in the report, the comment,
the summary or the upload, and no criterion, test id, changed path or login is in the log or in the text of these messages. A message about a broken block
names the position of the first bad field, such as `criteria[3].tests[0]`, and never its text.

## What it does not prove

- **A test that passes proves the test, not the sentence of its criterion.** Whether the test checks what the criterion says
  is for a reviewer.
- **The JUnit file is written by the pull request's own test run,** like the coverage file. Pharn Guard trusts both.
- **A path inside the scope says nothing about the change to it,** and a wide glob (`**`) allows everything.
- **Leaving the contract out avoids SC02 and SC03,** also a `block`: without a block that names the task there is nothing to
  check, unless the org policy sets [P16](../policy.md#p16-an-agent-pr-must-carry-a-task-contract), which asks an agent pull request for one.
- **The task id is the author's claim.** It can be left out, invented, or be the id of another task of the same repository.
  `app` means the contract is pharn.dev's, not that it is this pull request's.
- A contract in the description is the author's own statement, and the author can change it at any time. Once a reviewer approved
  it, a change is reported.

More in [docs/LIMITS.md](../LIMITS.md#task-contract).
