/** The task contract (`schema/task-contract.v1.json`, CORE-473) as the reader hands it on, and why one was not read. */

/** The document type every contract names. */
export const TASK_CONTRACT_SCHEMA = "task-contract.v1";

/** The label a reviewer approves a contract with, compared as GitHub compares names. Fixed: no setting can name another. */
export const CONTRACT_APPROVAL_LABEL = "pharn/contract-approved";

/** The largest block or CLI file read, in UTF-8 bytes. */
export const TASK_CONTRACT_MAX_BYTES = 32_768;

export interface TaskCriterion {
  id: string;
  text: string;
  tests: string[];
}

/** A whole contract that passed every rule. Its text fields never reach a report, a log or the comment. */
export interface TaskContract {
  taskId: string;
  taskSha256?: string;
  criteria: TaskCriterion[];
  unassignedTests?: string[];
  testsDeclaredBy?: "agent" | "person";
  allowedPaths?: string[];
  protectedPaths?: string[];
}

/**
 * Why a block, a file or an answer cannot be used, in fixed words. `invalid` names the position of the first field that
 * breaks a rule, built from the schema's own names and list indexes (`criteria[3].tests[0]`; empty for the document
 * itself), never a value and never an unknown key's name.
 */
export type TaskContractProblem =
  | {
      reason:
        | "several-blocks"
        | "not-visible"
        | "nested"
        | "not-closed"
        | "hidden-text"
        | "too-large"
        | "not-json"
        | "duplicate-key"
        | "not-found"
        | "not-a-file"
        | "unreadable";
    }
  | { reason: "invalid"; at: string };

/** A document that passed the rules: a whole contract, or only the id of a task on pharn.dev. */
export type TaskContractDocument = { form: "whole"; contract: TaskContract } | { form: "reference"; taskId: string };

export type ParsedTaskContract =
  { ok: true; document: TaskContractDocument } | { ok: false; problem: TaskContractProblem };

/**
 * What pharn.dev said about the task id: `found` (its contract is used), `unknown` (it has none for this repository),
 * `not-asked` (the job may not call it) or `no-answer` (nothing usable came back).
 */
export type TaskContractAppAnswer = "found" | "unknown" | "not-asked" | "no-answer";

/**
 * What became of the reviewer's approval of the description's contract (`decideContractApproval`). `stands`: a reviewer
 * applied the label and the description holds the same contract. `not-counted`: the label is there, and nobody who counts
 * put it there. `unusable`: a reviewer applied it, and the contract changed since, there was none, or that cannot be told.
 */
export type ContractApproval =
  | { state: "stands"; by: string }
  | { state: "not-counted" }
  | { state: "unusable"; reason: "changed" | "no-contract" | "unreadable" };

/** What `check()` takes: the contract in use and where it came from, or why there is none, and its approval. */
export type TaskContractInput = TaskContractSource & {
  /** Absent when no approval was given, and for the CLI's file. */
  approval?: ContractApproval;
};

type TaskContractSource =
  | { source: "app"; contract: TaskContract; app: "found" }
  | { source: "description"; contract: TaskContract; app: Exclude<TaskContractAppAnswer, "found"> }
  | { source: "file"; contract: TaskContract }
  | { source: "none"; reason: "no-pull-request" | "no-block" | "description-unreadable" }
  | { source: "none"; reason: "unusable"; from: "description" | "file"; problem: TaskContractProblem }
  | {
      source: "none";
      reason: "reference-only";
      taskId: string;
      /** Absent for the CLI's file: the CLI asks nobody. */
      app?: Exclude<TaskContractAppAnswer, "found">;
    };
