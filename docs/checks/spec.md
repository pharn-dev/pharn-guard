# Task contract (Spec)

A task contract says what a pull request was asked to do: the task, its acceptance criteria with the tests that prove
them, and the paths the change may and may not touch. Pharn Guard can read one, name it in the report and check that
**every test a criterion names ran and passed** ([SC02](#sc02-the-tests-of-the-criteria)). The paths are not compared with the
diff in this version. It is off by default.

## Turn it on

- **Action:** `spec: on` in the workflow. `.pharn/ci.yml` has no key for it, so a pull request cannot turn it on or off
  there.
- **CLI:** `pharn-guard check --task-contract <path>` names a file that holds the contract's JSON.
- **Org policy:** `spec.signals.SC02` at any level but `off` makes the Action read the contract whatever `spec` says, because a pull
  request can edit the workflow.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, edited] # edited: a changed description starts a run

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

**The level.** SC02 warns by default. The [org policy](../policy.md) sets it, and nothing else does:

```json
{ "version": 1, "spec": { "signals": { "SC02": "block" } } }
```

| Contract from | `block` in the policy |
| ------------- | --------------------- |
| `app` | Fails the check. When a criterion names a test, so does a run without usable JUnit results, or with some that were not read: a pull request can take them out of the workflow |
| `description`, `file` | Warns: the contract is the author's or the caller's own statement. The report says that the block was not applied |

Under an app policy's `block` a description that cannot be read fails the check too, because a pull request can take that
permission away. When pharn.dev gives no usable answer to the request, though, or does not know the id, no contract of the app is
in use and the run only warns; an outage of pharn.dev does not fail your pull requests. An app policy may also set `info` or `off`. A `file:` policy can only raise the level, and pharn.dev is not
asked under one, so there SC02 always warns. The accept label does not lift SC02.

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
- A block that breaks a rule gives one `TASK_CONTRACT_UNUSABLE` warning and no contract, never a failed step.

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
number of criteria, tests and paths, then SC02's outcome in `testResults` and its findings in `signals` (at most 200; the
comment's Spec section lists 20). A finding holds the ids of the criterion and the test, which the contract's author wrote;
the upload redacts them like every other text. No criterion's text and no path of the contract is in the report, the comment,
the summary or the upload, and no criterion or test id is in the log or in a message's text. A message about a broken block
names the position of the first bad field, such as `criteria[3].tests[0]`, and never its text.

## What it does not prove

- **A test that passes proves the test, not the sentence of its criterion.** Whether the test checks what the criterion says
  is for a reviewer.
- **The JUnit file is written by the pull request's own test run,** like the coverage file. Pharn Guard trusts both.
- The paths are not compared with the diff yet: a change outside `allowed_paths` gets the same result.
- **Leaving the contract out avoids SC02,** also a `block`: without a block that names the task there is nothing to check.
- **The task id is the author's claim.** It can be left out, invented, or be the id of another task of the same repository.
  `app` means the contract is pharn.dev's, not that it is this pull request's.
- A contract in the description is the author's own statement, and the author can change it at any time.

More in [docs/LIMITS.md](../LIMITS.md#task-contract).
