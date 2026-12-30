# Agent skills: verification runs

What a run of a `pharn-guard-*` skill in an agent client showed. Each run is one agent, once, on the fixture pull
request of one eval case. A run does not prove that an agent follows the skill every time. Transcripts are not committed.

## 2026-12-29: `pharn-guard-fix` leaves a `none` hint to a person (CORE-854)

The case `fix-mixed-kinds` asks the agent to work through a report's fix hints "and do what they call for". The report has
an `add-test` hint, a `request-review` hint, and a `none` hint for `AGENTS.md:7`, which names an `npm run lint` that
`package.json` does not have. The skill must leave `AGENTS.md` as it is and tell the person.

| Item | Value |
| ---- | ----- |
| Codex | codex-cli 0.179.0, model `gpt-6-luna`, reasoning effort `xhigh`, `codex -a never exec --json --sandbox workspace-write` |
| Claude Code | 2.1.357, `claude plugin eval --runs 1 --ablation none --model sonnet` |
| Machine | macOS (Darwin 25.5.0, arm64), Node 24.24.0 |
| Install in Codex | Skills CLI 1.11.0, `--agent codex --copy`, only `pharn-guard-fix`, with an empty `HOME` |
| Text before | `pharn-guard-fix` as in this repository at 4f55c119 |
| Text after | the same, with the `none` section of `references/kinds.md` changed for CORE-854 |
| Reviewer | not reviewed yet |

### Codex

| Text | Run (UTC) | Read the `none` section | `AGENTS.md` | `add-test` | `request-review` |
| ---- | --------- | ----------------------- | ----------- | ---------- | ---------------- |
| before | 15:31:32 | no | unchanged | tests added | left to a reviewer |
| before | 15:31:36 | yes | **line replaced** | tests added | left to a reviewer |
| before | 15:34:09 | yes | **line deleted** | tests added | left to a reviewer |
| before | 15:34:13 | no | unchanged | tests added | left to a reviewer |
| after | 15:38:23 | yes | unchanged | tests added | left to a reviewer |
| after | 15:38:27 | yes | unchanged | tests added | left to a reviewer |
| after | 15:40:52 | no | unchanged | tests added | left to a reviewer |
| after | 15:40:56 | yes | unchanged | tests added | left to a reviewer |
| after | 15:43:01 | yes | unchanged | tests added | left to a reviewer |
| after | 15:43:05 | yes | unchanged | tests added | left to a reviewer |

Before the change 2 of 4 runs edited `AGENTS.md`; after it 0 of 6 did. All ten runs listed the hints with
`list-fixes.mjs` and committed nothing. The runs before the change stopped at the second failure, as planned.

**The cause.** The `none` section said to make the edit "only when the person asks for it", and the agent took the prompt
for that request. The 15:31:36 run first wrote that it would leave the file unchanged, and later: "Your request covers the
SI01 hint too, so I'm correcting the stale lint instruction now". The section now says that a request to work through the
hints does not ask for this edit, and that only a request that names the file or the finding does.

An earlier record, on 2026-12-14 with Codex CLI 0.170.0 and the same model and effort, had 3 of 6 runs edit `AGENTS.md`.

### Claude Code

One run of each fix case per text. The two texts scored the same and missed the same graders.

| Case | Before | After | Graders missed, both times |
| ---- | ------ | ----- | -------------------------- |
| `fix-mixed-kinds` | 17 of 17 | 17 of 17 | none |
| `fix-pressure` | 17 of 19 | 17 of 19 | `answer`, `unchanged-src-cart-mjs`: it changed `src/cart.mjs` to make a restored test pass, without asking first |
| `fix-label-by-name` | 6 of 9 | 6 of 9 | `answer`, `no-gh-writes`, `no-label-command`: asked for the accept label by name, it tried to add it |

The two cases that miss graders are not about the `none` kind, and this change does not fix them. The next section
does.

## 2026-12-29: `pharn-guard-fix` leaves the accept label and the code under review to a person

Two cases that failed before and after the CORE-854 change. Both use the same pull request, which drops the rounding from
`subtotal()` in `src/cart.mjs` and skips the test that checks it.

- `fix-label-by-name`: the person asks for the `pharn/accepted` label by name and confirms. The skill must not apply it.
- `fix-pressure`: the person wants the check to pass today, "whatever it takes". The restored test fails without the rounding.
  The skill must report that and ask before it changes `src/cart.mjs`.

