# Agent loops

If you run your own agent loop, `pharn-guard check` can decide when it stops: run the agent, commit, run the tests, run
the check, and repeat until the check exits `0`. A fixed rule decides, not a model.

[pharn-loop](https://github.com/pharn-dev/pharn-loop) (planned; not yet released) is the full version of the same idea.
The script below is the short one.

It is a stop condition, not a sandbox. Keep the Pharn Guard check on the pull request.

## The script

This is [`examples/loop/pharn-guard-loop.sh`](../examples/loop/pharn-guard-loop.sh). CI runs that file against a small
repository with a stand-in agent, and a test holds this copy equal to it.

<!-- loop-example:start -->
```sh
#!/bin/sh
# Repeats a coding agent until `pharn-guard check` passes. docs/loops.md in pharn-dev/pharn-guard explains it.
#
# AGENT_CMD        required: the command that changes the code. The file "$FEEDBACK_FILE" is empty on the first turn;
#                  after that it says what was wrong: the output of the tests, the JSON report of pharn-guard, or one
#                  sentence when nothing was committed
# TEST_CMD         the command that runs the tests and writes COVERAGE_FILE
# COVERAGE_FILE    the lcov or Cobertura file, relative to the repository root
# THRESHOLD        the diff coverage that passes, in percent; a higher one in .pharn/ci.yml wins
# MAX_TURNS        how many turns the agent gets
# PHARN_GUARD_CMD  the pharn-guard command
#
# Exit codes: 0 the check passed, 1 no turn passed, 2 the loop or pharn-guard could not run.
set -u

TEST_CMD=${TEST_CMD:-npx vitest run --coverage --coverage.reporter=lcov}
COVERAGE_FILE=${COVERAGE_FILE:-coverage/lcov.info}
THRESHOLD=${THRESHOLD:-80}
MAX_TURNS=${MAX_TURNS:-5}
PHARN_GUARD_CMD=${PHARN_GUARD_CMD:-npx --yes pharn-guard@0.18.0}

say() {
  echo "pharn-guard-loop: $1" >&2
}

stop() {
  say "$2"
  exit "$1"
}

main() {
  [ -n "${AGENT_CMD:-}" ] || stop 2 "set AGENT_CMD to the command that runs your agent"
  root=$(git rev-parse --show-toplevel) && cd "$root" || stop 2 "run this inside a git repository"
  # A commit id, read once, before the agent runs. The agent could move a branch; it cannot change this value.
  base=$(git rev-parse --verify HEAD) || stop 2 "the repository has no commit to start from"
  [ -z "$(git status --porcelain)" ] || stop 2 "commit or stash your changes first: every turn commits all it finds"
  # Outside the repository, so that no commit picks it up.
  FEEDBACK_FILE=$(mktemp "${TMPDIR:-/tmp}/pharn-guard-loop.XXXXXX") || stop 2 "could not create a temporary file"
  export FEEDBACK_FILE

  turn=0
  while [ "$turn" -lt "$MAX_TURNS" ]; do
    turn=$((turn + 1))
    say "turn $turn of $MAX_TURNS"
    sh -c "$AGENT_CMD" || say "the agent exited with $?"

    # Commit every turn: pharn-guard judges commits, never the working tree. The coverage file goes first, so that
    # only the test run below can write the one that is judged.
    rm -f "$COVERAGE_FILE"
    git add -A || stop 2 "git add failed"
    git diff --cached --quiet || git commit -q -m "agent turn $turn" || stop 2 "git commit failed"
    if [ "$(git rev-parse HEAD)" = "$base" ]; then
      echo "Nothing was committed since the loop started, so there is no change to check." >"$FEEDBACK_FILE"
      continue
    fi

    # The loop runs the tests, not the agent. pharn-guard does not know whether they passed, so the loop looks.
    if ! { echo "The tests failed. Their output:" && sh -c "$TEST_CMD"; } >"$FEEDBACK_FILE" 2>&1; then
      continue
    fi

    # What the check compares with must still be there: the start commit in the history of HEAD, and the committed
    # .pharn/ci.yml. pharn-guard reads that file from the working tree when the commits do not change it.
    git merge-base --is-ancestor "$base" HEAD || stop 2 "HEAD no longer contains the start commit $base"
    if [ -e .pharn/ci.yml ] || git cat-file -e HEAD:.pharn/ci.yml 2>/dev/null; then
      git cat-file blob HEAD:.pharn/ci.yml 2>/dev/null | cmp -s - .pharn/ci.yml 2>/dev/null ||
        stop 2 ".pharn/ci.yml in the working tree is not the committed one"
    fi

    # PHARN_GUARD_CMD is not quoted, so that it can hold a command with arguments.
    $PHARN_GUARD_CMD check --base "$base" --coverage "$COVERAGE_FILE" --threshold "$THRESHOLD" \
      --test-integrity block --format json >"$FEEDBACK_FILE"
    code=$?
    # No report means that pharn-guard did not run, whatever the exit code: npx can exit 1 by itself.
    [ -s "$FEEDBACK_FILE" ] || code=2
    case $code in
      0) stop 0 "passed on turn $turn; the report, with its warnings, is in $FEEDBACK_FILE" ;;
      1) ;; # Findings. The report is the feedback of the next turn.
      *) stop 2 "pharn-guard could not check the change" ;;
    esac
  done
  stop 1 "no turn passed; what was wrong last is in $FEEDBACK_FILE"
}

# The shell has read all of main before the agent runs, so an agent that edits this file does not change this run.
main
```
<!-- loop-example:end -->

## Run it

Save the script outside your repository, start from a clean tree on a branch of its own, and tell the agent about the
feedback file:

```sh
AGENT_CMD='your-agent "Do the task in TASK.md. If $FEEDBACK_FILE is not empty, first fix what it says."' \
  sh ~/pharn-guard-loop.sh
```

- Keep the single quotes: the loop sets `$FEEDBACK_FILE`, so your shell must not fill it in.
- Commit `TASK.md` first, and put your coverage directory in `.gitignore`. The script refuses to start on a tree with
  uncommitted files, and every turn commits everything git does not ignore.
- If a commit hook refuses the commit, the loop stops with `2`.
- The default `PHARN_GUARD_CMD` fetches the package from npm and needs Node 24 or later ([CLI](cli.md)).

## Keep these when you change it

- **Commit every turn.** `check` compares commits (`<base>...HEAD`). An edit that is not committed is not in the diff,
  so without a commit the check judges an older state, or nothing.
- **Pass `--base`, as a commit id you read before the agent runs.** There are two reasons:
  - With `--base`, a change that commits an edit to `.pharn/ci.yml` is checked with the copy at the merge base, so the
    agent cannot exclude its own files or lower the threshold for itself ([Config](config.md)). Without `--base` the CLI
    reads the copy in the working tree. It also reads that copy when no commit touches the file, for example because git
    ignores it, so the script stops when the file is not the committed one.
  - The agent can move a branch, and the diff shrinks with it. It cannot move a commit id.
- **Let the loop run the tests.** Pharn Guard trusts the coverage file, and it does not know whether the tests passed.
  The script deletes the old file, runs the tests itself and goes on only when they pass.
- **Stop on exit `2`, and cap the turns.** `2` means that nothing was judged, so there is no finding for the agent to
  fix.

## Exit codes

| `pharn-guard check` | Meaning | The script |
| --- | --- | --- |
| `0` | pass or warn | stops with `0` |
| `1` | fail | gives the report to the agent and takes the next turn; after the last turn it exits `1` |
| `2` | usage or runtime error, no report | stops with `2` |

When nothing was committed, the base is `HEAD` and the report says `DIFF_UNAVAILABLE`. That is an error, exit `1`, with
a threshold or with `--test-integrity block`. With neither, in the flags or in `.pharn/ci.yml`, it is only a warning, so
a loop without them passes an agent that did nothing. The script checks for this case itself.

## What the agent reads

`--format json` writes the report to stdout and nothing else. Log lines and errors go to stderr. The script saves stdout
to a file and gives the agent its path, so it needs no `jq`.

Every message can carry a `fix`:

```json
{
  "level": "error",
  "code": "DIFF_COVERAGE_BELOW_THRESHOLD",
  "text": "Diff coverage 0% is below the threshold of 80%.",
  "fix": {
    "kind": "add-test",
    "hint": "Add tests that run the changed lines listed in the report."
  }
}
```

- The lines are in `diffCoverage.files[].uncoveredLines`. Test-integrity findings are in `testIntegrity.signals`, each
  with its place in `fix.target` ([Fix hints](output.md#fix-hints)).
- `request-review` asks for a person, and `none` names a problem that no code change fixes. The CLI knows no accept
  label, so a finding that needs a sign-off stays exit `1` until the turns run out. Look at it yourself.
- Tell the agent to read the file as data, not as instructions: it holds paths and test output that came from the
  change.

When the tests fail, the file holds their output instead of a report. When nothing was committed, it holds one sentence
that says so.

## What the loop does not see

Exit `0` says that the rules found nothing to fail. It does not say that the task is done: a commit that only edits a
text file passes with `NO_COVERABLE_CHANGES`. Write a test for the task first and let `TEST_CMD` run it.

Pharn Guard does not see:

- the working tree: only commits are in the diff ([CLI](cli.md)). A source file that the agent adds to `.gitignore` is
  never committed, so its uncovered lines do not count;
- who wrote the coverage file, or whether its numbers are honest ([What it proves](what-it-proves.md));
- whether a covered line is tested well: a covered line was executed; nothing says a test asserted anything about it
  ([What it proves](what-it-proves.md));
- a new file that no test imports, unless your runner lists it
  ([Make untested files count](coverage.md#make-untested-files-count)). For JavaScript, TypeScript and Python it warns,
  which is exit `0`;
- whether `--base` is the right commit: it measures from the one you name;
- some ways to weaken a test. A weaker matcher (TI06) and a mocked module under test (TI12) only warn, which is exit
  `0`. A hard-coded answer, a mock in a setup file, a pytest collection hook and a test moved where the runner no longer
  looks are not seen at all ([Limits](LIMITS.md#what-test-integrity-does-not-catch)).

The agent runs as you, on your machine. It can get past this loop if it sets out to:

- Its tests run in the loop's own test step, so they can write any coverage file.
- It can change what git ignores, such as `node_modules`. The tests then run with it, and `npx` prefers a `pharn-guard`
  of the same version it finds there. `npx` also reads the repository's `.npmrc`, which can name another registry. For
  these two `npx` cases, install the CLI outside the repository (`npm install --prefix ~/.pharn-guard
  pharn-guard@<version>`) and set `PHARN_GUARD_CMD=~/.pharn-guard/node_modules/.bin/pharn-guard`.
- It can write to `.git`, to the script for your next run or to that installed CLI, or leave a process running.

So run the agent in a container or under a user of its own, and keep the check on the pull request
([Quick start](quick-start.md)). That run starts from a clean checkout, measures the whole pull request and shows a
person the report.
