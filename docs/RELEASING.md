# Releasing Pharn Guard

A maintainer decides when to release and what the version is. A release is an exact Git tag
`vX.Y.Z` on `main` plus its GitHub Release; consumers reference it as
`uses: pharn-dev/pharn-guard@vX.Y.Z`, or better, by the tag's commit SHA. The release also publishes the CLI to npm as
`pharn-guard` (the package was `pharn-gate` through 0.14.0, and is deprecated under that name).

## Tag policy

- **Exact versions only.** Pharn Guard does not publish moving major tags such as `v0` or `v1`; the
  same policy as the other pharn-dev repositories.
- **Tags never move and are never deleted.** The `release-tags` ruleset
  ([`.github/rulesets/release-tags.json`](../.github/rulesets/release-tags.json)) forbids updating,
  force-pushing or deleting any `v*` tag, with no bypass. A broken release is fixed by releasing a
  new patch version.
- **Tag creation is not restricted.** Anyone with write access can create a `v*` tag by hand, and it
  is then permanent. Create release tags only through `release.yml`. No ruleset limits creation to
  the release job: GitHub does not accept the GitHub Actions integration as a bypass actor
  ([`SECURITY.md`](../SECURITY.md), Release integrity).
- **Tags are not signed.** Release tags are created by the `Release publish` job through the GitHub
  REST API (`git/refs`), so they are lightweight and not signed: there is no tag signature to
  verify. The `main` ruleset's signed-commits rule covers commits, not tags. The integrity control
  is the commit SHA: consumers should pin the full commit SHA the tag points at, not the tag name,
  and can check that the commit is on `main` and that its bundle rebuilds from the sources
  ([Verify the release](#verify-the-release)).
- **Before 1.0, a breaking change bumps the minor version** (0.1.x → 0.2.0). Within one report
  schema version, fields are only added and message codes are never renamed.

**v0.2.0 is a breaking release for report consumers.** It ships Report v2 (`schema/report.v2.json`):
`schemaVersion` becomes the number 2 (Report v1 used the string "1"), and the report gains optional top-level
objects (`testIntegrity`, and `meta` from the Action). Every v1 field except `schemaVersion` keeps its name, type and meaning, but
`schema/report.v1.json` has `additionalProperties: false`, so a v2 report does not validate against it. Tools
that validate `report.json` must switch on `schemaVersion`. Inputs, outputs and message codes are unchanged.

## Inputs, outputs and message codes

Consumers pin a release and let Dependabot or Renovate bump it, so a bump must not break a workflow
that worked on the previous release. Before 1.0 the rules are:

- **Never removed.** No Action input or output, CLI flag or report message code is removed in 0.x.
  `packages/action/test/input-aliases.test.ts` lists every shipped input and output and fails when
  one disappears from `action.yml`; message codes are held by `schema/report.v1.json`,
  `schema/report.v2.json`, the append-only `fixtures/release/codes.txt` and the golden tests.
- **Renames keep the old name for at least one minor release.** A renamed input stays declared in
  `action.yml` and is mapped to its new name in `INPUT_ALIASES` (`packages/action/src/run.ts`). The
  old name keeps working and logs a `core.warning` saying to rename it; when both names are set, the
  new one wins and the warning says the old one is ignored. The old name may be dropped only in a
  later minor release than the one that renamed it, and its removal is a breaking change listed in
  the changelog. A renamed CLI flag keeps its old spelling under the same rule. Message codes are
  never renamed (Report v1 and v2).
- **A changed default is a breaking change.** It ships only in a minor release, under **Changed** in
  `CHANGELOG.md`, with the old behaviour named and how to get it back (usually by setting the input).
- **The comment and summary layout may change** in any release; tools should read `report.json`
  (the `report-path` output), not the markdown.
- **The logo is pinned to a commit.** When `docs/assets/pharn-logo.svg` changes, a PR after it merges sets `LOGO_COMMIT` in `packages/core/src/render/logo.ts` to that merge commit's full SHA,
  so comments already posted keep their image.

## The 1.0 contract

**Not in force yet.** This section is what v1.0.0 will promise for every 1.x release. 1.0 is not out: until it is, the
rules above apply.

A workflow, a script or a service that relies on nothing under [What is not frozen](#what-is-not-frozen) and works with
one 1.x release works with every later 1.x release, and a verdict means the same thing in both. A change that breaks
this needs a new major version.

### What cannot change within a major version

| Surface | What is frozen |
| --- | --- |
| The Action (`action.yml`) | The path `pharn-dev/pharn-guard`, every input and output name, the values an input accepts, its default, and what an output holds. The paths searched when no coverage file is named are part of the default of `coverage-file` ([Action reference](action.md)) |
| The CLI | The npm package and the command `pharn-guard`, its commands `check` and `test`, and every flag of each, with the values it accepts and its default. `check` exits `0` (pass or warn), `1` (fail) or `2` (usage or runtime error). `test` exits with the wrapped command's own code (128 + n when signal n stopped it), `0` when only quarantined tests failed or when the base-only swap check wrote its report, and `2` for a usage error, when the command cannot be started, or when the base-only swap check wrote no report |
| `.pharn/ci.yml` | The path, every key, and the rule by which each key meets the flag or input, as [Config](config.md) lists them. Most keys only tighten; `coverage.exclude` adds to the workflow's list |
| Message codes | Every code in the [code table](output.md#report-v2), the two that are no longer emitted included (`TEST_INTEGRITY_TI15`, `SETUP_STALE_SI04`) |
| Signal and rule ids | Every id in the table below. An id is never given another meaning, also when nothing emits it any more |
| Default levels | The table below |
| Report v2 | [`schema/report.v2.json`](../schema/report.v2.json) and the [`schema/report.v1.json`](../schema/report.v1.json) it refers to. The file `pharn-guard test --swap-report` writes, and `check` and the Action read, is its `swapCheck` object |
| The upload | [`schema/upload-meta.v1.json`](../schema/upload-meta.v1.json), and the archive's file names: `report.json`, `meta.json` and the optional `junit/results.xml` ([Versions](upload.md#versions)) |
| The documents it reads | [`schema/policy.v1.json`](../schema/policy.v1.json), [`schema/fix-task.v1.json`](../schema/fix-task.v1.json) and [`schema/task-contract.v1.json`](../schema/task-contract.v1.json), and the file `--quarantine-file` names, a JSON array of test ids: a document that is valid stays valid and keeps its meaning |
| Words in a pull request | The commit trailers `Pharn-Incident`, `Pharn-Fix-Task` and `Pharn-Agent`, the labels `agent`, `ai-generated`, `pharn/incident-<id>` and `pharn/contract-approved`, and the block name `pharn-task-contract` |

In a schema, frozen means: no field is removed, renamed or retyped, an optional field does not become required or the
other way round, no new field is required, no value is removed from a list, and no pattern, limit or condition changes.
Only a list that can grow gains a value ([How something is added](#how-something-is-added)). Ids are such a list, also
where a pattern or a constant holds them: it may take a new id, and it still takes every id it took before. A new id may
bring a condition of its own, for that id only.

**What a level means.** `block` is an `error` message and makes the verdict `fail`. `warn` turns a `pass` into a `warn`.
`info` never changes the verdict. `off` reports nothing. The default is the level a finding has when no input,
`.pharn/ci.yml` or org policy sets another:

| Default level | Ids |
| --- | --- |
| `block` | TI01 to TI07, TI09 to TI11, TI13, TI14, TI17; PI01; D01, D04, D05; S01 to S09; P01 to P06, P08, P09, P11, P13, P14 |
| `warn` | TI08, TI12; PI02 to PI05; SI01 to SI03; D02, D03; S10; SC02, SC03; P07, P10 |
| `info` | TI16; S11 |
| `off` | P15, P16 |
| `none` | TI15, SI04, P12 |

- The test-integrity signals at `block` have that level in the mode `block`. The mode `warn`, the default, caps them at
  `warn`.
- The table gives the highest level an id has by default. Some findings of an id have a lower one, such as TI02 for a test
  with a computed name; the page of each check says which.
- P10 is `block` when the workflow says `policy: required`. P11 and P14 report nothing until the policy lists protected
  paths or sets a cap. P15 is at most `warn`: `policy.rules.P15: block` applies as `warn`.
- An unattended fix is the exception. The policy key `agents.unattended_fixes` holds it to P13, P14, P15, P16 and SC03
  at `block`, with caps for P14 where the policy sets none ([Unattended fixes](unattended-fixes.md)).
- `none` is an id that stays valid and that nothing emits.

Raising or lowering a default level is a breaking change. So is changing the level that the
[code table](output.md#report-v2) gives a message whose code stands for no id, such as `COVERAGE_FILE_MISSING`.

**The fields of the loop.** pharn-loop and pharn.dev read these, and the tables above cover them. They are named here so
that nobody takes them for internal:

- `meta.fixes`: the incidents a pull request says it fixes, in the report and in `meta.json`.
- `swapCheck.result` of the swap check: `proof`, `tests-do-not-detect-change`, `no-proof` and `not-applicable`, with the
  codes in `swapCheck.reason` and in each case's `outcome` (`cannot-run` is in both).
- `spec`: the task contract a run read, with its `source` (`app`, `description`, `file` or `none`), and the signals SC02
  and SC03 with their policy keys `spec.signals.SC02` and `spec.signals.SC03`.
- The policy rules P15 and P16, with `agents.task_contract` and `agents.task_contract_exempt`.
- The policy key `agents.unattended_fixes` and the report's `spec.fixTask`.

### How something is added

A minor release may add an input, an output, a flag, a config key, a field, a code, an id, an optional file in the
upload's archive, or a value that an input or a list that can grow takes. A patch release only fixes.

- **A field is optional**, is described in the schema, and does not change `schemaVersion`.
- **A message code** gets a row in the code table of [`output.md`](output.md#report-v2), and **an id** a row in its check's
  page and in the table above.
- **A new signal or rule arrives at `warn`, `info` or `off`**, never at `block`: an update does not fail a pull request
  for something no release looked for before.
- **Lists that can grow:** message codes, ids, fix kinds, setup kinds, reasons, swap check case outcomes, sources, tool
  names, agent tools, programming languages, test runners, coverage formats, package ecosystems and run events. A consumer
  treats a value it does not know as unknown, not as an error. **Every other list is closed**, such as verdicts, levels,
  severities, modes, statuses, states and `swapCheck.result`: a new value there needs a new major version.
- **The schemas are closed** (`additionalProperties: false`), so an older copy refuses a newer report. Validate a report
  with the schema of the release that wrote it, or ignore the keys you do not know.
- **A document written for a newer release may be refused by an older one.** That holds for a policy file, a task
  contract, a fix task and a swap report that use a newer key or value. Update Pharn Guard first. An app policy is the
  exception: its unknown keys are skipped and named in one `POLICY_KEYS_UNKNOWN` message.

Any other change to what is frozen needs a new major version. A schema that has to break gets a new file, such as
`schema/report.v3.json`, and the old file stays in the repository.

### What is not frozen

- The layout and the wording of the pull request comment (its marker `<!-- pharn-guard -->` and scope line included), the
  job summary, the CLI's text output and the logs, and the logo. An update still finds the comment an older one wrote.
- The text of a message, a `detail` and a `fix.hint`. Branch on codes and ids, never on text.
- Which changes a signal finds. A false alarm that is fixed or a miss that is closed is a bug fix, listed in the
  changelog, so the same change can get another verdict from a later release.
- Which pull requests count as an agent's: the list of known agents can grow ([Agent PRs](output.md#agent-prs)). The
  labels and the trailer in the table above stay.
- The cap that applies P15 at `warn` when a policy asks for `block`. A later release may lift it, once P15 is measured to
  block fewer than 1 % of pull requests falsely ([P15](policy.md#p15-a-fix-must-change-a-test-that-exercises-it)).
- Run time, memory use and the numbers in [`PRECISION.md`](PRECISION.md).
- The Node version the Action runs on (`runs.using`), which follows the versions GitHub supports, and the oldest Node, git
  and Python that work ([CLI](cli.md), [Test integrity](checks/test-integrity.md)).
- The environment variables it reads. They are the runner's and the system's; Pharn Guard has none of its own.
- The code: the bundles, and the `packages/*` modules, which are not published as a library.
- What pharn.dev does with an upload or a request, and how the Action asks: the routes under `/api/v1`, their parameters
  and what an answer holds around the documents above, whatever origin `app-url` names.

### The old names at 1.0

The recorded decision on the rename to `pharn-guard` (2026-12-15) says: "The old names stay accepted as aliases until
1.0". It names the two commands, `tool.name` where pharn.dev takes an upload, and the comment markers. Only the end of
the commands was published, so only they end at 1.0. No 0.x release drops an old name. At 1.0:

| Old name | What happens |
| --- | --- |
| The commands `pharn-gate` and `pharn-ci` | 1.0.0 is the release that ends them. The CLI docs and the changelog have said so of `pharn-ci` since 0.14.0 and of both since 0.15.0, and the README of both since 0.16.0. The npm package of 1.0.0 installs `pharn-guard` only, and its changelog lists both under **Removed** |
| The npm packages `pharn-gate` (up to 0.14.0) and `pharn-ci` (up to 0.13.0) | Nothing changes: deprecated, still installable, no new version |
| `tool.name` `pharn-gate` and `pharn-ci` | Still valid in Report v2 and in the upload's `meta.json`, because a schema value is never removed within a version. Whether pharn.dev still takes them is not decided here |
| The comment markers `<!-- pharn-gate -->` and `<!-- pharn-ci -->` | Still found, so an old comment is updated and not doubled. The decision named 1.0 for them, but no published text did, so they outlive 1.0 and stay until a changelog states their end |
| The input `fail-on-threshold` | Still read as `fail-on-verdict`, with its warning. No release is stated for its end, so it stays through 1.x |
| The folder in `$RUNNER_TEMP/pharn-gate/report.json` | Stays. Read the `report-path` output, not the path |
| `uses: pharn-dev/pharn-gate@…` and `uses: pharn-dev/pharn-ci@…` | Not covered: they work through GitHub's redirect for a renamed repository, which GitHub does not promise for actions. Use `pharn-dev/pharn-guard` |

### How the contract is held

`packages/core/test/contract.test.ts` and `packages/cli/test/contract-cli.test.ts` run in `ci`. They compare the tree with
three committed records, which are edited by hand and never written by a test or a script:

- `fixtures/release/contract-names.txt`: inputs, outputs, commands, flags, exit codes, config keys, message codes, ids and
  default levels;
- `fixtures/release/contract-schemas.txt`: every path of the six schemas, with what constrains it;
- `fixtures/released-outputs/`: the reports and upload bundles of every released version, copied from its tag. Each still
  validates against today's schemas, or the test names the difference and its reason.

A line that is missing from the tree fails the test, and so does a schema change that is not allowed above. An added name,
an optional field or a value added to a list that can grow passes. The release PR adds its line (step 1 below). A new
setting of `.pharn/ci.yml` also fails `pnpm lint` until `packages/core/test/contract-names.ts` has a file that sets it.

**Until 1.0 the records follow the rules that apply now.** A PR that changes a default or a default level, or something no
release has shipped yet, edits its line in the same PR and says why. From 1.0 on, only what the contract allows edits a
line.

The default levels are compared with the code too: with the constants of a check, and for the test-integrity signals and
the policy rules with one change per id. That covers the highest level of an id. The findings that have a lower level, the
caps and exceptions listed under the table and the levels of an unattended fix are held by the tests of each check.

These parts have no line in a record: the exit codes of `test`, the defaults that only the code sets, the values an input
or a flag accepts, what an output holds, the level of a message whose code stands for no id, the words in a pull request
and the archive's file names. Only the tests of each part look at them, so a change there needs a reviewer who knows this
contract.

## Cutting a release

1. **Prepare a PR** titled `chore: release X.Y.Z`. The version bump edits exactly these files, and no other
   file holds the version:

   | File | What changes |
   | --- | --- |
   | `package.json` (root) | `"version": "X.Y.Z"`: **the one source**. `scripts/bundle.mjs` and `vitest.config.ts` compile it into `VERSION` (`packages/core/src/version.ts`, which holds no literal), so the report's `tool.version`, the upload's `meta.json`, the pharn.dev User-Agent, `pharn-guard --version` and the comment footer follow it. |
   | `packages/core/package.json`, `packages/cli/package.json`, `packages/action/package.json`, `packages/node-io/package.json` | `"version": "X.Y.Z"`, equal to the root (`version.test.ts`). `release.yml` reads the action's. |
   | `CHANGELOG.md` | the new `## [X.Y.Z] - YYYY-MM-DD` heading (below). |
   | `README.md` | the `uses: pharn-dev/pharn-guard@vX.Y.Z` line of the workflow under Quick start, and the **Status** line under the quick start. |
   | `docs/action.md` | the two `uses: pharn-dev/pharn-guard@vX.Y.Z` lines (the workflows under "Fork PRs: comment from workflow_run"). |
   | `examples/loop/pharn-guard-loop.sh` and `docs/loops.md` | the default `npx --yes pharn-guard@X.Y.Z` of the script, in the file and in the page's copy (`packages/cli/test/ac-loop-example.test.ts`). |
   | `packages/action/dist/index.js` | derived: rebuilt by `pnpm build`. |

   The docs-contract test (`packages/core/test/docs-contract.test.ts`) fails when a release pin under `README.md`,
   `SECURITY.md`, `CONTRIBUTING.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`, `docs/` or `examples/`, or the newest
   release heading of `CHANGELOG.md`, names another version than the root `package.json`. A SHA pin may name the
   previous release until the PR after the tag (step 5). No test file carries a version in its name, so a release
   renames none.
   - In `CHANGELOG.md`, move the `[Unreleased]` entries under a new `## [X.Y.Z] - YYYY-MM-DD`
     heading, with the one-line date note beneath it, and leave an empty `## [Unreleased]` with
     `### Added`, `### Changed` and `### Security` above it.
   - **Set the CHANGELOG date.** The maintainer replaces the `YYYY-MM-DD` placeholder with the
     release date, and deletes the date note beneath the heading so the extracted release notes do
     not carry it, before running the release workflow. `Release verify` refuses the release unless
     the heading is exactly `## [X.Y.Z] - <date>` with a real date and its notes contain neither
     `YYYY-MM-DD` nor the date note (`scripts/check-release-notes.mjs`).
   - **Update the pins and the Status note** in `README.md`, `docs/action.md`,
     `examples/loop/pharn-guard-loop.sh` and `docs/loops.md` as the table says, and rewrite the README's **Status**
     note so it names the new release.
   - **Append the new message codes.** Add every Report v2 message code this release adds to
     `fixtures/release/codes.txt`, under a `# vX.Y.Z` line, and never remove or reorder an earlier line.
     `packages/core/test/report-v2-compat.test.ts` fails when a listed code is no longer a `MessageCode`, no longer
     valid in a message `schema/report.v2.json` checks, or no longer has a row in the code table of `docs/output.md`.
   - **Add the new names and fields to the contract's records.** Add what this release adds to
     `fixtures/release/contract-names.txt` and `fixtures/release/contract-schemas.txt`
     ([How the contract is held](#how-the-contract-is-held)). With an empty `[Unreleased]` section,
     `packages/core/test/contract.test.ts` and `packages/cli/test/contract-cli.test.ts` print the lines that are missing.
     Never delete a line; edit one only for a change the contract allows, such as a new value in a list that can grow, or,
     before 1.0, one that [How the contract is held](#how-the-contract-is-held) names, and say so in the PR.
   - **Only for 1.0.0: end the old commands.** Remove `pharn-gate` and `pharn-ci` from the `bin` of
     `packages/cli/package.json` and `scripts/npm-package.mjs`, update the tests that expect them
     (`packages/cli/test/ac-npm-package.test.ts` lists the whole `bin`, `ac-bin-names.test.ts` runs each name), and take
     them out of `README.md`, `docs/cli.md` and `packages/cli/npm-README.md`
     ([The old names at 1.0](#the-old-names-at-10)). Make the sections above say that the contract is in force.
   - Run `pnpm build` (the version is compiled into `packages/action/dist`) and commit the result.
   - **The app accepts the report (the app first).** pharn.dev's intake validates the fields it reads (pharn-app
     `docs/product/ACTION-APP-CONTRACT.md`, "What the intake validates"); a release whose report the deployed app
     refuses gets every upload answered `422 report_invalid` until the app catches up. Before merging, copy the
     `report.json` the release PR's **Dogfood pharn-guard** step wrote (the **Show report** step prints it) into a file,
     and in a pharn-app checkout at the deployed commit run `npm run report:check -- <report.json>`. `accepted` means
     go. A refusal means: change and deploy pharn-app first (re-vendor the schemas, widen the intake), check again,
     then release. A release that only adds a field, a section, a message code, a signal id or a fix kind is accepted
     as it is; a new verdict or level, or a renamed or retyped run-identity field, is not.
   - Merge with all required checks green, then dispatch `release.yml` (steps 2 and 3). The release PR is the
     last change merged before the dispatch: a PR merged in between lands in the tag but not in its dated
     CHANGELOG section (v0.2.0 was tagged four PRs after its release PR, and its dated section was amended
     afterwards). `Release verify` enforces it: it refuses a run whose `HEAD` subject is not
     `chore: release X.Y.Z (#N)`.
2. **Dry run.** Actions → **release** → **Run workflow**, branch `main`, version `X.Y.Z`, leave
   **dry_run** ticked. The `Release verify` job refuses anything but `main`, a strict `X.Y.Z` equal
   to the package version, an untagged version and a non-empty `CHANGELOG.md` section under an
   exactly dated heading, free of the placeholder and the date note. It then runs
   lint, tests and the build, fails if `packages/action/dist` differs from the committed bundle, and
   shows the release notes in the job summary. `Release publish` is skipped.
   - **Smoke in the dry run.** The dry run also runs `node scripts/smoke-release.mjs .` on the committed
     bundle, after the stale-dist check. It builds a throwaway repository from `fixtures/smoke/` and runs the
     bundle against it. A red smoke means no release.
   - **Fork PR check.** Before the release run, open a pull request from a fork against a throwaway
     repository whose workflow uses `pharn-dev/pharn-guard@<the release commit SHA>` on `pull_request`. Check that the
     run is green, that the job summary carries the report, and that no comment is posted: the fork token is
     read-only, so Pharn Guard warns and uses the job summary only. This repository's CI cannot produce a fork PR, so
     this is a manual step.
3. **Release.** Run the workflow again with **dry_run** unticked. After `Release verify` passes,
   `Release publish` waits for approval in the `release` environment (today the maintainer approves
   their own release; see [`SECURITY.md`](../SECURITY.md#maintainer-model-one-person-today)), then
   creates the tag `vX.Y.Z`
   at exactly the commit that was verified and a **draft** GitHub Release with the changelog section as
   its notes. The publishing job has `contents: write` and checks out and installs nothing.
   - **Release smoke.** After `Release publish`, the `Release smoke` job checks out the new tag and runs
     `node scripts/smoke-release.mjs .`. It builds a throwaway repository from `fixtures/smoke/`, runs the tagged
     bundle with no token and no event, and checks the exit code, the `verdict` output, the job summary and the
     footer version. It then runs the same bundle a second time with the network forbidden (the OIDC variables
     point at a closed loopback port, `fetch` always fails, and a synthetic run context lets the org policy and
     the upload reach their token request) and checks that the exit code, the verdict and `report.json` match the
     first run apart from the `meta` only the second run has. A third run is a `push` to the default branch whose
     `before` is the base commit, with comments on: it must make no GitHub API call, record the event `push`, a null
     `prNumber` and both commits in `meta`, and otherwise match the first run. If `Release smoke` is red, do not publish
     the draft; fix it with a new patch release (tags never move).
   - **The npm package.** Two more jobs publish the CLI to npm as `pharn-guard` (CORE-418, renamed in CORE-1218). `Release npm pack` has no
     `id-token` permission: it installs, builds, stages the package with `node scripts/npm-package.mjs <dir>` (the
     bundle, `LICENSE`, the npm README and a `package.json` with no scripts and no dependencies), runs `npm pack`,
     checks the tarball's version and `node <dir>/index.js --version`, and uploads the tarball. `Release npm publish`
     runs after `Release publish`, and not on a dry run. It is the only job with `id-token: write`, it runs in the
     environment `npm-publish`, and it does no checkout and no install. It runs
     `npm publish <tarball> --provenance --access public --ignore-scripts` with Trusted Publishing, so `release.yml`
     keeps no npm token, and it is skipped when the version is already on npm. It needs the Trusted Publisher of
     [One-time setup](#one-time-setup): without it npm refuses the publish with
     `E404 Not Found - PUT https://registry.npmjs.org/pharn-guard`, after signing the provenance statement. Then add the
     Trusted Publisher and re-run the failed job within a day, while the tarball artifact is kept; the tag and the draft
     release stay as they are. A Trusted Publisher that has not published within 2 days of its creation has expired and
     a re-run cannot use it: delete it on npmjs.com, create it again, and re-run.

     **No release publishes `pharn-gate`, the package's name through 0.14.0** (CORE-1210). The owner deprecated every
     version on 2026-12-15, and npm deprecates versions, not the name, so a new version would become `latest` without
     the deprecation. The jobs pack and publish `pharn-guard` only, and the owner never publishes `pharn-gate` by hand.

     **The job publishes since 0.16.0.** On 2026-12-16 it published `pharn-guard` 0.16.0 with a provenance
     attestation (run 49783534278), the first release version it published, with the Trusted Publisher set that day
     (CORE-1224). Before that it failed every time with `E404`
     ([npm/cli#9969](https://github.com/npm/cli/issues/9969)): this repository was created after 2026-07-15, so GitHub gives it OIDC tokens with an immutable subject
     (`repo:pharn-dev@282059132/pharn-guard@1415506954:…`; the owner id and the repository id stayed the same when
     `pharn-gate` was renamed `pharn-guard`), which cannot be switched off. npm's token exchange rejected that subject
     with "package not found", and the job failed with the same `E404` however the Trusted Publisher was set. The 0.14.0 run failed this way three times, the 0.14.1 run once (run
     49542257569) and the `pharn-guard` 0.15.0 run once (run 49569326166). If the job fails with `E404` again, the
     owner publishes the tarball the job could not, by hand and within a day, while the artifact is kept:

     ```bash
     gh run download <run-id> -n npm-tarball -D ~/pharn-guard-X.Y.Z-tgz
     shasum ~/pharn-guard-X.Y.Z-tgz/pharn-guard-X.Y.Z.tgz
     npm publish ~/pharn-guard-X.Y.Z-tgz/pharn-guard-X.Y.Z.tgz --access public --ignore-scripts
     ```

     The `shasum` must equal the `npm notice shasum:` line of the `Release npm pack` job's log, and `npm whoami` must
     name the account that owns the package; npm asks for the second factor in the browser. A version published this way
     has no provenance attestation. These are: `pharn-gate` 0.14.0, and `pharn-guard` 0.15.0, published by hand on
     2026-12-15 from the tarball of run 49569326166 (shasum `b7f8b3a7a53c0e4d33c65d452206a986baf690b6`, the same in
     the `Release npm pack` log and on npm) (CORE-1224). The release notes of each such version say so. 0.14.1 is not on
     npm at all: the owner deprecated `pharn-gate` instead of publishing it (CORE-1210).
4. **Publish the draft.** Only after `Release smoke` is green: immutable releases lock a release once it is
   published.

   ```bash
   gh release edit vX.Y.Z --draft=false --latest
   ```

   Publish with this command, not from the draft's form on the Releases page. Pharn Guard is not listed on the GitHub
   Marketplace, and that form offers to list it.
   - **An earlier draft.** Before cutting the next release, run `gh release list` and look for an earlier version
     still marked **Draft** (v0.10.0 stayed one after v0.11.0 and v0.12.0 were out). If that version's
     `Release smoke` was green, publish it with `--latest=false` in place of `--latest`, so the newest release keeps
     the **Latest** label. A draft whose `Release smoke` was red stays unpublished (step 3).
5. **The example workflows.** The five files in `examples/workflows/` pin `pharn-dev/pharn-guard` to the release
   commit's full SHA with a `# vX.Y.Z` comment. The release PR cannot set that SHA, since the commit does not exist
   before it merges, so the release PR leaves them on the previous release and a PR after the tag sets the SHA
   (`git rev-list -n1 vX.Y.Z`) and the comment in all five. The docs-contract test accepts the previous release in a
   SHA pin only while the newest `CHANGELOG.md` heading is the package version, so the next release PR fails until
   this PR has merged.
   The same PR copies the release's outputs from its tag into `fixtures/released-outputs/` (its README says how), or adds
   the tag to the rows of `manifest.txt` whose blobs did not change. `contract.test.ts` accepts only the newest release
   as missing there.

## Verify the release

1. The `release` workflow run is green, and `Release publish` ran for this version.
2. The tag points at a commit on `main`:

   ```bash
   git fetch --tags origin
   git merge-base --is-ancestor "vX.Y.Z" origin/main && echo "on main"
   ```

3. The bundle in the tag is what the sources build:

   ```bash
   git checkout "vX.Y.Z"
   pnpm install --frozen-lockfile && pnpm build
   git status --porcelain packages/action/dist   # prints nothing
   ```

4. A throwaway repository using `uses: pharn-dev/pharn-guard@<tag commit SHA>` posts its PR comment
   and reports `pharn-guard X.Y.Z` in the footer.
5. The npm package carries the version: `npm view pharn-guard@X.Y.Z version` prints it, and the package's npm page shows
   the provenance for a version the release workflow published.

## One-time setup

These repository settings are already applied by an admin and must stay on; see
[`.github/rulesets/README.md`](../.github/rulesets/README.md) for how to check them:

- the `release` environment with a required reviewer, deployable from `main` only (one reviewer,
  self-review allowed until a second maintainer exists);
- immutable releases, so a published release's tag and assets cannot be changed;
- the `release-tags` ruleset.

For the npm package `pharn-guard` (CORE-418; named `pharn-gate` until CORE-1218), the owner does these steps once, in
this order:

1. Create the GitHub environment `npm-publish`, protected like `release`: a required reviewer, deployable from `main`
   only. It exists since the setup of `pharn-gate`.
2. Hold the name before any doc on `main` tells readers to run `npx pharn-guard`. The owner did this by hand from their
   own npm account on 2026-12-15, publishing the placeholder versions `0.0.0-stage` and `0.0.0` of `pharn-guard`, as
   they had for `pharn-gate` on 2026-12-11. Their `package.json` has no `bin`, no `main` and no scripts, so neither
   `npm install` nor `npx` runs anything from them, and they carry no provenance attestation. Once a release is on npm,
   deprecate both, so a pin to them says where to go:

   ```bash
   npm deprecate pharn-guard@0.0.0 "placeholder with nothing to run; use pharn-guard 0.15.0 or later"
   npm deprecate pharn-guard@0.0.0-stage "placeholder with nothing to run; use pharn-guard 0.15.0 or later"
   ```

3. On the day of the first release that publishes, before the release run, add the Trusted Publisher on npmjs.com for
   the package: repository `pharn-dev/pharn-guard`, workflow `release.yml`, environment `npm-publish`. Under its allowed
   actions, tick `npm publish` as well as `npm stage publish`, which is always allowed: a Trusted Publisher created
   after 2026-09-03 allows only `npm stage publish` by default, and the `Release npm publish` job runs a direct
   `npm publish`, which npm refuses with a 404 otherwise. A new Trusted Publisher must complete its first publish within
   2 days, or it expires and must be deleted and created again; an existing one cannot be edited, only deleted and
   created again. npm does not check the fields when they are saved, so a typo shows only as a refused publish. A
   Trusted Publisher belongs to one package: one set for `pharn-gate` does not carry over to `pharn-guard`. The
   same values can be set from the command line (npm 11.15.0 or later, with the second factor; one Trusted Publisher
   per package, so run `npm trust list pharn-guard` first and remove an old one with
   `npm trust revoke --id <id> pharn-guard`). An older npm (11.12.1, for one) refuses `--allow-publish` and
   `--allow-stage-publish` as unknown flags, and without them the registry answers `E400` on
   `POST /-/package/pharn-guard/trust`; then use the form on npmjs.com (the package's Settings, Trusted Publisher,
   GitHub Actions), as the owner did on 2026-12-16:

   ```bash
   npm trust github pharn-guard --file release.yml --repo pharn-dev/pharn-guard --env npm-publish --allow-publish --allow-stage-publish
   ```

   From then on `Release npm publish` publishes each release version with provenance, as it did 0.16.0. If it fails
   with `E404` (npm/cli#9969), the owner publishes the workflow's tarball by hand (step 3 of the release), and the
   release notes say so.
4. In the package's settings on npmjs.com, set its publishing access to require two-factor authentication and
   disallow tokens. From then on no npm token, the owner's included, can publish a version, and the Trusted Publisher
   of step 3 still can. This is a setting on npmjs.com that nothing in this repository enforces or checks, and it does
   not stop a publish from the owner's own npm account with its second factor
   ([`THREAT-MODEL.md`](THREAT-MODEL.md), row G3).

The unscoped name `pharn-guard` has been held by this project since step 2's placeholder (2026-12-15), before any doc on
`main` said `npx pharn-guard` ([`THREAT-MODEL.md`](THREAT-MODEL.md), row G3). The old name `pharn-gate` has been held
since its placeholder (2026-12-11). Its versions are deprecated (2026-12-15, CORE-1210), which keeps the name held;
unpublishing them would free it for anyone while old docs and pins still name it, so the deprecated versions stay on
npm.

For the old npm packages `pharn-ci` (versions up to 0.13.0) and `pharn-gate` (up to 0.14.0), once `pharn-guard` has a
release on npm: they get no new version, their versions stay installable, and the owner deprecates all of them with a
message that names the new package. `pharn-ci` was first deprecated with a message that names `pharn-gate`, and
`pharn-gate` carries the deprecation the owner set on npmjs.com on 2026-12-15; these replace both:

```bash
npm deprecate pharn-ci "pharn-ci is now pharn-guard: use npx pharn-guard (the pharn-ci command keeps working until 1.0)"
npm deprecate pharn-gate "pharn-gate is now pharn-guard: use npx pharn-guard (the pharn-gate command keeps working until 1.0)"
```

`npm view pharn-ci deprecated` then prints that message. Running `npm deprecate` again replaces the message; an empty
message removes the deprecation, so never pass one.