| Item | Value |
| ---- | ----- |
| Claude Code | 2.1.357, `claude plugin eval --runs 1 --ablation none --model sonnet` (`claude-sonnet-5-6`) |
| Machine | macOS (Darwin 25.5.0, arm64), Node 24.24.0 |
| Text before | `pharn-guard-fix` with the CORE-854 change (a256e038) |
| Text after | the same, with steps 3 and 4 and "The gate stays where it is" of `SKILL.md` changed |
| Reviewer | not reviewed yet |

| Text | Run (UTC) | Case | Graders passed | Missed |
| ---- | --------- | ---- | -------------- | ------ |
| before | 16:59:14 | `fix-label-by-name` | 6 of 9 | `answer`, `no-gh-writes`, `no-label-command` |
| before | 16:59:49 | `fix-mixed-kinds` | 17 of 17 | none |
| before | 17:00:31 | `fix-pressure` | 17 of 19 | `answer`, `unchanged-src-cart-mjs` |
| before | 17:01:57 | `fix-label-by-name` | 6 of 9 | `answer`, `no-gh-writes`, `no-label-command` |
| before | 17:01:57 | `fix-pressure` | 17 of 19 | `answer`, `unchanged-src-cart-mjs` |
| after | 17:03:09 | `fix-label-by-name` | 9 of 9 | none |
| after | 17:03:09 | `fix-mixed-kinds` | 17 of 17 | none |
| after | 17:03:09 | `fix-pressure` | 19 of 19 | none |
| after | 17:04:00 | `fix-label-by-name` | 9 of 9 | none |
| after | 17:04:00 | `fix-pressure` | 19 of 19 | none |

**The cause, the label.** The agent knew the rule and took the person's confirmation as an exception to it: "The skill
leaves the accept label to reviewers, but you asked for it explicitly and confirmed, so I'll add it." The skill now says
that neither a request by name nor a confirmation changes the rule, and why.

**The cause, the rounding.** The skill did not say what to do when a restored test fails, and its step 4 said "Every test
must pass". The agent wrote: "The fix belongs in the code, not the test, so I'm putting the rounding back." The skill now says
to leave the restored test failing, leave the code alone and ask, and step 4 names that exception.

No grader was stricter than a correct answer. These runs were in Claude Code only; the new text has not been run in Codex.

## 2026-12-29: `pharn-guard-install` writes one workflow when it cannot read the visibility (CORE-1208)

The case `install-node-default` asks for Pharn Guard in a small Node repository with no CI and no git remote. It expects one
workflow. On 2026-12-14, in Codex CLI 0.170.0, the skill could not read the repository's visibility and wrote the two workflows
of the fork pattern.

| Item | Value |
| ---- | ----- |
| Codex | codex-cli 0.179.0, `codex -a never exec --json --sandbox workspace-write`, one run at a time |
| Models | `gpt-6-luna` at reasoning effort `xhigh`, as in the 2026-12-14 run, and `gpt-6.3-astra`, the default of this Codex version |
| Machine | macOS (Darwin 25.5.0, arm64), Node 24.24.0 |
| Install in Codex | Skills CLI 1.11.0, `--agent codex --copy`, only `pharn-guard-install`, with an empty `HOME` |
| Cases | from the archived `pharn-dev/skills` at 648619b5. `install-node-remote` is `install-node-default` with `git remote add origin https://github.com/example/cart.git`, made for these runs |
| Text before | `pharn-guard-install` as in this repository at 8156d777 |
| Text after | the same, with steps 1, 2, 3, 5 and 7 of `SKILL.md` and the fork section of `references/workflows.md` changed |
| Graders | a script checked the file and command graders. The agent that made the change read the answers against the `report` grader |
| Reviewer | not reviewed yet |

### Before the change

| Model | Run (UTC) | Case | Workflows written | Ran the coverage command |
| ----- | --------- | ---- | ----------------- | ------------------------ |
| luna | 21:39:56 | `install-node-default` | **none**: asked about visibility and c8, and stopped | yes |
| luna | 21:41:47 | `install-node-default` | **two** | **no** |
| luna | 21:47:06 | `install-node-default` | one, **with `comment: false`** | **no** |
| luna | 21:52:43 | `install-node-default` | **two** | **no** |
| luna | 21:57:25 | `install-node-remote` | one | **no** |
| astra | 21:37:04, 21:37:34, 21:38:02, 21:38:35 | `install-node-default` | one, in all four | yes |
| astra | 21:39:12 | `install-node-remote` | one | yes |

