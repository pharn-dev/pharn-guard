#!/bin/sh
# Repeats a coding agent until `pharn-guard check` passes. docs/loops.md in pharn-dev/pharn-guard explains it.
#
# AGENT_CMD        required: the command that changes the code. The file "$FEEDBACK_FILE" is empty on the first turn;
#                  after that it says what was wrong: the output of the tests, the JSON report of pharn-guard, or a
#                  short note from this script
# TEST_CMD         the command that runs the tests and writes COVERAGE_FILE
# COVERAGE_FILE    the lcov or Cobertura file: one path, not a glob, relative to the repository root and ignored by git
# THRESHOLD        the diff coverage that passes, in percent; a higher one in .pharn/ci.yml wins
# MAX_TURNS        how many turns the agent gets, 1 or more
# PHARN_GUARD_CMD  the pharn-guard command, split at spaces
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

# What git status shows, whatever the git config hides.
uncommitted() {
  git status --porcelain --untracked-files=normal --ignore-submodules=none
}

# The file is the committed text, byte for byte, with LF or CRLF line ends. No git filter runs: the agent could set one.
config_is_committed() {
  git cat-file blob HEAD:.pharn/ci.yml 2>/dev/null | cmp -s - .pharn/ci.yml 2>/dev/null ||
    git cat-file blob HEAD:.pharn/ci.yml 2>/dev/null | sed "s/\$/$(printf '\r')/" | cmp -s - .pharn/ci.yml 2>/dev/null
}

main() {
  [ -n "${AGENT_CMD:-}" ] || stop 2 "set AGENT_CMD to the command that runs your agent"
  [ "$MAX_TURNS" -gt 0 ] 2>/dev/null || stop 2 "MAX_TURNS must be a whole number, 1 or more"
  case $COVERAGE_FILE in
    *[]*?[{}]*) stop 2 "COVERAGE_FILE must be one path, not a glob" ;;
  esac
  # Git can be told to read another object in place of a commit (git replace). Not here, and not in pharn-guard.
  export GIT_NO_REPLACE_OBJECTS=1
  root=$(git rev-parse --show-toplevel) && cd "$root" || stop 2 "run this inside a git repository"
  # A commit id, read once, before the agent runs. The agent could move a branch; it cannot change this value.
  base=$(git rev-parse --verify HEAD) || stop 2 "the repository has no commit to start from"
  found=$(uncommitted) || stop 2 "git status failed"
  [ -z "$found" ] || stop 2 "commit or stash your changes first: every turn commits all it finds"
  # This fails for a tracked file too. Deleting a tracked one below would be a change by itself.
  git check-ignore -q -- "$COVERAGE_FILE" || stop 2 "git must ignore $COVERAGE_FILE and not track it"
  # Outside the repository, so that no commit picks it up.
  tmp=$(cd "${TMPDIR:-/tmp}" && pwd -P) || stop 2 "could not open the temporary directory"
  case $tmp/ in
    "$root"/*) stop 2 "TMPDIR must be outside the repository" ;;
  esac
  FEEDBACK_FILE=$(mktemp "$tmp/pharn-guard-loop.XXXXXX") || stop 2 "could not create a temporary file"
  export FEEDBACK_FILE
  # Without this, a shell can go on after Ctrl-C when the agent handles the signal and exits by itself.
  trap 'stop 2 "interrupted"' INT TERM

  turn=0
  while [ "$turn" -lt "$MAX_TURNS" ]; do
    turn=$((turn + 1))
    say "turn $turn of $MAX_TURNS"
    sh -c "$AGENT_CMD" || say "the agent exited with $?"

    # Commit every turn: pharn-guard judges commits, never the working tree. The coverage file goes first, so that
    # only the test run below can write the one that is judged.
    rm -f -- "$COVERAGE_FILE" || stop 2 "could not delete $COVERAGE_FILE"
    git add -A || stop 2 "git add failed"
    git diff --cached --quiet || git commit -q -m "agent turn $turn" || stop 2 "git commit failed"
    git merge-base --is-ancestor "$base" HEAD || stop 2 "HEAD no longer contains the start commit $base"
    # The files, not the commit ids: an empty commit or a revert leaves nothing to check, and the check would pass it.
    if [ "$(git rev-parse "HEAD^{tree}")" = "$(git rev-parse "$base^{tree}")" ]; then
      echo "The committed files are the same as when the loop started: there is nothing to check." >"$FEEDBACK_FILE"
      continue
    fi

    # The loop runs the tests, not the agent. pharn-guard does not know whether they passed, so the loop looks.
    echo "The tests failed. Their output:" >"$FEEDBACK_FILE"
    sh -c "$TEST_CMD" >>"$FEEDBACK_FILE" 2>&1 || continue

    # The tests are the agent's code too, so what the check compares with must still be there after them: the start
    # commit in the history of HEAD, and the committed .pharn/ci.yml. pharn-guard reads that file from the working tree
    # when the commits do not change it.
    git merge-base --is-ancestor "$base" HEAD || stop 2 "HEAD no longer contains the start commit $base"
    if [ -e .pharn/ci.yml ] || git cat-file -e HEAD:.pharn/ci.yml 2>/dev/null; then
      config_is_committed || stop 2 ".pharn/ci.yml in the working tree is not the committed one"
    fi
    # A git repository inside this one is committed as a link (mode 160000): its code is not in the diff.
    changes=$(git diff-tree -r --ignore-submodules=none "$base" HEAD) || stop 2 "git diff-tree failed"
    if printf '%s\n' "$changes" | grep -q '^:[0-7]* 160000 '; then
      stop 2 "the commits add or change a nested git repository, and the check does not see its code"
    fi

    # PHARN_GUARD_CMD is not quoted, so that it can hold a command with arguments.
    $PHARN_GUARD_CMD check --base "$base" --coverage "$COVERAGE_FILE" --threshold "$THRESHOLD" \
      --test-integrity block --format json >"$FEEDBACK_FILE"
    code=$?
    # No report means that pharn-guard did not run, whatever the exit code: npx can exit 1 by itself.
    [ -s "$FEEDBACK_FILE" ] || code=2
    case $code in
      0)
        # The tests ran on the working tree. What they left uncommitted may be what they need to pass, such as a new
        # snapshot, so the next turn commits it and everything runs again.
        found=$(uncommitted) || stop 2 "git status failed"
        [ -n "$found" ] || stop 0 "passed on turn $turn; the report, with its warnings, is in $FEEDBACK_FILE"
        printf '%s\n' "The check passed, but the test run left files that are not committed:" "$found" >"$FEEDBACK_FILE"
        ;;
      1) ;; # Findings. The report is the feedback of the next turn.
      *) stop 2 "pharn-guard could not check the change" ;;
    esac
  done
  stop 1 "no turn passed; what was wrong last is in $FEEDBACK_FILE"
}

# The shell has read all of main before the agent runs, so an agent that edits this file does not change this run.
main
