# Task contract corpus (CORE-478)

24 merged feature pull requests of this repository, each with a task contract written by hand, to measure SC02 (a
criterion's test did not run or did not pass) and SC03 (a changed path outside the contract's scope) on real work.
`node scripts/spec-corpus-run.mjs` reads it. No pull request here carried a contract of its own.

| File | Holds |
| --- | --- |
| `pharn-dev__pharn-guard.json` | The pull requests, newest merge first: number, merge time, the head it was opened with (`openedSha`) and its merge commit (`mergeCommitSha`) |
| `descriptions/<number>.md` | One description per pull request: the `pharn-task-contract` block first, then the line below |

Every description ends in this line:

> Written by hand for the precision corpus (CORE-478). The pull request itself had no task contract.

## The selection rule

The 24 newest merged pull requests whose title type is `feat`, merged before `2026-12-22T12:30:00Z`. Two are left out:
#399 and #372, product renames over 604 and 655 files with no scope to name. Nothing else was picked or dropped.

- `openedSha` is the `head_sha` of the pull request's first CI run, which started within 8 seconds of the opening. For
  #460 the first run came an hour later, so it is the last commit dated before the opening.
- A pull request that cannot run stays, as an `error` row. None is swapped silently. Only if fewer than 20 run is the next
  one added by the same rule (#304, #302, #301, #300, #298), and the write-up says so.

## Two moments

The contract is the one of the opening: its test ids come from a run at `openedSha`. The checks run at `mergeCommitSha`,
against its parent, which is the diff that landed. Test ids from the merge commit would make SC02 compare a run with
itself, and it could never report anything.

## The writing rules

They were committed before any contract.

### Phase 1: criteria and paths, blind

The writer sees the title and the first version of the public description, with file paths masked, and the code at the
base commit (the parent of the merge commit). Never the diff, the current tree or a ticket.

- `task.id` is `pr-<number>`. These are not the tickets' own contracts.
- 2 to 8 criteria, each one behaviour the description promises, in own words. `tests` stays empty in this phase.
- `allowed_paths` has two parts:
  - **The standing list, the same in every contract,** from this repository's own rules (tests, fixtures, docs, changelog,
    committed bundle, the build tool's run records): `packages/*/test/**`, `fixtures/**`, `docs/**`, `CHANGELOG.md`,
    `packages/action/dist/**`, `pharn/**`.
    `pharn/**` was added after the script's builder counted the merged diffs and before any contract was written: eleven
    of the 24 merges also commit run records of the tool that built them under `pharn/features/`, about 230 files, which
    no task names and every such merge carries. The list was not fitted to any other path.
  - **The task's own paths,** found by reading the base commit (`git ls-tree -r --name-only <merge commit>^`, `git show`).
    Name the directory or file that holds the behaviour. Never `**` alone, and nothing wider than
    `packages/<name>/src/**`.
- `protected_paths`: `.github/**` and `.pharn/**`, minus what the description asks to change.

### Phase 2: test ids, after phase 1 is committed

- `node scripts/spec-corpus-run.mjs --ids --pr <n>` prints the tests that passed at the opening head, in the test files
  changed by then.
- For each criterion take **every** listed test that asserts it, in list order, at most 10. A criterion that no test
  proves keeps `[]`. At least one criterion must name a test.
- The writer may now read the test files at the opening head. `tests_declared_by` is `agent`.
- **Phase 2 changes only `tests` and `tests_declared_by`.** The reviewer checks that against the phase 1 commit.

## Who does what

Three AI agents, none of which did another's part, and the session that coordinated them:

| Role | Does | Never |
| --- | --- | --- |
| Contract writer | Criteria and paths, then test ids | Sees a result of the checks before the contracts are committed |
| Script builder | The manifest, these rules, the masked descriptions for the writer, the script and its test | Writes a criterion, a path or a test id of a contract, or fills in a verdict |
| Coordinating session | Adds `pharn/**` to the standing list before any contract, makes the run, corrects one rule of the corpus test that was too strict | Writes a contract or fills in a verdict |
| Signal reviewer | A verdict and a note for every finding | Wrote a contract, the script, SC02 or SC03 |

No independent person reviewed anything. The writer saw a little more than the rules above allow, mostly today's agent
instructions, and the contracts of #463 and #465 are not fully blind:
[what the contract writer saw](../../docs/precision/core-478/SC02-SC03.md#what-the-contract-writer-saw-that-it-should-not-have).

## Limits

- 24 pull requests cannot show a rate under 1 %: one is already 4.2 %, and with none the true rate can still be about 12 %
  (95 % bound).
- The contracts are written by hand after the work, from descriptions that were written after the work too. They do not
  stand for contracts a tool writes before it.
- Every contract allows tests, fixtures, docs, the changelog, the built bundle and the build tool's run records, so SC03
  says nothing about those.
- All 24 were merged. What the checks catch is pinned by the fixtures in `fixtures/task-contract/`, not here.
- #463 and #465 built the checks that are measured. They stay in, because the rule chose them.
- One repository, one author, one test runner, three weeks.
