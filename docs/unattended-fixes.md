# Unattended fixes

An automation can open a pull request because of a production error, with nobody asking for that change. The app policy
key `agents.unattended_fixes` holds such a pull request to the fix task pharn.dev wrote for the incident, and to a set of
rules an organization gets whole or not at all.

```json
{ "version": 1, "agents": { "unattended_fixes": true } }
```

It is a yes or no, off by default. There is no level: a set that only warned would let an unchecked fix through.

## Which pull requests it holds

An [agent pull request](policy.md) that names an incident, on a `pull_request` run or a run with the `pr-number` input. Its
commits carry two trailers:

```text
Pharn-Incident: <incident id>
Pharn-Fix-Task: <fix task id>
```

The label `pharn/incident-<id>` names an incident too; only a commit names the task. A person's pull request is not held,
but a `Co-Authored-By: Claude` line makes a pull request an agent's, so a person who fixes an incident with an agent's help
is held as well. An agent pull request that names no incident is judged by the rest of the policy.

## What Pharn Guard checks

| Asked of the fix | Reported as |
| --- | --- |
| It has exactly one fix task that pharn.dev answers for, and the task fits: same id, repository and incident, the head branch starts with the task's `branch_prefix`, and `may_open_pull_request` is `true` | P16, `POLICY_P16` |
| Every changed path is in the task's `allowed_paths` | SC03, `TASK_CONTRACT_SC03` |
| It brings a test that exercises what it changes. When it changes no JavaScript, TypeScript or Python source, it adds at least one line to a test file | P15, `POLICY_P15` |
| It stays under the size caps: `agents.max_files` and `agents.max_changed_lines`, or 25 files and 800 lines where the policy sets none | P14, `POLICY_P14` |
| It does not widen the agent's own settings | P13, `POLICY_P13` |

Each one fails the check, whatever the same policy sets in `policy.rules`, `spec.signals`, `agents.task_contract` or
`agents.task_contract_exempt`. The accept label lifts none of them. P15 applies as an error here although it is at most a
warning elsewhere ([why](policy.md#p15-a-fix-must-change-a-test-that-exercises-it)): it wrongly flags some fixes with a good
test, and a [swap check](output.md#swap-check) with the result `proof` clears those.

**`allowed_paths` is read as written.** `app/[id]/page.tsx` is that one file, never a pattern. An entry that ends in `/` is a
directory and everything under it. Both paths of a rename count, and so do deleted files, lockfiles, snapshots and generated
files. The list has to name the test files too. A task without the list fails, because nothing then bounds the fix.

**The task comes from pharn.dev only.** The Action makes one
`GET <app-url>/api/v1/fix-tasks/<fix task id>?repo=<owner>/<name>` with its OIDC token and sends nothing else. A copy of the
task in the description, in a file or in a commit message is not looked for, so editing one changes nothing. No reviewer has
to approve the task, unlike a [contract in a description](checks/spec.md#a-reviewers-approval): the app wrote it. A task
contract in the description is still checked as before, beside the fix task, and never in its place.

The report's `spec.fixTask` and the comment's Spec section hold the task's id, how many paths it allows and which changed
paths are outside. Nothing else of the task leaves the job.

## It fails closed

When there is no task to hold the fix to, the check fails with one `POLICY_P16` error that says why: pharn.dev does not
answer, or answers with an error; it has no such task for this repository; its answer is not a valid
[`fix-task.v1`](fix-task.md) incident task, or is for another task, repository, incident or branch; or the commits name no
task, several tasks or several incidents. Of several, none is picked: that would let an author choose the looser one.

This is on purpose the opposite of [SC02 and SC03](checks/spec.md), which block nothing while pharn.dev does not answer.
They judge every pull request, so an outage would stop everyone's work. An unattended fix is a change nobody asked for, and
the task is the only thing that says what it may do. It can wait until pharn.dev answers; then re-run the check.

## Turning it on

- Set the key in the policy the pharn.dev app serves. In a `file:` policy it is not applied, and `POLICY_OVERRIDE_IGNORED`
  names it: the pull request carries that file. `.pharn/ci.yml` has no such key and is refused with it.
- Grant the job `id-token: write`, and use `policy: required`. The key itself comes from pharn.dev: when the policy cannot be
  fetched either, `policy: auto` gives a warning and nothing on this page runs. `required` fails the check instead.
- Check out the full history (`fetch-depth: 0`) and leave test integrity on, or P15 cannot read the tests and fails.
- Protect `.github/workflows/` with CODEOWNERS. A pull request that edits the workflow can drop `id-token: write` or set
  `policy: never`, and then no policy applies ([threat model](THREAT-MODEL.md), residuals 24 and 25). P13 reports a widened
  workflow only while the policy applies.

The CLI makes no network call and reads no incident, so it never judges an unattended fix. With `--policy-file` it names
the key as not applied.

## What it cannot tell

- **Whether the fix works.** Pharn Guard does not run the fix and does not know whether the error stops. It checks where the
  change is, how big it is and that a test came with it. Of the task's `must_prove` it checks no more than that.
- **Whether a person looked.** A human approval is rule P12, which the app is to apply; Pharn Guard does not. Require a review
  in your branch protection.
- **Whether the pull request says what it is.** One that leaves out the incident, or every sign of an agent, is not held.
  `agents.task_contract: block` asks an agent pull request without an incident for a task contract.
- **Whether it names the right task.** The ids are the author's claim: an author who names another incident of the same
  repository together with its task is held to that task's paths.

More in [LIMITS](LIMITS.md#what-the-unattended-fix-set-misses) and the [threat model](THREAT-MODEL.md) (D13, residuals 62 to 65).
