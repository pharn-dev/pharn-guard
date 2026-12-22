/**
 * The task contract of a pull request (the `spec` input, or an org policy that sets SC02; CORE-473, CORE-475): the one
 * block of the pull request description, and pharn.dev's own contract for the task id that block names, which wins over
 * the block. Read before the check runs. The request sends the OIDC token, the repository name and the task id, and
 * nothing else of the block.
 */
import {
  parseTaskContract,
  readDescriptionContract,
  type TaskContract,
  type TaskContractAppAnswer,
  type TaskContractInput,
} from "@pharn-guard/core";
import { type AppClientDeps, appRequest, oidcOffered, requestAppToken } from "./app-client.js";
import { JSON_CONTENT_TYPE, REPOSITORY } from "./policy-fetch.js";
import type { PolicyChoice } from "./policy-input.js";
import type { ActionDeps } from "./run.js";

/** The route pharn.dev serves a task's contract on; pharn-app decides it, so it is spelled here only. */
const TASK_CONTRACT_PATH = "/api/v1/task-contract";

const NO_TOKEN_LINE = "pharn-guard: no OIDC token is available, so pharn.dev is not asked for the task contract";

type Answer = { app: "found"; contract: TaskContract } | { app: Exclude<TaskContractAppAnswer, "found"> };

/**
 * Asks pharn.dev for the contract of one task. `found` only for a whole contract that keeps every rule and names the
 * task asked for. A 204 or a 404 is `unknown`: the app has no contract for the id in the token's repository, which is
 * also its answer for another repository's task. Anything else is `no-answer`, and nothing of the answer is quoted.
 */
export async function fetchTaskContract(
  deps: AppClientDeps,
  options: { origin: URL; repository: string; taskId: string },
): Promise<Answer> {
  if (!oidcOffered(deps) || !REPOSITORY.test(options.repository)) return { app: "not-asked" };
  const token = await requestAppToken(deps, NO_TOKEN_LINE);
  if (token.kind !== "token") return { app: "not-asked" };
  const url = new URL(TASK_CONTRACT_PATH, options.origin);
  url.searchParams.set("repo", options.repository);
  url.searchParams.set("task", options.taskId);
  const result = await appRequest(deps, { url, token: token.token });
  if (result.kind !== "response") return { app: "no-answer" };
  if (result.status === 204 || result.status === 404) return { app: "unknown" };
  if (result.status !== 200 || result.tooLarge === true || !JSON_CONTENT_TYPE.test(result.contentType ?? "")) {
    return { app: "no-answer" };
  }
  const parsed = parseTaskContract(result.body ?? "");
  if (!parsed.ok || parsed.document.form !== "whole") return { app: "no-answer" };
  const { contract } = parsed.document;
  return contract.taskId === options.taskId ? { app: "found", contract } : { app: "no-answer" };
}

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

/**
 * The task contract of the run's pull request, or why there is none. `pullNumber` is undefined for a run that is not for
 * a pull request, which reads nothing. Never rejects for anything the description or pharn.dev holds. The log gets fixed
 * words, the source and the task id.
 */
export async function obtainTaskContract(
  deps: ActionDeps,
  options: { pullNumber: number | undefined; policy: PolicyChoice["kind"]; origin: URL },
): Promise<TaskContractInput> {
  if (options.pullNumber === undefined) return { source: "none", reason: "no-pull-request" };
  const description = await readDescription(deps, options.pullNumber);
  if (description === undefined) return { source: "none", reason: "description-unreadable" };
  const read = readDescriptionContract(description);
  if (read.kind === "none") return { source: "none", reason: "no-block" };
  if (read.kind === "unusable") {
    return { source: "none", reason: "unusable", from: "description", problem: read.problem };
  }
  const { document } = read;
  const taskId = document.form === "whole" ? document.contract.taskId : document.taskId;
  const repository = deps.context.payload.repository?.full_name;
  const answer: Answer =
    options.policy === "auto" || options.policy === "required"
      ? await fetchTaskContract(deps, {
          origin: options.origin,
          repository: typeof repository === "string" ? repository : "",
          taskId,
        })
      : { app: "not-asked" };
  const used: TaskContractInput =
    answer.app === "found"
      ? { source: "app", contract: answer.contract, app: "found" }
      : document.form === "whole"
        ? { source: "description", contract: document.contract, app: answer.app }
        : { source: "none", reason: "reference-only", taskId, app: answer.app };
  deps.info(
    used.source === "none"
      ? `pharn-guard: no task contract for the task ${taskId} (pharn.dev: ${answer.app})`
      : `pharn-guard: read the task contract of the task ${taskId} (source: ${used.source})`,
  );
  return used;
}