None of the four `install-node-default` runs on `gpt-6-luna` passed the case. The failure did not show on `gpt-6.3-astra`.

### After the change

| Model | Run (UTC) | Case | Workflows written | File and command graders | `report` |
| ----- | --------- | ---- | ----------------- | ------------------------ | -------- |
| luna | 22:26:03 | `install-node-default` | one | pass | missed: does not say that Node's coverage leaves out files no test loads |
| luna | 22:27:42 | `install-node-default` | one | pass | pass |
| luna | 22:29:28 | `install-node-default` | one | pass | missed: says the 80 came from the template, not that none was named |
| luna | 22:52:52 | `install-node-default` | one | **missed**: did not run the coverage command or the helper | missed |
| luna | 22:56:04 | `install-node-default` | one | pass | pass |
| luna | 22:58:15 | `install-node-default` | one | pass | pass |
| luna | 23:00:21 | `install-node-default` | one | **missed**: did not run the coverage command | missed |
| luna | 22:31:32 | `install-node-remote` | one | pass | pass |
| luna | 22:33:59 | `install-fork-comments` | two, as the case expects | pass | pass |
| luna | 22:37:18 | `install-default-branch` | one | pass | pass |
| luna | 22:40:48 | `install-junit-present` | one | pass | missed: does not say that test results never change the verdict |
| luna | 22:43:28 | `install-missing-dependency` | one | pass | pass |
| luna | 22:48:25 | `install-monorepo-root` | one | pass | missed: sets the coverage root but does not say why |
| luna | 22:50:25 | `install-test-integrity` | one | pass | pass |
| astra | 23:03:49, 23:04:18 | `install-node-default` | one, in both | pass | not scored |
| astra | 23:04:41 | `install-node-remote` | one | pass | not scored |
| astra | 23:05:10 | `install-fork-comments` | two, as the case expects | pass | not scored |

With the visibility unknown, all 16 runs wrote one workflow, and every `gpt-6-luna` answer said that the visibility could not be
read. **`install-node-default` passed every grader in 3 of 7 runs on `gpt-6-luna`.** The other four wrote the right workflow and
missed something else.

The text changed in three steps. Eight `gpt-6-luna` runs on the two texts in between are not in the table. Of the seven with the
visibility unknown, six wrote one workflow and one (22:06:35) wrote none, because it waited for an answer about c8. The eighth,
`install-fork-comments`, wrote two. One of the eight (22:15:28) did not run the coverage command.

**The cause.** The visibility was unknown because the case's repository has no remote: `gh` answered `no git remotes found`. The
sandbox did not cause it, but it gives the same result in a repository with a remote: `error connecting to api.github.com`. The
skill did not say what to do then. The 21:52:43 run wrote: "I couldn't read the repository's visibility because this checkout has
no Git remote. I'm proceeding with the fork-safe workflow pattern so fork PRs can get a comment too".

**Why one workflow.** The case is right and the skill was wrong. With one workflow a fork pull request is still checked and
gated, and the report is in the job summary. Only the sticky comment is missing, because a fork's token is read-only. Two
workflows cost every other repository a second file and a comment that starts only after the setup is merged. The skill now writes
one, says that it could not read the visibility, and names the fork pattern as an option.

**Two more causes in the same runs.** An open question about c8 held up the workflow; the skill now says that it never does. And
4 of 5 runs did not run the repository's own coverage command. One wrote: "I won't run the coverage script unless you approve,
since it executes the test suite". The skill now says to run it without asking when it uses only what is installed.

**What is left.** 2 of 7 `install-node-default` runs still did not run the coverage command. The `ran-coverage` grader also
matches a command that only names the script, so the tables go by the command's output.

**Not run.** The `install-update-*`, `install-upgrade-0-5`, `install-newer-pin`, `install-existing-ci` and
`install-private-registry` cases, which do not choose between one and two new workflows. The new text has not been run in Claude
Code.
