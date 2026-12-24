import type { WorkflowJob, WorkflowStep } from "../configChange/workflowLayout.js";
import type { DiffFile } from "../diff/unified.js";
import { isWorkflowFile } from "./signalFiles.js";
import { chainParts } from "./ti11Keys.js";
import type { ParsedWorkflow } from "./ti11Parsed.js";
import { keyValueWhole, scalarText, stripCommentWhole } from "./yamlLines.js";

/**
 * Whether a `continue-on-error: true` on a new job or step says nothing about the tests. A node with no counterpart at
 * the merge base counts every key it has as gained, but a new job that audits dependencies or a new step that posts a
 * note never failed the job before. The key is dropped only when the node took no work over: it runs no test command and
 * no action of the repository, and holds no command and no `uses:` that a step of a changed workflow lost. Read for
 * parsed copies only; everything here is linear in the copies and the diff.
 */

/**
 * The commands of a line of a `run:` text (a quoted scalar may hold several): the parts of its `&&` and `;` chain,
 * comment and extra white space gone.
 */
function commandsOf(text: string): string[] {
  return text
    .split("\n")
    .flatMap((line) => chainParts(stripCommentWhole(line)))
    .map((part) => part.trim().split(/\s+/).join(" "))
    .filter((part) => part !== "");
}

/** The action a `uses:` value names, without its version (GitHub ignores the case of an owner and a repository). */
const actionOf = (value: string): string => `uses:${(scalarText(value).split("@")[0] as string).trim().toLowerCase()}`;

/**
 * What a step does, as comparable strings (its commands and the action it uses), in each reading of its `run:`. A folded
 * block (`run: >`) joins its lines with a space, so its commands are read line by line, joined, and both together (the
 * first reading, which holds every string); any other `run:` has one reading.
 */
function readingsOf(step: WorkflowStep): string[][] {
  const uses = step.keys.get("uses");
  const run = step.keys.get("run");
  const lines = step.runLine !== null && run !== undefined ? [scalarText(run.value)] : step.runLines.map((l) => l.text);
  const action = uses === undefined ? [] : [actionOf(uses.value)];
  const byLine = [...lines.flatMap(commandsOf), ...action];
  if (!step.runBlock || !run?.value.startsWith(">")) return [byLine, byLine, byLine];
  const joined = commandsOf(lines.map((line) => line.trim()).join(" "));
  return [[...byLine, ...joined], byLine, [...joined, ...action]];
}

/** Adds what `before` holds more often than `after`: a step that ran a command twice and keeps it once lost one run. */
function addLost(before: readonly string[], after: readonly string[], lost: Set<string>): void {
  const kept = new Map<string, number>();
  for (const work of after) kept.set(work, (kept.get(work) ?? 0) + 1);
  for (const work of before) {
    const left = kept.get(work) ?? 0;
    if (left === 0) lost.add(work);
    else kept.set(work, left - 1);
  }
}

/**
 * The commands and actions the steps of the changed workflows lost: those of a base step its counterpart lacks or runs
 * fewer times in any reading, or all of them when it has none, and, for a workflow whose copies are not read, those of
 * every line the diff removes. Null when that is not known: a binary workflow, one whose text was not kept or was cut, one
 * renamed out of the folder, or one read by its lines that loses a line of a script, since a line may be part of a command
 * whose other lines the diff does not show.
 */
export function lostWork(parsed: readonly ParsedWorkflow[], unparsed: readonly DiffFile[]): ReadonlySet<string> | null {
  const lost = new Set<string>();
  for (const { base, pairing } of parsed) {
    for (const job of base?.jobs.values() ?? []) {
      for (const step of job.steps) {
        const partner = pairing?.headStepOf.get(step);
        const after = partner === undefined ? [] : readingsOf(partner);
        for (const [index, before] of readingsOf(step).entries()) addLost(before, after[index] ?? [], lost);
      }
    }
  }
  for (const file of unparsed) {
    if (file.binary === true || file.hunks === undefined || !isWorkflowFile(file.path)) return null;
    if (file.textTruncated === true || file.textLineCut === true) return null;
    for (const hunk of file.hunks) {
      for (const { text } of hunk.removed) {
        if (stripCommentWhole(text) === "") continue;
        const kv = keyValueWhole(text);
        // A `run:`, a line that is no key, or a key written with an escape, which may be one.
        if (kv === null || kv.key === "run" || kv.key.includes("\\")) return null;
        if (kv.key === "uses") lost.add(actionOf(kv.value));
        else for (const work of commandsOf(text)) lost.add(work);
      }
    }
  }
  return lost;
}

/** Whether none of the steps runs a test command, uses an action of the repository or holds lost work. */
function tookNothingOver(steps: readonly WorkflowStep[], lost: ReadonlySet<string> | null): boolean {
  if (lost === null || steps.some((step) => step.test || step.pharnGate)) return false;
  return !steps.some((step) => readingsOf(step)[0]?.some((work) => lost.has(work)));
}

/**
 * Whether the job is new and took no work over: the workflow has a merge-base copy whose every job still has its
 * counterpart, so the job is no renamed one, and the job runs its own steps (a called workflow is not read here).
 */
export function isNewJob(workflow: ParsedWorkflow, job: WorkflowJob, lost: () => ReadonlySet<string> | null): boolean {
  const { base, pairing } = workflow;
  if (pairing === null || pairing.baseJobOf.has(job) || job.reusable) return false;
  // `headJobOf` holds the base jobs that have a counterpart, so the sizes differ exactly when one lost it.
  if (pairing.headJobOf.size !== base?.jobs.size) return false;
  return tookNothingOver(job.steps, lost());
}

/** Whether the step is new in a job the merge base has, and took no work over. */
export function isNewStep(
  workflow: ParsedWorkflow,
  job: WorkflowJob,
  step: WorkflowStep,
  lost: () => ReadonlySet<string> | null,
): boolean {
  const { pairing } = workflow;
  if (pairing === null || !pairing.baseJobOf.has(job) || pairing.baseStepOf.has(step)) return false;
  return tookNothingOver([step], lost());
}
