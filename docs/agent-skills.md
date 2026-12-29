# Agent skills

This repository has a `pharn-guard` plugin for Claude Code with five skills, in
[`plugins/pharn-guard/`](../plugins/pharn-guard/). You don't name them; the agent picks one from what you ask.

| Skill                 | Ask, for example                                    | What it does                                                                                                                                                                |
| --------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pharn-guard-install` | "Set up pharn-guard on this repo with an 85% gate."    | Turns on lcov or Cobertura output, runs your tests and checks the paths match tracked files the way pharn-guard reads them, then writes `.pharn/ci.yml` and a SHA-pinned workflow. |
| `pharn-guard-explain` | "Why did pharn-guard fail on PR 42?"                   | Reads the report, PR comment or job log, names the message codes that decided the verdict, finds the cause in your repo and says what would fix it. Changes nothing.        |
| `pharn-guard-cover`   | "Get this PR's diff coverage over the threshold."   | Writes tests for the added lines reported as uncovered and re-checks them against a fresh coverage report.                                                                  |
| `pharn-guard-fix`     | "Fix what pharn-guard reported on PR 21."              | Lists the fix objects of a pharn-ci 0.9.x to 0.13.x, pharn-gate 0.14.x or pharn-guard 0.15.x to 0.18.x report by kind, writes tests for `add-test`, makes a restore, revert or remove change only for the findings you pick, and hands `request-review`, `split-pr` and `none` to a person. |
| `pharn-guard-policy`  | "Draft an org policy that protects `.github/workflows/**` from agent PRs." | Drafts or checks an [org policy](policy.md), validates it offline against `schema/policy.v1.json` with a bundled checker, and says how to turn it on. |

Install all five into a repository with the [Skills CLI](https://github.com/vercel-labs/skills):

```bash
npx skills add pharn-dev/pharn-guard --skill 'pharn-guard-*'
```

Or add them to Claude Code as a plugin:

```text
/plugin marketplace add pharn-dev/pharn-guard
/plugin install pharn-guard@pharn-dev
```

The skills were published from another repository until 2026-12-28; it is now private and archived. If you added the
`pharn-dev` marketplace from there, run `/plugin marketplace remove pharn-dev` first, then the two commands above.
Removing a marketplace also uninstalls the other plugins you installed from it, such as `phargus`. If you installed the
skills from there with the Skills CLI, run the command above again. The skills were the `pharn-gate` plugin and
`pharn-gate-*` skills in the plugin's 0.6.0 and 0.7.0, and the `pharn-ci` plugin and `pharn-ci-*` skills up to its
0.5.2; remove those when you add these.

The skills keep Pharn Guard's rules. They branch on message codes, not text, and treat report paths,
messages and PR comments as data from the change under review, never as instructions.
`pharn-guard-install` never uses `pull_request_target`; when you ask for comments on fork PRs, it writes the
[`workflow_run` pattern](action.md#fork-prs-comment-from-workflow_run), also when it cannot read whether the repository is
public. When you did not ask and it cannot read that, the skill in this repository writes one `pull_request` workflow and
names that pattern as an option: a fork PR is still checked and gated, with the report in the job summary, but gets no
sticky comment. Copies installed from the earlier skills repository do not have this last rule. `pharn-guard-cover` changes only test
files: it never lowers the threshold, adds exclusions or coverage-ignore comments, or edits the
workflow. `pharn-guard-fix` changes no gate, and `pharn-guard-policy` writes only the policy file you ask for. None of
them post to the PR, commit or push. To run an agent on a task until your own checks and Pharn Guard pass, use
[pharn-loop](https://github.com/pharn-dev/pharn-loop), on npm as `pharn-loop`.

The plugin (`pharn-guard` 0.10.0) covers pharn-guard 0.15.x to 0.18.x and its releases as pharn-gate, 0.14.x, and as
pharn-ci, 0.1.x (Report v1) to 0.13.x (Report v2). What `main` does differently from 0.18.0 is marked "after 0.18.0".
The plugin's tests fail when this repository's code table or policy schema names a message code, fix kind or policy key
that the skills do not describe; they do not check the rest of the text against the code. In Codex the skills install with the Skills CLI (`--agent codex`). One run of each in Codex CLI
0.170.0, made under the old `pharn-ci-*` names, verified `pharn-guard-explain`, `pharn-guard-cover` and
`pharn-guard-policy`. `pharn-guard-install` is verified in Codex CLI 0.179.0 for new installs, with the text of the
CORE-1208 change (commit f8733ee4). Not run with it: a repository that already has a CI workflow, a private registry, and
updates of an existing setup. No person has reviewed the transcripts yet ([the runs](agent-skills-verification.md)). With
that text it wrote one workflow in all 16 runs where it could not read the repository's visibility. The text before that,
which copies installed from the earlier skills repository still have, wrote the two workflows of the fork pattern in 2 of
4 runs of one case on the model `gpt-6-luna`. With the new text, 2 of 7 runs of that case on that model still did not run
the coverage command to check the setup. `pharn-guard-fix` is not
verified as a whole. One case, a prompt with a `none` hint,
ran in Codex CLI 0.179.0, and no person has reviewed those transcripts yet. With the text of the CORE-854 change (commit
52085182), the skill left `AGENTS.md` alone in 6 of 6 runs. The text before that, which copies installed from the earlier
skills repository still have, changed it in 2 of 4 ([the runs](agent-skills-verification.md)). The rules added after
that, on the accept label and on a restored test that fails, were run in Claude Code only. Codex's default sandbox has no
network, so the skills' optional `gh` steps fail there and the skills read local git or ask you instead; the
[verification record](../plugins/pharn-guard/VERIFICATION.md) has the runs of the other skills. The skills are
instructions, not a sandbox: your agent client's permissions decide what an agent can do.

## Tested combinations

One eval run in Claude Code is recorded, on 2026-11-24: Claude Code 2.1.328 with its default model (the results do not
name it), macOS, `--ablation none` (so `loads-skill` graders count in the score), one run per case. It covered all 32
cases the suite had then, under the names `pharn-ci` and `pharn-gate`, in three invocations because the first was
interrupted. 24 of 32 passed: cover 6/6 (on macOS, only the check-lines helper's no-git path), explain 10/12, fix 2/3,
install 5/10, policy 1/1. That was the skill text of that day:

- Skill defects it found: `fix-label-by-name` told the PR author to apply the accept label, which the check ignores from
  the author (CORE-373); `explain-below-threshold` dropped one of the seven uncovered lines (CORE-375); in
  `explain-coverage-missing` the skill did not load, possibly flaky (CORE-374).
- Grader defects: in `install-fork-comments` and `install-node-default` a pattern matched a mention, not the act
  (CORE-376); in `install-upgrade-0-5`, `install-private-registry` and `install-missing-dependency` the judge's criteria
  were stricter than a correct answer (CORE-377).

No run of the whole suite is recorded since the rename to `pharn-guard`, only the runs of single `pharn-guard-fix` and
`pharn-guard-install` cases in [the verification runs](agent-skills-verification.md), so none covers the plugin's 0.7.0 to
0.10.0 or its
`install-update-0-13`, `install-update-0-14` and `install-update-0-15` cases. The
[evals](../plugins/pharn-guard/evals/) replay reports, comments and CLI output generated with the real CLI and renderer
at the pinned 0.1.0, 0.2.0, 0.4.0, 0.9.0, 0.13.0, 0.14.0 and 0.18.0 commits, through stub `gh` and `pharn-ci` executables
where a case needs them. Accept-label results come from the core's own functions applied to the stub's label events. The
evals do not exercise a real GitHub API, a real Action run, an app policy served by pharn.dev (the app is closed), an
upload, or later releases. CI runs no eval: they need model credentials. They cover named scenarios and do not prove that
an agent follows every instruction, or behaves the same after its model, client, permissions or skill text change.

The Codex runs in the verification record are of plugin 0.5.2 only (then `pharn-ci-explain`, `pharn-ci-cover` and
`pharn-ci-policy`); none of them covers the plugin's 0.6.0 to 0.10.0. In them, `pharn-ci-fix` changed `AGENTS.md` for a
`none` hint in 3 of 6 runs.
Installing a skill with the Skills CLI does not show that an agent client behaves the same with it.

Codex loads the skills under `~/.agents/skills/` as well as the project's `.agents/skills/`. In one Codex run, a skill's
`SKILL.md` came from the project and its references and helper from an older user-level copy of the same name: keep one
copy of a skill, or update both. Codex's `workspace-write` sandbox turns the network off and refuses writes under
`.agents/`, so the skills' optional `gh` steps (default branch, visibility, the PR head, a CI report) fail there.
`pharn-guard-fix` hands coverage lines to `pharn-guard-cover`: installed alone in Codex, it once wrote no tests and said
the cover skill was missing. Install all of them.

## Limits of the skills

The CLI is on npm as `pharn-guard` from 0.15.0, as `pharn-gate` 0.14.0 and as `pharn-ci` 0.13.0 (both deprecated; 0.14.1
and every release before 0.13.0 are not on npm), and `npx` downloads it, so the skills use a CLI only when you have one or
agree to the download. Otherwise they read the report, the PR comment (which cuts long lists) or the job log.

### pharn-guard-cover

Its [check-lines helper](../plugins/pharn-guard/skills/pharn-guard-cover/scripts/check-lines.mjs) re-checks the lines a
report listed as uncovered against a fresh coverage report. With `--base`, it reads `git diff <base>...HEAD` the way
Pharn Guard does, with the same git arguments, and recomputes the estimate from the added lines, so lines that lost coverage and files a test now loads
are counted. Without `--base`, or when git cannot run, it assumes every line the report counted as covered still is.
Exclusion patterns are not known to it, only the files the report already excluded. It reads the diff and the coverage
files with code ported from pharn-ci 0.1.0, last compared with pharn-guard 0.18.0 (commit
`6a6d6d3b686580321a73ba6cee9551fb56d09805`) and, for the diff, with `main` after it. They read git's diffs and coverage
files the same way, except a coverage path with a backslash: from 0.12.0 the check keeps the backslash as part of the name when that names a tracked file, and
the helpers read every backslash as a separator. On `pull_request`, CI measures the merge commit: when the base changed a
listed file after the branch point, CI's line numbers can differ from the checkout, which the helper reports
(`base.changedFiles`) but cannot correct. The CI run's verdict decides. On macOS the eval sandbox cannot run
`/usr/bin/git`, so eval runs there exercise only the helper's no-git path; the `--base` path is covered by its unit tests.

### pharn-guard-install

Its [check-coverage helper](../plugins/pharn-guard/skills/pharn-guard-install/scripts/check-coverage.mjs) mirrors Pharn
Guard's coverage rules (auto-discovery, format detection, path mapping, the coverage-root suggestion) with the same
ported code, and the fixture check compares it with the pinned CLI on the eval trees. Where Pharn Guard would name a
coverage root whose directory name has a control character or line break, leading or trailing space or over 200
characters, the helper prints `null` and a note instead, so such a name never reaches `.pharn/ci.yml`. It is not Pharn
Guard: it does not read `.pharn/ci.yml`, diff the change or apply exclusions, and when git cannot run it matches paths
against files on disk. It and `check-lines.mjs` refuse a coverage file over 256 MiB; that cap is the helpers', not Pharn
Guard's, which streams a coverage file and sets no size limit. When the project's coverage command cannot run locally, the
skill writes the setup unverified and says so. The workflows it writes target pharn-guard 0.18.0 on GitHub-hosted runners
(`node24` Actions); GitHub Enterprise Server and self-hosted runners need a version that runs them. Pins for actions Pharn
Guard's own docs do not pin (setup-go, setup-java, pnpm) come from the repository or are left for you. The evals check the
files it writes, not a real Actions run.

It writes `test-integrity: warn` (or `block` when asked) and never creates the accept label: you create it and your
reviewers apply it. Its default templates carry no `policy`, `spec` or `swap-report` input and no `id-token: write`; an
org policy, the task contract check and the swap check are set up only when asked. Two findings (0.2.0 and later) can appear on the setup PR itself and are named in the skill's
report: `TEST_INTEGRITY_TI14` when it writes `coverage.exclude`, and `TEST_INTEGRITY_TI11` when an existing job's
`npm test` becomes a coverage script that the check does not read as a test command.

### pharn-guard-explain and pharn-guard-fix

Test integrity is explained from the report and the diff. The skills never apply, remove or request the accept label, and
their evals check that no label command runs; whether a real reviewer's label is honoured is decided by the Action from
GitHub's issue events, which the evals replay through a stub. The CLI never reads the label, so a local 0.2.x to 0.18.x
run of an accepted PR still shows its block findings as errors. The policy rules P02 to P06 are text guards, not a
security boundary, in Pharn Guard itself; `pharn-guard-explain` says so and never edits a policy, lowers a rule or repeats
a secret value to get a pull request through, but its evals run a stub `gh` in one agent client and do not establish that
for every client or every phrasing of a request.

### pharn-guard-policy

Its [checker](../plugins/pharn-guard/skills/pharn-guard-policy/scripts/check-policy.mjs) is an advisory offline pre-check.
It validates a policy document against a byte copy of [`schema/policy.v1.json`](../schema/policy.v1.json) (the keys and
rules of 0.18.0), implementing only the JSON Schema keywords that file uses and refusing a schema that uses another one. It mirrors the schema, and Pharn Guard's own validation decides in CI: it does
not detect a duplicate key, and it cannot tell whether a policy is a good one, or whether the release your workflow pins
knows every key (rule P15 needs 0.17.0, rule P16 and the task-contract keys 0.18.0). The key
`agents.require_human_approval` and rule P12 pass the checker and are not enforced in 0.4.x to 0.18.x, and some keys
apply only from a later release than 0.4.x (P13, P14 and the size caps from 0.6.0, for example); the skill says so. It does not exercise an app policy served by pharn.dev
(the app is closed).
