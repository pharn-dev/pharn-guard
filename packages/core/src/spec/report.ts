import type { Message, ReportSpec } from "../report.js";
import type { TaskContract, TaskContractAppAnswer, TaskContractInput, TaskContractProblem } from "./types.js";

const PROBLEM_WORDS: Readonly<Record<Exclude<TaskContractProblem["reason"], "invalid">, string>> = {
  "several-blocks": "there is more than one, or another fence that looks like it, so none is used",
  "not-visible": "the text above it may hide it from a reviewer",
  nested: "it stands in a list or a quote",
  "not-closed": "its code fence is never closed",
  "hidden-text": "it holds an escaped or invisible character, a blank line or a long gap",
  "too-large": "it is larger than 32 KiB",
  "not-json": "it is not JSON",
  "duplicate-key": "it holds a key twice",
  "not-found": "it does not exist",
  "not-a-file": "it is not a regular file",
  unreadable: "it could not be read",
};

const ANSWER_WORDS: Readonly<Record<Exclude<TaskContractAppAnswer, "found">, string>> = {
  unknown: "pharn.dev has no contract for it in this repository",
  "not-asked": "pharn.dev was not asked (the job has no OIDC token, or the policy input is never or file:)",
  "no-answer": "pharn.dev gave no usable answer",
};

/** The words for a problem: fixed, but for the position of a broken field, which is made of the schema's own names. */
function problemWords(problem: TaskContractProblem): string {
  if (problem.reason !== "invalid") return PROBLEM_WORDS[problem.reason];
  return `it breaks a rule of schema/task-contract.v1.json at ${problem.at === "" ? "its top level" : problem.at}`;
}

function countsOf(contract: TaskContract): NonNullable<ReportSpec["counts"]> {
  return {
    criteria: contract.criteria.length,
    tests: new Set(contract.criteria.flatMap((criterion) => criterion.tests)).size,
    allowedPaths: contract.allowedPaths?.length ?? 0,
    protectedPaths: contract.protectedPaths?.length ?? 0,
  };
}

/** The report's `spec`: the source, the task id and counts, never a criterion, a test id or a path of the contract. */
export function reportSpec(input: TaskContractInput): ReportSpec {
  if (input.source !== "none") {
    return {
      source: input.source,
      taskId: input.contract.taskId,
      ...("app" in input ? { app: input.app } : {}),
      counts: countsOf(input.contract),
      signals: [],
    };
  }
  const reference = input.reason === "reference-only" ? input : undefined;
  return {
    source: "none",
    taskId: reference?.taskId ?? null,
    reason: input.reason,
    ...(reference?.app === undefined ? {} : { app: reference.app }),
    signals: [],
  };
}

/** The one message of a contract that was asked for and could not be read; nothing for a contract in use or for none. */
export function specMessages(input: TaskContractInput): Message[] {
  if (input.source !== "none") return [];
  switch (input.reason) {
    case "no-pull-request":
    case "no-block":
      return [];
    case "description-unreadable":
      return [
        {
          level: "warn",
          code: "TASK_CONTRACT_UNAVAILABLE",
          text: "The pull request description could not be read through the GitHub API, so no task contract was read.",
        },
      ];
    case "unusable": {
      const what = input.from === "file" ? "file" : "block in the pull request description";
      return [
        {
          level: "warn",
          code: "TASK_CONTRACT_UNUSABLE",
          text: `The task contract ${what} cannot be used (${problemWords(input.problem)}), so no task contract was read.`,
        },
      ];
    }
    case "reference-only": {
      const why =
        input.app === undefined
          ? `The task contract file holds only the id of a task on pharn.dev (${input.taskId}), and the CLI makes no network call`
          : `The pull request description holds only the id of a task on pharn.dev (${input.taskId}), and ${ANSWER_WORDS[input.app]}`;
      return [{ level: "warn", code: "TASK_CONTRACT_UNAVAILABLE", text: `${why}, so no task contract was read.` }];
    }
  }
}
