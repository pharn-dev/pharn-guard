/**
 * The fix task of an unattended fix (CORE-481): under an app policy with `agents.unattended_fixes`, an agent pull request
 * that names an incident is held to the task pharn.dev wrote for it. The task is asked for by the id its commits name, and
 * only pharn.dev's answer counts: no copy in the description, a file or a commit is looked for. The request sends the
 * OIDC token, the repository name and the task id. Whatever goes wrong is a reason, and `check()` fails on every one.
 */
import {
  type AgentPrFacts,
  type FixTask,
  type FixTaskInput,
  type FixTaskReason,
  fixTaskMismatch,
  namedFixTask,
  parseFixTask,
} from "@pharn-guard/core";
import { type AppClientDeps, appRequest, requestAppToken } from "./app-client.js";
import { JSON_CONTENT_TYPE, REPOSITORY } from "./policy-fetch.js";
import type { ActionDeps } from "./run.js";

/** The route pharn.dev serves a fix task on, followed by the id; pharn-app decides it, so it is spelled here only. */
const FIX_TASKS_PATH = "/api/v1/fix-tasks/";

const NO_TOKEN_LINE = "pharn-guard: no OIDC token is available, so pharn.dev is not asked for the fix task";

type Answer = { task: FixTask } | { reason: Extract<FixTaskReason, "not-asked" | "unknown" | "no-answer" | "invalid"> };

/**
 * Asks pharn.dev for one fix task. A 204 or a 404 is `unknown`: the app has no such task for the token's repository. A
 * JSON 200 that is not a valid incident task is `invalid`; anything else is `no-answer`, and nothing of it is quoted.
 * `taskId` is of the id grammar, which holds no character a path treats specially.
 */
export async function fetchFixTask(
  deps: AppClientDeps,
  options: { origin: URL; repository: string; taskId: string },
): Promise<Answer> {
  if (!REPOSITORY.test(options.repository)) return { reason: "not-asked" };
  // Logs its one line when the job offers no token.
  const token = await requestAppToken(deps, NO_TOKEN_LINE);
  if (token.kind !== "token") return { reason: "not-asked" };
  const url = new URL(`${FIX_TASKS_PATH}${options.taskId}`, options.origin);
  url.searchParams.set("repo", options.repository);
  const result = await appRequest(deps, { url, token: token.token });
  if (result.kind !== "response") return { reason: "no-answer" };
  if (result.status === 204 || result.status === 404) return { reason: "unknown" };
  if (result.status !== 200 || result.tooLarge === true || !JSON_CONTENT_TYPE.test(result.contentType ?? "")) {
    return { reason: "no-answer" };
  }
  const task = parseFixTask(result.body ?? "");
  return task === undefined ? { reason: "invalid" } : { task };
}

/**
 * The fix task the pull request is held to, or why there is none. Never rejects for anything the pull request or
 * pharn.dev holds. The log gets fixed words and the task id, never the incident's.
 */
export async function obtainFixTask(
  deps: ActionDeps,
  options: { pr: AgentPrFacts["pr"]; fixes: readonly string[]; headRef: unknown; origin: URL },
): Promise<FixTaskInput> {
  const none = (taskId: string | null, reason: FixTaskReason): FixTaskInput => {
    deps.info(`pharn-guard: no fix task can be used (${reason})`);
    return { state: "none", taskId, reason };
  };
  const named = namedFixTask(options.pr, options.fixes);
  if ("reason" in named) return none(null, named.reason);
  const { taskId, incident } = named;
  const { full_name: fullName, id: repositoryId } = deps.context.payload.repository ?? {};
  const repository = typeof fullName === "string" ? fullName : "";
  const answer = await fetchFixTask(deps, { origin: options.origin, repository, taskId });
  if ("reason" in answer) return none(taskId, answer.reason);
  const mismatch = fixTaskMismatch(answer.task, {
    taskId,
    incident,
    repository,
    ...(typeof repositoryId === "number" ? { repositoryId } : {}),
    headRef: options.headRef,
  });
  if (mismatch !== undefined) return none(taskId, mismatch);
  deps.info(`pharn-guard: read the fix task ${taskId} from pharn.dev`);
  return { state: "in-use", task: answer.task };
}
