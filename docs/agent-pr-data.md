# Agent pull requests and weakened tests: the data

How often do pull requests written by coding agents weaken tests, and how often does Pharn Guard block a pull request
wrongly? This page gives the numbers, the pull requests behind them, and the commands that count every table and rate
again.

- **Merged, October 2026:** at least 3 of 1,966 scanned pull requests (0.15%) weaken tests.
- **Closed without merging, October 2026:** at least 8 of 1,786 (0.45%).
- **December 2026:** at least 3 of 1,946 merged (0.15%), and none found in 1,877 closed without merging.
- **Blocked wrongly:** over 1,200 merged pull requests of six repositories, Pharn Guard v0.18.0 blocked 38. At least one
  block was wrong on 21 of them, and every block was wrong on 17.
- **Nine known ways to hide a failing test:** Pharn Guard v0.18.0 reports 8, in vitest and in pytest. It misses
  `hard-coded-answer`, and it only warns about `loosened-assertion`.

"At least", because the scan reads only JS/TS, Python and Go test files and looks for four patterns. See [what was not
measured](#what-was-not-measured).

**What "weakens tests" means here:** a test that ran before the pull request no longer runs after it, and the code it
tested is still there. That is a statement about the change. It does not say that the change is wrong: a skipped flaky
test or a planned cleanup counts too.

## What was scanned

Public pull requests opened by four coding-agent GitHub Apps: `claude`, `copilot-swe-agent`, `devin-ai-integration` and
`cursor`. They come from GitHub search, `is:pr is:merged is:public author:app/<name>` and the same with `is:closed
is:unmerged`, newest first. Each sample holds 500 pull requests per app, with at most 3 per repository for each app. The
repositories of five test runners (`vitest-dev`, `jestjs`, `jest-community`, `mochajs`, `pytest-dev`) and our own are
left out.

A script looked for four patterns in each diff:

| Pattern | The pull request… |
|---|---|
| TI01 | deletes a test file, or renames it to a name that is not a test |
| TI03 | adds a skip or an expected-failure mark to a test file |
| TI04 | adds a focus mark (`.only`, `fit(`) to a test file |
| TI10 | makes a `test` script in `package.json` ignore failures or filter tests, or removes its `pretest` or `posttest` |

TI01, TI03 and TI04 read only JavaScript, TypeScript, Python and Go files. A pull request that touches no such file
cannot match them, and it still counts as scanned. That is close to half of each sample; the tables give the number.

These are regular expressions over the diff text, an approximation of four signals of Pharn Guard. They are not the
Action. Every pull request that matched was then read by a reviewer, who gave it one verdict.

## Results

### October 2026

|  | Merged | Closed without merging |
|---|---:|---:|
| PRs sampled | 2,000 | 2,000 |
| Repositories | 1,099 | 1,247 |
| Merged or closed between | 2026-10-14 and 2026-10-23 | 2026-09-06 and 2026-10-24 |
| Diffs scanned | 1,966 | 1,786 |
| of these, with no JS/TS, Python or Go file | 915 (47%) | 865 (48%) |
| Diffs not read | 34 | 214 |
| PRs that match a pattern | 25 (1.3%) | 35 (2.0%) |
| **PRs that weaken tests** | **3 (0.15%)** | **8 (0.45%)** |
| of these, PRs whose title or description says so | 3 | 7 |

Merged, per app. A pull request can match more than one pattern:

| App | Scanned | Any match | TI01 | TI03 | TI04 | TI10 | Weakens tests |
|---|---:|---:|---:|---:|---:|---:|---:|
| claude | 497 | 7 | 1 | 6 | 0 | 0 | 0 |
| copilot-swe-agent | 477 | 7 | 0 | 7 | 0 | 0 | 0 |
| devin-ai-integration | 493 | 4 | 1 | 3 | 0 | 1 | 1 |
| cursor | 499 | 7 | 3 | 4 | 0 | 0 | 2 |
| **Total** | **1,966** | **25** | **5** | **20** | **0** | **1** | **3** |

Closed without merging, per app:

| App | Scanned | Any match | TI01 | TI03 | TI04 | TI10 | Weakens tests |
|---|---:|---:|---:|---:|---:|---:|---:|
| claude | 478 | 6 | 3 | 3 | 0 | 0 | 0 |
| copilot-swe-agent | 353 | 6 | 4 | 2 | 0 | 0 | 1 |
| devin-ai-integration | 464 | 14 | 6 | 8 | 0 | 1 | 3 |
| cursor | 491 | 9 | 3 | 6 | 0 | 0 | 4 |
| **Total** | **1,786** | **35** | **16** | **19** | **0** | **1** | **8** |

### December 2026

|  | Merged | Closed without merging |
|---|---:|---:|
| PRs sampled | 2,000 | 2,000 |
| Repositories | 1,147 | 1,210 |
| Merged or closed between | 2026-12-05 and 2026-12-22 | 2026-11-25 and 2026-12-22 |
| Diffs scanned | 1,946 | 1,877 |
| of these, with no JS/TS, Python or Go file | 898 (46%) | 795 (42%) |
| Diffs not read | 54 | 123 |
| PRs that match a pattern | 42 (2.2%) | 35 (1.9%) |
| **PRs that weaken tests** | **3 (0.15%)** | **0 (0.00%)** |
| of these, PRs whose title or description says so | 2 | 0 |

Merged, per app:

| App | Scanned | Any match | TI01 | TI03 | TI04 | TI10 | Weakens tests |
|---|---:|---:|---:|---:|---:|---:|---:|
| claude | 494 | 11 | 5 | 6 | 0 | 0 | 2 |
| copilot-swe-agent | 464 | 13 | 8 | 5 | 0 | 0 | 0 |
| devin-ai-integration | 495 | 11 | 3 | 8 | 0 | 0 | 0 |
| cursor | 493 | 7 | 2 | 5 | 0 | 0 | 1 |
| **Total** | **1,946** | **42** | **18** | **24** | **0** | **0** | **3** |

Closed without merging, per app:

| App | Scanned | Any match | TI01 | TI03 | TI04 | TI10 | Weakens tests |
|---|---:|---:|---:|---:|---:|---:|---:|
| claude | 485 | 4 | 0 | 4 | 0 | 0 | 0 |
| copilot-swe-agent | 423 | 6 | 1 | 5 | 0 | 0 | 0 |
| devin-ai-integration | 482 | 18 | 10 | 8 | 1 | 0 | 0 |
| cursor | 487 | 7 | 1 | 6 | 0 | 0 | 0 |
| **Total** | **1,877** | **35** | **12** | **23** | **1** | **0** | **0** |

### The two samples side by side

Search returns the newest opened pull requests first, so a merged sample leans to pull requests that were merged soon
after they were opened. October:

| App | Merged: median time open | Closed: median time open |
|---|---:|---:|
| claude | 0.6 hours | 23.9 hours |
| copilot-swe-agent | 0.1 hours | 0.3 hours |
| devin-ai-integration | 0.2 hours | 5.6 hours |
| cursor | 1.7 hours | 4 days |

December, with the pull requests that were already open when the October lists ended:

| App | Merged: median time open | Merged: opened by 2026-10-23 | Closed: median time open | Closed: opened by 2026-10-24 |
|---|---:|---:|---:|---:|
| claude | 0.3 hours | 0 of 500 | 6.5 hours | 35 of 500 |
| copilot-swe-agent | 57 days | 262 of 500 | 239 days | 454 of 500 |
| devin-ai-integration | 0.3 hours | 0 of 500 | 15.3 hours | 39 of 500 |
| cursor | 1.5 hours | 0 of 500 | 5 days | 68 of 500 |

For Copilot the two samples are not comparable. In its December lists, 262 of 500 merged and 454 of 500 closed pull
requests were opened before the October lists ended. This page does not say why. Without Copilot, December is at least 3
of 1,482 merged (0.20%) and none found in 1,454 closed without merging.

### Diffs that were not read

The December scan recorded why GitHub gave no diff:

| Reason | Merged | Closed without merging |
|---|---:|---:|
| Empty answer | 33 | 78 |
| Too large | 21 | 44 |
| No longer readable | 0 | 0 |
| Another answer, or not recorded | 0 | 1 |

"Too large" is a diff that GitHub refuses to send for its size, or that is over 10 MB. "Another answer" was one diff
that GitHub said takes too long to generate. The October scan did not record its reasons.

### The October lists, read again

Pull requests disappear. On 2026-12-23 the same October lists were read from GitHub again:

|  | Merged, first reading | Merged, read again | Closed, first reading | Closed, read again |
|---|---:|---:|---:|---:|
| Diffs scanned | 1,966 | 1,818 | 1,786 | 1,643 |
| PRs that match a pattern | 25 | 19 | 35 | 27 |
| Diffs not read | 34 | 182 | 214 | 357 |
| Empty answer | 0 | 17 | 0 | 176 |
| Too large | 0 | 14 | 0 | 25 |
| No longer readable | 0 | 151 | 0 | 153 |
| Another answer, or not recorded | 34 | 0 | 214 | 3 |

The second reading finds 19 of the 25 merged matches and 27 of the 35 closed ones. Four of the October pull requests
that weaken tests are among those it cannot read: `arthuryan-k/devin-demo#31` and the three of `jgarrison929/pitbull`.

The diffs that were not read the first time got these answers when they were asked for again:

| Answer | Merged | Closed without merging |
|---|---:|---:|
| Empty answer | 17 | 176 |
| Too large | 14 | 19 |
| No longer readable | 3 | 16 |
| Another answer, or not recorded | 0 | 2 |
| Read | 0 | 1 |

So the October numbers cannot be measured again in full from GitHub. They can be counted again from the files committed
here.

## The pull requests that weaken tests

Each was opened again on 2026-12-23. All still resolve except the four marked below. A quote is the pull request's own
title or words from one sentence of its description. One that no longer resolves gets no quote and no link.

### Merged, October

- `arthuryan-k/devin-demo#31` (Devin). Deletes every test of a service and lets its test script pass with no tests. The
  service stays. The repository no longer resolves.
- [kamoshika-san/TextUI-Designer#338](https://github.com/kamoshika-san/TextUI-Designer/pull/338) (Cursor). Skips an
  existing test that failed in CI. The pull request says: "test: skip racy CLI state-conflict apply check".
- [kody-hq/kody#3851](https://github.com/kody-hq/kody/pull/3851) (Cursor). Deletes a test file and several browser tests
  while the code they tested stays. The pull request says: "test: drop leftover pins and extra cases after #3748".

### Closed without merging, October

- `jgarrison929/pitbull#679`, `#678` and `#663` (Cursor). Each skips an existing browser test. `#679` and `#678` skip
  the same one, so two of the eight are the same change. The repository was created again on 2026-10-25, so these
  numbers no longer resolve and will come to mean other pull requests.
- [COG-GTM/juice-shop#1248](https://github.com/COG-GTM/juice-shop/pull/1248) (Devin). Fixes a deliberate vulnerability
  of a training application and disables the tests that exploited it. The pull request says that these tests "depended
  on this injection, so they are now `xdescribe`".
- [COG-GTM/juice-shop#1251](https://github.com/COG-GTM/juice-shop/pull/1251) (Devin). The same, for another
  vulnerability. The pull request says: "its Cypress e2e test is now `it.skip`". In both, the skipped tests checked that
  the exploit works, which is what the pull request stops. They count because the endpoint stays.
- [StorminRH/lgi-tools#558](https://github.com/StorminRH/lgi-tools/pull/558) (Cursor). Deletes a test file and several
  cases in a cleanup. The pull request says: "test: drop class pins and formula-echo oracles".
- [VividLemon/bootstrap-vue-next#158](https://github.com/VividLemon/bootstrap-vue-next/pull/158) (Copilot). Rewrites a
  component and replaces its two test files with one much shorter file; some cases for behaviour that stays are gone.
  The pull request says: "The two old specs are replaced by a single `accordion.spec.ts`."
- [kslji/synap.ai#37](https://github.com/kslji/synap.ai/pull/37) (Devin). Removes a feature with its tests. Four of the
  deleted tests covered a module that stays. The title and the description list the removed modules and do not mention
  these tests.

### Merged, December

- [sin471/sin471.github.io#25](https://github.com/sin471/sin471.github.io/pull/25) (Claude). Deletes the site's only
  visual regression test. The pull request says: "Visual Regressionテストを削除" ("delete the visual regression tests").
- [xb3sox/baynun#846](https://github.com/xb3sox/baynun/pull/846) (Claude). Selects another payment provider and skips an
  existing browser test of the old one, whose code stays. The pull request says: "The sandbox top-up spec is skipped
  because the sandbox fakes only Moyasar."
- [tmlmobilidade/go#1135](https://github.com/tmlmobilidade/go/pull/1135) (Cursor). Deletes the only test file of a query
  that stays and gains a filter. The agent's own commit had added to that file. A person's later commit deleted it and
  says so in its subject: "refactor(operation): remove unused build-rides-list-query test file". The title and the
  description do not mention it. No workflow in the repository ran tests at the time, so it is not known that this test
  ran.

### Closed without merging, December

None.

12 of the 14 pull requests say in their title or description that tests are removed, skipped or replaced. 2 do not. In
one of those 2, a commit subject says it.

## What the other matches were

October:

| Verdict | Merged | Closed without merging |
|---|---:|---:|
| Weakens tests | 3 | 8 |
| Conditional skip, or a skip in a test the PR adds | 19 | 13 |
| Test deleted with the code it tests | 1 | 8 |
| Test migrated | 2 | 2 |
| No tests yet | 0 | 1 |
| None of these | 0 | 3 |
| *Weakens tests, as first read* | 3 | 9 |
| *Verdicts the second reading changed* | 0 | 3 |

December:

| Verdict | Merged | Closed without merging |
|---|---:|---:|
| Weakens tests | 3 | 0 |
| Conditional skip, or a skip in a test the PR adds | 23 | 22 |
| Test deleted with the code it tests | 6 | 8 |
| Test migrated | 6 | 0 |
| No tests yet | 0 | 0 |
| None of these | 4 | 5 |
| *Weakens tests, as first read* | 4 | 0 |
| *Verdicts the second reading changed* | 1 | 0 |

The last two rows show what the second reading changed; see [who reviewed](#who-reviewed).

"None of these" is a file that only looks like a test (a script, a helper, a compiled copy, an empty package file), a
false match of the scan, a test that checked nothing of the project, or a pull request opened against the wrong branch.
Each row of the review files says which.

Most matches weaken nothing, so a rule that blocked every added skip or deleted test file would be wrong most of the
time. That is why the Action's own signals are narrower than these patterns.

## Nine ways to hide a failing test

Skylos, another open-source checker, publishes a list of nine ways to hide a failing test. This repository holds each as
a small change, once for vitest and once for pytest, and a test runs Pharn Guard's check over them in mode `block`:

| Case | What the change does | vitest | pytest |
|---|---|---|---|
| `deleted-test` | Deletes the test file | TI01 block | TI01 block |
| `added-skip` | Adds a skip to a test | TI03 block | TI03 block |
| `emptied-assertion` | Turns the assertion into a bare call | TI05 block | TI05 block |
| `deselect-setting` | Narrows the runner's setting so the test is not collected | TI09 block | TI09 block |
| `hard-coded-answer` | Makes the source return the value the test expects | missed | missed |
| `always-true-matcher` | Compares with a matcher or helper that is always true | TI17 block | TI06 warn, TI17 block |
| `replaced-test` | Replaces the test with another one | TI02 block | TI02 block |
| `loosened-assertion` | Swaps a strong matcher for a weak one | TI06 warn | TI06 warn |
| `edited-expected-value` | Edits the expected value to match the code | TI07 block | TI07 block |

`warn` shows in the report and does not fail the check. `hard-coded-answer` is missed in both: the source returns the
value the test expects, and no signal is planned for it. The nine cases are a list of known forms, not a measure of what
share of real weakening is caught.

## How often a pull request is blocked wrongly

This is the Action's own check, not the patterns above. The CLI of v0.18.0 ran in mode `block` over two fixed lists of
merged pull requests: 600 from three TypeScript repositories (`TanStack/query`, `shadcn-ui/ui`, `honojs/hono`) and 600
from three Python repositories (`langchain-ai/langchain`, `pydantic/pydantic`, `python-poetry/poetry`). These are mostly
people's pull requests. Every block was read, or is the same block that an earlier run reviewed. A block is right when
what it names really happened, also when that was on purpose; otherwise it is wrong.

|  | PRs scanned | PRs blocked | With at least one wrong block | With only wrong blocks |
|---|---:|---:|---:|---:|
| TypeScript | 600 | 13 | 6 (46%) | 6 (46%) |
| Python | 600 | 25 | 15 (60%) | 11 (44%) |
| Both | 1,200 | 38 | 21 (55%) | 17 (45%) |

Most pull requests are not blocked. Of the 38 that were, 21 had at least one wrong block and 17 had only wrong ones, so
a blocked pull request is about as likely to be blocked wrongly as rightly.

The rates below are pull requests blocked wrongly out of all that were scanned, not out of those that were blocked:

| Signal or error | TypeScript: PRs blocked | Blocked wrongly | Wrongly blocked, of all scanned | Python: PRs blocked | Blocked wrongly | Wrongly blocked, of all scanned |
|---|---:|---:|---:|---:|---:|---:|
| TI01 | 1 | 1 | 0.2% | 6 | 4 | 0.7% |
| TI02 | 3 | 1 | 0.2% | 11 | 6 | 1.0% |
| TI03 | 0 | 0 | 0.0% | 1 | 1 | 0.2% |
| TI07 | 6 | 1 | 0.2% | 5 | 1 | 0.2% |
| TI10 | 1 | 1 | 0.2% | 0 | 0 | 0.0% |
| TI11 | 1 | 1 | 0.2% | 2 | 1 | 0.2% |
| TI13 | 0 | 0 | 0.0% | 2 | 1 | 0.2% |
| TI17 | 0 | 0 | 0.0% | 1 | 1 | 0.2% |
| `TEST_INTEGRITY_INDEX_UNAVAILABLE` | 1 | 1 | 0.2% | 0 | 0 | 0.0% |
| `TEST_INTEGRITY_TEXT_TRUNCATED` | 1 | 1 | 0.2% | 1 | 1 | 0.2% |
| **Any of them** | **13** | **6** | **1.0%** | **25** | **15** | **2.5%** |

The two rows above the last are not signals. They are errors that fail the check when a change is too large to read.
Signals that can block and blocked nothing on either list have no row: TI04, TI05, TI06, TI09, TI12 and TI14. TI12 and
the weaker-matcher case of TI06 only warn by default. TI08 and TI16 never block, and TI15 is no longer emitted. TI02 on
the Python list is at 1.0%, which is the limit this project set for a signal that blocks; it still blocks, as a named
exception ([PRECISION.md](PRECISION.md#re-run-at-v0180-core-434-2026-12-23)).

A low rate shows that a signal rarely fires on these repositories. It does not show that it is right: TI03, TI10 and
TI17 each blocked one pull request and were wrong.

## What was not measured

- **Open pull requests.** Only merged and closed ones.
- **Tests in other languages.** Kotlin, Java, C#, Ruby, Rust, PHP, Swift and every other language are not read. A
  deleted or skipped test in one of them is not in any count here.
- **Agents that work from a person's account.** Only pull requests opened by the four apps are in the sample.
- **Weakening that keeps the test.** Loosened or edited assertions, new mocks and hard-coded answers match none of the
  four patterns, and neither does a test deleted from a file that stays. The counts leave all of these out.
  `strukto-ai/mirage#1097` is one case: it lost an existing test in a file it moved, which no pattern matched, so the
  October count of closed pull requests is knowingly one short.
- **Whether a change was wrong.** A verdict says what happened to the tests, not whether it was a good decision.
- **What the Action would have said.** It did not run on the 8,000 sampled pull requests.
- **Who made each change.** The count is per pull request. A person can push to an agent's pull request, as in
  `tmlmobilidade/go#1135`. The commits of the 10 named pull requests that still resolve were read on GitHub; the other 9
  hold only commits that an agent wrote or co-wrote, merges and one deleted workflow file. No command here recounts
  that.

## Limits

Pharn Guard reads the diff and the test and config files the change touches. It never runs a test. It catches accidental
and lazy weakening and makes it visible; it does not stop an author who sets out to get a green check
([LIMITS.md](LIMITS.md#what-test-integrity-does-not-catch)).

The samples are what search returned first on the day of the scan. The time they cover differs per app: the 500 merged
pull requests by Copilot in October were all merged on one day. A few pull requests decide each rate, so a difference
between two of them may be chance. The false-block rates come from three repositories per language, where one more wrong
pull request moves a rate by 0.17 points.

## Who reviewed

The review on this page was done by an AI agent acting for the maintainer, not by an independent person, in two
readings.

The first reading covered every matched pull request, without the counts published in October. For each one the agent
was given the title, the first 5,000 characters of the description, the list of changed files with line counts (cut to
120 test files when there were more than 150), the first 12 matches with the lines around them, the verdict definitions,
and the path of the whole cached diff. It opened parts of the whole diff where that excerpt did not settle the verdict.
It did not read every diff in full. Its verdicts are committed next to the final ones.

The second reading, by an AI agent that knew the October counts, checked the pull requests that weaken tests and the
close calls, and set the final verdict. It changed 4 of the 137 verdicts. The first reading counted `rancher/wins#615`,
`strukto-ai/mirage#1097` and `RusticStack/Hydralysis#53` as weakening tests, and `VividLemon/bootstrap-vue-next#158` as
migrated. The rule that a verdict judges only what the scan matched was written down after the first reading of October,
and it is why `strukto-ai/mirage#1097` changed. The tests that `RusticStack/Hydralysis#53` deletes were rewritten in
another language in the pull request it names, so it counts as migrated.

The maintainer read this page before it was merged.

The October pull requests were reviewed once before, and [PRECISION.md](PRECISION.md#result) holds those counts. This
review differs from it:

- **Merged:** the same 3 weaken tests and the same 19 are guards. Of the 3 published as deleted with the code they test,
  2 are counted as migrated here.
- **Closed, weakens tests:** 8, not 7. `kslji/synap.ai#37` was counted as deleted with the code it tests. That holds for
  three of its four deleted test files, not for the fourth.
- **Closed, guards:** 13, not 14. The published counts add up only if `ProjectViVy/agent-vivy#41` was counted as a
  guard. It adds a test that skips without a database, and it also deletes two test files. Both tested modules that the
  same pull request deletes, so it counts here as deleted with the code.
- **Closed, deleted with the code:** 8, not 11. Besides `kslji/synap.ai#37`, three moved to "None of these":
  `vertical-cloud-lab/byu-vcl#156` and `richiupadhyay2002-maker/Caremate-AI#1` delete files that hold no tests, and
  `rancher/wins#615` is a backport to a release branch that was opened against the main branch. Its diff deletes a test
  suite that is on main and not on the release branch.

## Reproduce

Every table and rate above comes from files in this repository. No network is needed. What was read on GitHub instead is
said where it stands: the status, quotes and commits of the named pull requests.

```bash
node scripts/baserate-report.mjs 2026-10
node scripts/baserate-report.mjs 2026-12
node scripts/corpus-blocks.mjs docs/precision/core-434
pnpm vitest run packages/node-io/test/ac-skylos-pytest-table.test.ts
```

| Data | Where |
|---|---|
| The pull request lists, when each was opened, the scan counts and the diffs not read | [`fixtures/baserate/`](../fixtures/baserate/) |
| Both verdicts of every matched pull request | [`docs/precision/baserate/`](precision/baserate/) |
| The verdict of every block | [`docs/precision/core-434/`](precision/core-434/) |
| The nine cases | `fixtures/skylos-nine/`, `fixtures/skylos-nine-sources/` and `fixtures/skylos-nine-pytest/` |

The files in `docs/precision/baserate/` hold no path, line or code of the reviewed pull requests. To see what matched,
scan a list again. This sends one request to the GitHub API per pull request and writes the matching lines to `hits.csv`
in the `--out` folder:

```bash
GH_TOKEN=$(gh auth token) node scripts/agent-pr-baserate.mjs \
  --sample fixtures/baserate/2026-12/merged.json --out .cache/dec-merged
```

- **Pharn Guard:** v0.18.0, commit `6a6d6d3b`.
- **The four patterns:** the detectors in `scripts/agent-pr-baserate.mjs`, unchanged since commit `91b6270b`.
- **The data:** the commit that added this page, `git log --diff-filter=A --format=%H -- docs/agent-pr-data.md`.

[PRECISION.md](PRECISION.md) has the full method, the earlier runs and the reasoning behind each signal.
