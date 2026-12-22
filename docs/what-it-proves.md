# What it proves, and what it does not

**Measured:** which added lines the coverage report marks as executed, compared exactly against an
inclusive threshold (79.995% fails at 80); which known agent setup files are tracked in git.

**Not measured**, stated plainly (full list in [`docs/LIMITS.md`](LIMITS.md)):

- **Coverage is not test quality.** A covered line was executed; nothing says a test asserted
  anything about it.
- **Only added lines count.** A change that deletes the tests for code it leaves in place does not
  lower diff coverage.
- **Files missing from the coverage report are invisible.** Configure your coverage tool to include
  all source files if untested files should count.
- **The inventory is not a review.** Pharn Guard lists agent setup files (the inventory reads none of them); check A7 reads only the
  machine-readable kinds, for committed secrets (never the Markdown kinds), and policy mode reads the agent settings and
  MCP files for the org policy rules; no file is reviewed for
  what it tells an agent. Under an org policy, P07 reads the inline code and shell blocks of the instruction files for
  package manager and test runner commands and nothing else of them. On every run with a diff, the
  [stale-instruction check](checks/stale-instructions.md) reads their inline code, shell blocks, link targets and `@`
  imports for commands and paths, and nothing else of them. Their contents stay in the job: never printed, never
  written, never sent, except the paths, line numbers and the commands or paths the stale-instruction findings name.
  The inventory is
  informational (`NO_AGENT_SETUP_FILES` is `info`) unless `require-agent-setup` or `setup.require`
  is on, which makes it an `error` and the verdict `fail`. An expected tool counts as present when
  any setup kind it reads exists (`AGENTS.md` covers several tools).
- **The setup requirement and expectations come from the repository's config.** A PR that edits `.pharn/ci.yml` is
  checked with its copy at the merge base, so it cannot switch `setup.require` off or drop tools from `setup.expect` for
  itself; the edit applies after merge, so protect the file with CODEOWNERS. The `require-agent-setup: true` and
  `expect-agent-setup` inputs in the workflow are the stronger settings: the config cannot turn the one off or drop
  tools from the other.
