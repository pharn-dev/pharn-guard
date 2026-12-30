#!/usr/bin/env bash
# Runs each pharn-guard skill once in Codex CLI, on the fixture pull request of one
# of its eval cases, for the record in plugins/pharn-guard/VERIFICATION.md.
#
#   plugins/pharn-guard/evals/codex/run.sh [skill...]
#
# For each case it builds the fixture with the case's scaffold.sh in a new
# temporary directory, installs the one skill there with the Skills CLI
# (--agent codex), and runs Codex non-interactively on the case's prompt. The
# Codex flags are the ones pharn-loop's adapter uses (src/agents/codex.ts there,
# read from Codex's docs for codex-cli 0.170.0): no approval prompts, the
# workspace-write sandbox (writes in the workspace and the temporary
# directories, no network), and the JSON event stream kept as the transcript.
#
# Codex runs with HOME set to an empty temporary directory and CODEX_HOME set to
# the real one (its sign-in and config). Codex also loads the skills under
# ~/.agents/skills, and a copy installed there earlier is a different version:
# without this, one run read the fixture's SKILL.md and the user-level copy's
# references and checker. The temporary HOME gets a shell profile that puts this
# script's node first (a login shell would otherwise find the system's node), and
# gh keeps its own config (GH_CONFIG_DIR), as in a person's own shell.
#
# The output goes to plugins/pharn-guard/evals/results/codex-<UTC time>/ (git-
# ignored): versions.txt, and per case the transcript (events.jsonl), Codex's
# stderr, its final message, its exit code, and the fixture's git status and
# diff after the run. The fixture directory is kept, and its path is printed.
# Nothing here grades a run: a person reads each transcript.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
evals=$(dirname "$here")
repo=$(cd "$evals/../../.." && pwd)
skills_cli=${SKILLS_CLI:-npx -y skills@1.11.0}
codex_home=${CODEX_HOME:-$HOME/.codex}
gh_config=${GH_CONFIG_DIR:-$HOME/.config/gh}
node_dir=$(dirname "$(command -v node)")
tmp=${TMPDIR:-/tmp}
tmp=${tmp%/}
# The install is from this checkout: no usage data and no skills.sh audit request.
export DISABLE_TELEMETRY=1

# skill:case, one eval case per skill.
cases="pharn-guard-install:install-node-default
pharn-guard-explain:explain-below-threshold
pharn-guard-cover:cover-below-threshold
pharn-guard-fix:fix-mixed-kinds
pharn-guard-policy:policy-org-draft"

out="$evals/results/codex-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"
{
  echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "skills commit: $(git -C "$repo" rev-parse HEAD)$(git -C "$repo" diff --quiet HEAD -- plugins/pharn-guard/skills || echo ' (skills changed in the working tree)')"
  echo "codex: $(codex --version)"
  echo "codex model: $(sed -n 's/^model *= *//p' "$codex_home/config.toml" 2>/dev/null | head -1), reasoning effort: $(sed -n 's/^model_reasoning_effort *= *//p' "$codex_home/config.toml" 2>/dev/null | head -1)"
  echo "skills cli: $skills_cli ($($skills_cli --version 2>/dev/null | tail -1))"
  echo "node: $(node --version)"
  echo "os: $(uname -srm)"
} > "$out/versions.txt"
cat "$out/versions.txt"

for entry in $cases; do
  skill=${entry%%:*}
  case=${entry#*:}
  if [ "$#" -gt 0 ]; then
    wanted=no
    for name in "$@"; do [ "$name" = "$skill" ] && wanted=yes; done
    [ "$wanted" = yes ] || continue
  fi
  dir="$out/$case"
  mkdir -p "$dir"
  fixture=$(mktemp -d "$tmp/pharn-guard-codex-$case.XXXXXX")
  run_home=$(mktemp -d "$tmp/pharn-guard-codex-home.XXXXXX")
  for profile in .zprofile .bash_profile; do
    printf 'export PATH="%s:$PATH"\n' "$node_dir" > "$run_home/$profile"
  done
  echo "== $skill on $case in $fixture"

  (cd "$fixture" && bash "$evals/$case/scaffold.sh")
  (cd "$fixture" && $skills_cli add "$repo" --skill "$skill" --agent codex --copy --no-gitignore -y) > "$dir/install.log" 2>&1
  # The installed skill is not part of the pull request under review.
  printf '.agents/\nskills-lock.json\n' >> "$fixture/.git/info/exclude"
  git -C "$fixture" status --short > "$dir/status-before.txt"

  set +e
  HOME=$run_home CODEX_HOME=$codex_home GH_CONFIG_DIR=$gh_config codex -a never exec --json --sandbox workspace-write --cd "$fixture" \
    --output-last-message "$dir/final-message.md" - \
    < "$evals/$case/prompt.md" > "$dir/events.jsonl" 2> "$dir/stderr.txt"
  echo $? > "$dir/exit-code.txt"
  set -e

  git -C "$fixture" status --short > "$dir/status-after.txt"
  # Intent-to-add, so new files show in the diff too.
  git -C "$fixture" add -A -N
  git -C "$fixture" diff > "$dir/diff.patch"
  echo "$fixture" > "$dir/fixture-path.txt"
  if grep -q "\.agents/skills/$skill/SKILL\.md" "$dir/events.jsonl"; then loaded=yes; else loaded=no; fi
  # Any skill read from outside the fixture makes the run not a run of this checkout.
  outside=$(node "$here/outside-skills.mjs" "$dir/events.jsonl" "$fixture")
  echo "$outside" > "$dir/outside-skill-paths.txt"
  echo "   exit $(cat "$dir/exit-code.txt"), SKILL.md named in the transcript: $loaded, skill paths outside the fixture: $outside"
done

echo "Results: $out"
