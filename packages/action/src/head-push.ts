import { OBJECT_ID } from "@pharn-guard/node-io";
import type { ActionDeps } from "./run.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * When the head branch of a pull request came to point at its head commit: the push time of the commits a merge queue or
 * push run judges (CORE-1646). Such a run has no payload that names a push, so GitHub's list of the branch's changes is
 * asked (`GET /repos/{owner}/{repo}/activity` of the head repository, the newest 100), and the time of the newest one
 * that left the branch at the head commit is returned as GitHub wrote it. `decideAcceptLabel` reads it as the push time:
 * a label applied before it is stale.
 *
 * Later changes of the branch do not count: a merged pull request keeps its head, while its branch may be deleted or
 * pushed to again. Never rejects. Undefined means unreadable, and the label is then ignored: the pull request or the list
 * cannot be read (a private or deleted fork, a token without `contents: read`), an entry has another shape or names
 * another branch, or none of the 100 names the head commit. Everything read is untrusted and nothing of it is logged.
 */
export async function readHeadPushTime(deps: Pick<ActionDeps, "api">, pullNumber: number): Promise<unknown> {
  try {
    const head: unknown = await deps.api.getPullRequestHead?.(pullNumber);
    if (!isRecord(head)) return undefined;
    const { owner, repo, ref, sha } = head;
    if (!isName(owner) || !isName(repo) || !isName(ref)) return undefined;
    if (typeof sha !== "string" || !OBJECT_ID.test(sha)) return undefined;
    const branch = `refs/heads/${ref}`;
    const answer: unknown = await deps.api.listRefActivity?.({ owner, repo, ref: branch });
    if (!isRecord(answer) || !Array.isArray(answer.activity)) return undefined;
    for (const entry of answer.activity as unknown[]) {
      // An entry of another branch means the list is not the one asked for: nothing in it is a push time of this branch.
      if (!isRecord(entry) || entry.ref !== branch) return undefined;
      if (entry.after === sha) return entry.timestamp;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
