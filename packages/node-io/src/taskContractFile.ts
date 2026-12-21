import {
  parseTaskContract,
  TASK_CONTRACT_MAX_BYTES,
  type TaskContractInput,
  type TaskContractProblem,
} from "@pharn-guard/core";
import { type SwapReportDeps, swapReportParentsReal } from "./swapReport.js";

/**
 * Reads the task contract the CLI's caller names (`--task-contract`, CORE-473): the bare JSON of a whole contract, at
 * `path`, relative to `baseDir` or absolute. Pharn Guard looks for no such file by itself. Read as a swap report is: the
 * path itself must be a regular file (`lstat`, a symbolic link is refused), with no symbolic link for a directory between
 * `baseDir` and it, of at most 32 KiB. A file that holds only a task id gives no contract, since the CLI asks nobody. Every
 * problem is a fixed reason for `check()`, which turns it into a warning. Never rejects.
 */
export async function readTaskContractFile(
  deps: SwapReportDeps,
  options: { baseDir: string; path: string },
): Promise<TaskContractInput> {
  const unusable = (problem: TaskContractProblem): TaskContractInput => ({
    source: "none",
    reason: "unusable",
    from: "file",
    problem,
  });
  try {
    const absolute = deps.resolvePath(options.baseDir, options.path);
    if (!(await swapReportParentsReal(deps.lstat, deps.resolvePath(options.baseDir), absolute))) {
      return unusable({ reason: "not-a-file" });
    }
    const stat = await deps.lstat(absolute);
    if (stat === null) return unusable({ reason: "not-found" });
    if (stat.kind !== "file") return unusable({ reason: "not-a-file" });
    if (stat.size > TASK_CONTRACT_MAX_BYTES) return unusable({ reason: "too-large" });
    const text = await deps.readFile(absolute);
    if (text === null) return unusable({ reason: "not-found" });
    const parsed = parseTaskContract(text);
    if (!parsed.ok) return unusable(parsed.problem);
    const { document } = parsed;
    return document.form === "whole"
      ? { source: "file", contract: document.contract }
      : { source: "none", reason: "reference-only", taskId: document.taskId };
  } catch {
    return unusable({ reason: "unreadable" });
  }
}
