/**
 * The task contract of a pull request (the `spec` input, or an org policy that sets SC02, SC03 or P16; CORE-473,
 * CORE-476, CORE-477): the one block of the pull request description, and a reviewer's approval of that block. Read
 * before the check runs.
 */
import {
  type ContractApproval,
  type DescriptionContract,
  decideContractApproval,
  needsDescriptionHistory,
  readDescriptionContract,
  type TaskContractInput,
} from "@pharn-guard/core";
import { readEvents } from "./accept-label.js";
import type { ActionDeps } from "./run.js";

/** The description as the API has it now; undefined when it cannot be read. Never the event's copy, which a re-run replays. */
async function readDescription(deps: Pick<ActionDeps, "api">, pullNumber: number): Promise<string | undefined> {
  try {
    const body = await deps.api.getPullRequestBody?.(pullNumber);
    // GitHub answers null for an empty description.
    return body === null ? "" : typeof body === "string" ? body : undefined;
  } catch {
    return undefined;
  }
}

/** Fixed words for the log, which never names the reviewer. */
const APPROVAL_LINE: Readonly<Record<ContractApproval["state"], string>> = {
  stands: "a reviewer's approval of the task contract stands",
  "not-counted": "the label that approves a task contract does not count: no reviewer's approval stands",
  unusable: "a reviewer's approval of the task contract cannot be used",
};

/**
 * The approval of the description's contract, from the pull request's labeling events and, only when a user ever used the
 * label, the description's history. Undefined when none was given. A request that fails is `unreadable`, never silence.
 * Not read from the pull request's labels: the accept label later has to see the labels of its own moment.
 */
async function readApproval(
  deps: Pick<ActionDeps, "api" | "info">,
  pullNumber: number,
  block: DescriptionContract,
): Promise<ContractApproval | undefined> {
  const events = await readEvents(deps, pullNumber);
  let history: unknown;
  if (needsDescriptionHistory(events)) {
    try {
      history = await deps.api.getDescriptionHistory?.(pullNumber);
    } catch {
      history = undefined;
    }
  }
  const approval = decideContractApproval({ events, history, block });
  if (approval !== undefined) deps.info(`pharn-guard: ${APPROVAL_LINE[approval.state]}`);
  return approval;
}

/**
 * The task contract of the run's pull request, or why there is none. `pullNumber` is undefined for a run that is not for
 * a pull request, which reads nothing. The approval is read whenever the description was, also when it holds no block:
 * swapping or deleting an approved contract must not pass in silence. Never rejects for anything the description or
 * GitHub holds. The log gets fixed words and the task id.
 */
export async function obtainTaskContract(
  deps: ActionDeps,
  options: { pullNumber: number | undefined },
): Promise<TaskContractInput> {
  if (options.pullNumber === undefined) return { source: "none", reason: "no-pull-request" };
  const description = await readDescription(deps, options.pullNumber);
  if (description === undefined) return { source: "none", reason: "description-unreadable" };
  const block = readDescriptionContract(description);
  const approval = await readApproval(deps, options.pullNumber, block);
  const contract = contractOf(deps, block);
  return approval === undefined ? contract : { ...contract, approval };
}

/** The contract the run uses for what the description holds: a block that names only a task id holds none. */
function contractOf(deps: Pick<ActionDeps, "info">, block: DescriptionContract): TaskContractInput {
  if (block.kind === "none") return { source: "none", reason: "no-block" };
  if (block.kind === "unusable") {
    return { source: "none", reason: "unusable", from: "description", problem: block.problem };
  }
  const { document } = block;
  if (document.form !== "whole") {
    deps.info(`pharn-guard: no task contract for the task ${document.taskId}: the description names only its id`);
    return { source: "none", reason: "reference-only", taskId: document.taskId, app: "not-asked" };
  }
  deps.info(`pharn-guard: read the task contract of the task ${document.contract.taskId} (source: description)`);
  return { source: "description", contract: document.contract, app: "not-asked" };
}
