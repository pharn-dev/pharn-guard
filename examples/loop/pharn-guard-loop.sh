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
