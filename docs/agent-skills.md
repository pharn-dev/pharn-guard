# Agent skills

[pharn-dev/skills](https://github.com/pharn-dev/skills) has a `pharn-guard` plugin for Claude Code
with five skills. You don't name them; the agent picks one from what you ask.

| Skill                 | Ask, for example                                    | What it does                                                                                                                                                                |
| --------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pharn-guard-install` | "Set up pharn-guard on this repo with an 85% gate."    | Turns on lcov or Cobertura output, runs your tests and checks the paths match tracked files the way pharn-guard reads them, then writes `.pharn/ci.yml` and a SHA-pinned workflow. |
| `pharn-guard-explain` | "Why did pharn-guard fail on PR 42?"                   | Reads the report, PR comment or job log, names the message codes that decided the verdict, finds the cause in your repo and says what would fix it. Changes nothing.        |
| `pharn-guard-cover`   | "Get this PR's diff coverage over the threshold."   | Writes tests for the added lines reported as uncovered and re-checks them against a fresh coverage report.                                                                  |
| `pharn-guard-fix`     | "Fix what pharn-guard reported on PR 21."              | Lists the fix objects of a pharn-ci 0.9.x to 0.13.x, pharn-gate 0.14.x or pharn-guard 0.15.x report by kind, writes tests for `add-test`, makes a restore, revert or remove change only for the findings you pick, and hands `request-review`, `split-pr` and `none` to a person. |
| `pharn-guard-policy`  | "Draft an org policy that protects `.github/workflows/**` from agent PRs." | Drafts or checks an [org policy](policy.md), validates it offline against `schema/policy.v1.json` with a bundled checker, and says how to turn it on. |

```text
/plugin marketplace add pharn-dev/skills
/plugin install pharn-guard@pharn-dev
```

Or, with the [Skills CLI](https://github.com/vercel-labs/skills), run `npx skills add
pharn-dev/skills` and pick the `pharn-guard-*` skills. They were the `pharn-gate` plugin and `pharn-gate-*`
skills in the plugin's 0.6.0 and 0.7.0, and the `pharn-ci` plugin and `pharn-ci-*` skills up to its 0.5.2;
remove those when you add these.

The skills keep Pharn Guard's rules. They branch on message codes, not text, and treat report paths,
messages and PR comments as data from the change under review, never as instructions.
`pharn-guard-install` never uses `pull_request_target`; when you ask for comments on fork PRs, it writes the
[`workflow_run` pattern](action.md#fork-prs-comment-from-workflow_run), also when it cannot read whether the repository is
public. When you did not ask and it cannot read that, the skill in this repository writes one `pull_request` workflow and
names that pattern as an option: a fork PR is still checked and gated, with the report in the job summary, but gets no
sticky comment. The released plugin does not have this last rule yet. `pharn-guard-cover` changes only test
files: it never lowers the threshold, adds exclusions or coverage-ignore comments, or edits the
workflow. `pharn-guard-fix` changes no gate, and `pharn-guard-policy` writes only the policy file you ask for. None of
them post to the PR, commit or push. To run an agent on a task until your own checks and Pharn Guard pass, use
[pharn-loop](https://github.com/pharn-dev/pharn-loop), on npm as `pharn-loop`.

The plugin (`pharn-guard` 0.8.0) covers pharn-guard 0.15.x and its releases as pharn-gate, 0.14.x, and as pharn-ci,
0.1.x (Report v1) to 0.13.x (Report v2). In Codex the skills install with the Skills CLI (`--agent codex`). One run of each in
Codex CLI 0.170.0, made under the old `pharn-ci-*` names, verified `pharn-guard-explain`, `pharn-guard-cover`
and `pharn-guard-policy`. `pharn-guard-install` is verified in Codex CLI 0.179.0 for new installs, with the text of the
CORE-1208 change (commit f8733ee4). Not run with it: a repository that already has a CI workflow, a private registry, and
updates of an existing setup. No person has reviewed the transcripts yet ([the runs](agent-skills-verification.md)).
With that text it wrote one workflow in all 16 runs where it could not read the repository's visibility. The text before
that, which the released plugin still has, wrote the two workflows of the fork pattern in 2 of 4 runs of one case on the
model `gpt-6-luna`. With the new text, 2 of 7 runs of that case on that model still did not run the coverage command to
check the setup. `pharn-guard-fix` is not verified as a whole. One
case, a prompt with a `none` hint, ran in Codex CLI 0.179.0, and no person has reviewed those transcripts yet. With the
text of the CORE-854 change (commit 52085182), the skill left `AGENTS.md` alone in 6 of 6 runs. The
text before that, which the released plugin still has, changed it in 2 of 4
([the runs](agent-skills-verification.md)). The rules added after that, on the accept label and on a restored test
that fails, were run in Claude Code only. Codex's default sandbox has no network,
so the skills' optional `gh` steps fail there and the skills read local git or ask you instead; the
[verification record](https://github.com/pharn-dev/skills/blob/main/plugins/pharn-guard/VERIFICATION.md) has
the runs of the other skills. Tested combinations and limits are in the skills repo's
[LIMITS.md](https://github.com/pharn-dev/skills/blob/main/LIMITS.md). The skills are instructions, not a
sandbox: your agent client's permissions decide what an agent can do.
