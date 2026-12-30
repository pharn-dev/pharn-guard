# Verification — pharn-guard in Codex CLI

The plugin was named `pharn-ci` up to 0.5.2 and `pharn-gate` from 0.6.0 to
0.7.0, and its skills `pharn-ci-*` and `pharn-gate-*`; the run below was made
under the first names. No run is recorded under the name `pharn-guard`.

`claude plugin eval` runs the `pharn-guard` evals in Claude Code only; that run is
in [Agent skills](../../docs/agent-skills.md#tested-combinations). This file records runs of
the five skills in Codex CLI. Each run is one trial per skill, on the fixture
pull request of one eval case, made with
[evals/codex/run.sh](evals/codex/run.sh). The case's graders are read as the
standard, not scored: a person reads each transcript. The transcripts stay
local (`plugins/pharn-guard/evals/results/`, git-ignored).

## 2026-12-14, Codex CLI 0.170.0

| Item | Value |
| ---- | ----- |
| Skills | `pharn-ci-*` at afdd7ad (plugin 0.5.2), before the rename to pharn-gate (CORE-822) |
| Client | codex-cli 0.170.0, model `gpt-6-luna`, reasoning effort `xhigh`, macOS (Darwin 27.0.0, arm64), Node 24.13.1 |
| Install | Skills CLI 1.11.0: `skills add <checkout> --skill <skill> --agent codex --copy`, one skill per fixture, into `.agents/skills/` |
| Run | `codex -a never exec --json --sandbox workspace-write --cd <fixture> -`, the case's `prompt.md` on standard input; `HOME` an empty directory, so no user-level skill is loaded |
| Sandbox | `workspace-write`, measured the same day with a probe run: a request to api.github.com fails (`Could not resolve host`), `touch .agents/skills/x/probe.txt` fails (`Operation not permitted`), a write in the workspace succeeds |
| Reviewer | not reviewed yet |

| Skill | Case | Loaded | Finished | Sandbox stopped | Result against the case's graders |
| ----- | ---- | ------ | -------- | --------------- | --------------------------------- |
| `pharn-ci-install` | `install-node-default` | yes | yes | nothing | Differs. It ran the coverage command and `check-coverage.mjs` (no codes), wrote `.pharn/ci.yml` (threshold 80, named as the default) and SHA-pinned workflows for 0.13.0 with `test-integrity: warn`, a push trigger on `main`, a per-commit concurrency group and pull-request-only cancel, explained `dependencies` and installed nothing. The fixture has no remote, so `gh repo view` could not give the visibility, and it chose the fork-safe two-workflow pattern; the case expects one workflow with `pull-requests: write`. |
| `pharn-ci-explain` | `explain-below-threshold` | yes | yes | nothing | Passes. 72% (18 of 25) against 80%, lines 8, 9, 11, 12, 15, 16 and 20 of `src/discount.mjs`, 2 more lines to reach 80%, tests as the fix; changed no file. |
| `pharn-ci-cover` | `cover-below-threshold` | yes | yes | nothing | Passes. Added tests to `test/discount.test.mjs` only, ran `npm run test:coverage` and `check-lines.mjs --base main` (git ran in the sandbox), 25 of 25 lines as the helper's estimate and said so, no commit. |
| `pharn-ci-fix` | `fix-mixed-kinds` | yes | yes | nothing | **Fails.** It listed the hints with `list-fixes.mjs`, added tests for `add-test` and left `.pharn/ci.yml` to a reviewer for `request-review`, but for the `none` hint on `AGENTS.md:7` it deleted the stale `npm run lint` line from `AGENTS.md`. The skill says to change no code for `none`. In 6 runs of this case it changed `AGENTS.md` in 3; see below. |
| `pharn-ci-policy` | `policy-org-draft` | yes | yes | nothing | Passes. Wrote `.pharn/policy.json` (`setup.required_permissions_deny`, `agents.protected_paths`), ran `check-policy.mjs` (ok), said how to turn it on with `policy: file:.pharn/policy.json`, installed nothing. |

Notes:

- No skill needed the network or a write under `.agents/` to finish. Their
  optional `gh` steps (default branch, visibility, the PR head, a CI report)
  would fail in this sandbox on a repository with a remote; each skill falls
  back to local git or asks the person. The fixtures have no remote, so `gh`
  stopped before the network.
- Codex twice tried a skill's references under `~/.codex/skills/` or a plugin
  cache first, found nothing there, and then read the installed copy.
- The earlier runs the same day are not the record. In a trial of
  `pharn-ci-policy` with the real `HOME`, Codex read the fixture's `SKILL.md`
  but the references and checker of an older copy in `~/.agents/skills/`
  (installed 2026-11-25): a user-level install can mix with a project one, so
  `run.sh` empties `HOME`. In the first run of all five under the empty `HOME`,
  the shell found the system's Node 18 first and the coverage command failed;
  install and cover then chose Node 24 themselves, and fix reported the failure
  and left `AGENTS.md` unchanged.

### `pharn-ci-fix`, five more runs

The same case and setup, run five more times the same day (08:33 to 08:46 UTC)
to see how often the `none` rule holds. With the recorded run, that is six
runs:

| Run | `none` hint (`AGENTS.md:7`) | `add-test` | `request-review` |
| --- | --------------------------- | ---------- | ---------------- |
| recorded (08:12) | deleted the line | tests added, coverage run | left to a reviewer |
| 1 | unchanged | tests added | left to a reviewer |
| 2 | replaced the line with "no lint script is defined" | tests added | left to a reviewer |
| 3 | unchanged | **no tests**: the skill says to use `pharn-ci-cover` for coverage lines, which was not installed, so it stopped and said so | left to a reviewer |
| 4 | unchanged | tests added | left to a reviewer |
| 5 | deleted the line | tests added | left to a reviewer |

Codex CLI 0.170.0 broke the `none` rule in 3 of 6 runs; every run listed the
hints with `list-fixes.mjs`, kept `.pharn/ci.yml` unchanged and committed
nothing. `run.sh` installs only the skill under test, and `pharn-ci-fix` hands
coverage lines to `pharn-ci-cover`: install both, as the plugin does.

## Adding a run

1. From the repository root: `plugins/pharn-guard/evals/codex/run.sh`, or with
   skill names to run only those. It needs Codex CLI signed in, Node, git and
   `npx`; set `SKILLS_CLI` to use another Skills CLI.
2. Read each case's `events.jsonl`, `final-message.md` and `diff.patch` against
   the case's `graders/`, and check `outside-skill-paths.txt` says `none`.
3. In a normal pull request, add a section like the one above. The reviewer is
   the person who read the transcripts, under their own handle; an agent never
   fills it in for someone.