- **Test integrity catches accidental and lazy weakening and makes tampering visible.** It reads the diff and the
  test and config files the change touches, never runs a test, and judges assertions from fixed tables. It does not
  stop an author who sets out to get a green check: a conditional skip alias, a test moved where the runner no longer
  collects it, a mock in a setup file, a pytest collection hook and a weakening past the 4000-character body cap pass
  it, and an early `return` at the top of a test warns (TI06). That one, a weaker matcher and a mocked module under test
  warn by default and fail the check only when a policy raises them; an edited expected value (TI07) and an
  always-true assertion (TI17) fail it in mode `block` and warn in mode `warn`, and so does an assertion moved under
  `if (false)` (TI06)
  ([Test integrity](checks/test-integrity.md),
  [`docs/LIMITS.md`](LIMITS.md#what-test-integrity-does-not-catch)).
- **Pharn Guard trusts the coverage file.** The PR's own tests write it in the same job; a PR that
  alters its test setup can produce a favorable one.
- **It trusts the JUnit file the same way.** [SC02](checks/spec.md#sc02-the-tests-of-the-criteria) says that the tests a task
  contract names are in that file and passed. It does not say that a test checks what its criterion says.
- **Exclusions come from the workflow and the merge base's config.** A PR's edit to `coverage.exclude` applies after
  merge, but the `exclude` input lives in the workflow file the PR can edit ([Excluding files](config.md#excluding-files)).
- **P11 guards paths, not authors.** It sees only agent PRs that identify themselves (by author, commits, trailers or
  labels) and matches paths, not content: an agent PR that does not identify itself is judged as a person's.
- **P13 compares structure, not behaviour.** It sees only agent PRs that identify themselves, and only the four kinds
  of file it names: a power widened through a script a hook calls, untracked or user-level settings, or a reusable
  workflow in another repository is outside it ([`docs/LIMITS.md`](LIMITS.md)).
- **P14 caps one pull request, not the work.** It counts diff lines, not how hard a change is to review, and an agent
  can split one change across many pull requests; like P11, it sees only agent PRs that identify themselves.
- **P16 asks for a task contract, not for a good one.** It sees only agent PRs that identify themselves, and an agent can write the
  contract itself, with no criteria, or name another task. A pull request whose commits cannot be read also counts as an
  agent's, so a person's pull request can be asked for one.
- **The prompt-injection scan reads text, not meaning.** It finds hidden characters, known phrases, hidden Markdown,
  blobs and vendored instruction files in the lines a change adds; a reworded instruction, one split across lines, one
  in an image or an encoding it does not decode, or one already in the repository passes it
  ([`docs/LIMITS.md`](LIMITS.md#prompt-injection-scan)).

## A model's review is advice

Pharn Guard decides with no model. The Action and the CLI call none, and every verdict comes from fixed rules. A model's
review of a pull request is advice: Pharn Guard reads no review into its report, and none changes the verdict or the exit
code. Pharn Guard never makes one a required check, and no input, `.pharn/ci.yml` key or org policy setting does.

- **Your own reviewer runs beside the check.** CodeRabbit or any other reviewer posts its own comments, and a person weighs
  them. Pharn Guard needs no setting for it and takes nothing from its comments, reviews or checks.
- **What GitHub requires before a merge is your repository's setting.** You can require another reviewer's check or
  approval, and a model can then hold back a merge. That is the reviewer's result, not Pharn Guard's.
- **What a reviewer changes is part of the pull request.** A suggestion you commit is measured like any other change. Label
  names go into the Action's report, whoever added them, and `agent` or `ai-generated` among them makes the pull request an
  [agent PR](output.md#agent-prs). A commit can do that too, such as a bot's, or one that names a known agent as co-author,
  as GitHub does when you commit its suggestion. Being an agent PR changes the verdict only under an
  [org policy](policy.md).
- **So is the description.** When a run reads the [task contract](checks/spec.md) (off by default) and pharn.dev gives none
  for the task, the one in the description is read as it stands, whoever edited it. Once a reviewer has approved it, an
  edit that changes or removes it fails the check if an org policy sets SC02 or SC03 to `block`.
- **A person's sign-off does change the outcome.** A reviewer who is not the author can lower test-integrity blocks with the
  [accept label](action.md#accept-label), or [approve a task contract](checks/spec.md#a-reviewers-approval) so that an org
  policy's `block` applies to it. A bot's label counts for neither, but a bot that removes the accept label ends that
  sign-off, even if it adds the label again. A bot cannot end a contract's approval that way. Pharn Guard sees an account,
  not who is behind it: a model that works through a person's account counts as that person
  ([`docs/LIMITS.md`](LIMITS.md#what-the-accept-label-misses)).

## Policy mode: agent instruction files

Under an org policy with P07 in effect (`policy: auto`, `required` or `file:<path>`, and the CLI's `--policy-file`),
Pharn Guard reads the committed text of the agent instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`,
`.claude/rules`, `.github/copilot-instructions.md` and the other instruction kinds of the inventory) in directories that
hold at least two of them. It reads them at `HEAD` (`git cat-file`), never the working tree and never a file a symlink
points to, with the same caps as A7: 200 files, 512 KiB each, 16 MiB in all. P07 reads nothing without such a policy
(the [stale-instruction check](checks/stale-instructions.md) reads the same files, in a read of its own, for commands and
paths).

P07 takes only the package managers (`npm`, `pnpm`, `yarn`, `bun`) and the test runners (`vitest`, `jest`) that a file names in an
inline code span or a shell block, and reports when two files of one directory name different ones. It does not compare
`AGENTS.md` with the `AGENTS.override.md` beside it: Codex reads the override in its place, and no other tool reads the
override, so the two are never read together. Nothing it reads is
uploaded or printed: the report holds the rule id, the path, the line number and the tools as fixed words. P07 is a
heuristic at `warn`: prose is never read, and what it misses is in [`docs/LIMITS.md`](LIMITS.md). The Action reads
the files only when its checkout is the head under review: a diff from the local checkout, or a run with no diff to
measure because the base is `HEAD` or there is none. PR-number mode and a compare-API diff read nothing.
