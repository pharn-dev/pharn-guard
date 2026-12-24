import { copyLines } from "../configChange/diffCopies.js";
import type { WorkflowJob, WorkflowLayout, WorkflowStep } from "../configChange/workflowLayout.js";
import { indentOf, keyValueWhole } from "./yamlLines.js";

/**
 * The text beside a step's command that decides how, where and whether it runs: the step's lines outside its `run:`, its
 * job's lines outside the steps, and the workflow's own `env:` and `defaults:`. TI11 compares it between the merge base
 * and HEAD for a respelling that would otherwise be excused in a `run:` block or in a move from Poetry to uv. The texts
 * are compared, not the diff's lines, so a setting that was there and now stands beside the test command (two job ids or
 * two step names swapped) counts as changed. A line that goes on with a one-line `run:` is compared too. Read as written: a changed comment or a reordered key counts too.
 *
 * What is not here: the other steps of the job, which run before the test and can write an environment file or a path.
 */
interface Settings {
  workflow: string;
  jobs: ReadonlyMap<string, string>;
  steps: ReadonlyMap<WorkflowStep, string>;
}

/** The top-level keys that set nothing for a step; every other one, known or not, is compared. */
const NO_SETTING: ReadonlySet<string> = new Set(["name", "run-name", "on", "permissions", "concurrency", "jobs"]);

/** One pass over the lines of a copy the reader gave `layout` for. Blank lines are left out. */
function settingsOf(layout: WorkflowLayout, text: string): Settings {
  const workflow: string[] = [];
  const jobs = new Map<string, string[]>();
  const steps = new Map<WorkflowStep, string[]>();
  const push = <K>(into: Map<K, string[]>, key: K, line: string) => {
    const held = into.get(key);
    if (held === undefined) into.set(key, [line]);
    else held.push(line);
  };
  let topKey = "";
  let job: string | null = null;
  for (const [index, line] of copyLines(text).entries()) {
    const loc = layout.locations[index];
    if (loc === undefined || line.trim() === "") continue;
    if (indentOf(line) === 0 && !line.startsWith("#")) {
      topKey = keyValueWhole(line)?.key ?? line;
      job = null;
    }
    if (loc.kind === "step") {
      job = loc.job;
      const step = layout.jobs.get(loc.job)?.steps[loc.step];
      if (step === undefined) continue;
      // Under a one-line `run:` a deeper line is more of the command (YAML joins it), which the pair of commands does not
      // hold; the lines of a block are the command itself, read there.
      const goesOn = step.runLine !== null && step.runLine !== index + 1 && !line.trimStart().startsWith("#");
      if (loc.key !== "run" || goesOn) push(steps, step, line);
    } else if (loc.kind === "job") {
      job = loc.job;
      push(jobs, job, line);
    } else if (job !== null) {
      // A job's own `permissions:`, which the reader marks as guarded without naming the job.
      push(jobs, job, line);
    } else if (!NO_SETTING.has(topKey)) {
      workflow.push(line);
    }
  }
  const joined = <K>(from: Map<K, string[]>) => new Map([...from].map(([key, lines]) => [key, lines.join("\n")]));
  return { workflow: workflow.join("\n"), jobs: joined(jobs), steps: joined(steps) };
}

/** One copy of a workflow: its layout and the text it was read from. */
export interface WorkflowCopy {
  layout: WorkflowLayout;
  text: string;
}

/**
 * A comparison of the settings beside two steps of a workflow's copies. Each copy is read once, on first need, so a file
 * with many respelled steps costs one pass; a comparison is linear in the two steps' and their jobs' own text, and the
 * jobs' and the workflow's results are held.
 */
export function settingsComparer(
  base: WorkflowCopy,
  head: WorkflowCopy,
): (baseStep: WorkflowStep, headStep: WorkflowStep, job: WorkflowJob) => boolean {
  let read: { base: Settings; head: Settings; workflow: boolean } | undefined;
  const sameJob = new Map<string, boolean>();
  return (baseStep, headStep, job) => {
    if (read === undefined) {
      const settings = { base: settingsOf(base.layout, base.text), head: settingsOf(head.layout, head.text) };
      read = { ...settings, workflow: settings.base.workflow === settings.head.workflow };
    }
    if (!read.workflow) return false;
    let same = sameJob.get(job.id);
    if (same === undefined) {
      same = read.base.jobs.get(job.id) === read.head.jobs.get(job.id);
      sameJob.set(job.id, same);
    }
    return same && read.base.steps.get(baseStep) === read.head.steps.get(headStep);
  };
}
