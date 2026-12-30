import { OBJECT_ID, type RunRevisions } from "@pharn-guard/node-io";
import type { ActionDeps } from "./run.js";

/**
 * The temporary branch of a merge queue entry, which names the entry's pull request. GitHub writes the ref; only its
 * prefix is documented, so a name of any other form names no pull request. The number has at most 10 digits, as the
 * `pr-number` input.
 */
const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/[^\n]+\/pr-([1-9][0-9]{0,9})-(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const NOT_LOOKED = "accept label not looked at: this run is not exactly one commit of one pull request";

type Deps = Pick<ActionDeps, "api" | "context" | "git" | "info">;

/**
 * The pull request a `push` or `merge_group` run is about, for the accept label (CORE-1646), or undefined. The run has to
 * judge exactly one commit: the event's own, whose first parent is the base the diff was taken against. That one rule
 * keeps the sign-off of one pull request off another's change: a push that landed several pull requests, a rebase merge
 * of several commits, a base further back and a shallow clone (no parent printed) all name none.
 *
 * In a queue run the queue's branch names the pull request; in a push run GitHub is asked which pull request the commit
 * is the merge of (`landedNumber`). Never rejects: whatever cannot be read is undefined, and the block stands. The event
 * and the API's answer are untrusted: nothing of them is logged but the number.
 */
export async function findLandedPullRequest(
  deps: Deps,
  revisions: RunRevisions | undefined,
): Promise<number | undefined> {
  let number: number | undefined;
  try {
    const head = await singleCommit(deps, revisions);
    if (head !== undefined) {
      number = deps.context.eventName === "merge_group" ? queuedNumber(deps) : await landedNumber(deps, head);
    }
  } catch {
    number = undefined;
  }
  deps.info(
    number === undefined
      ? NOT_LOOKED
      : `accept label: looking at pull request #${number}, the one this run landed or queued`,
  );
  return number;
}

/** The run's head when it is the event's commit and its first parent is the run's base; undefined otherwise. */
async function singleCommit(deps: Deps, revisions: RunRevisions | undefined): Promise<string | undefined> {
  const ends = await revisions?.resolve();
  if (ends === undefined || "unresolved" in ends) return undefined;
  const { eventName, sha, payload } = deps.context;
  if (ends.head !== (eventName === "merge_group" ? payload.merge_group?.head_sha : sha)) return undefined;
  const printed = await deps.git(["rev-list", "--parents", "--max-count=1", "--end-of-options", ends.head]);
  const [commit, firstParent] = printed.trim().split(" ");
  if (commit !== ends.head || firstParent === undefined || !OBJECT_ID.test(firstParent)) return undefined;
  return firstParent === ends.base ? ends.head : undefined;
}

function queuedNumber(deps: Deps): number | undefined {
  const ref = deps.context.payload.merge_group?.head_ref;
  const digits = typeof ref === "string" ? QUEUE_REF.exec(ref)?.[1] : undefined;
  return digits === undefined ? undefined : Number(digits);
}

/**
 * The one merged pull request of this repository whose merge commit is `head`. GitHub also lists pull requests that only
 * contain the commit, so each entry is compared. Undefined for none, several, a further page or an entry of another shape.
 */
async function landedNumber(deps: Deps, head: string): Promise<number | undefined> {
  const repositoryId = deps.context.payload.repository?.id;
  if (deps.api.listCommitPullRequests === undefined || !Number.isInteger(repositoryId)) return undefined;
  const { pulls, hasNext } = await deps.api.listCommitPullRequests(head);
  if (!Array.isArray(pulls) || hasNext !== false) return undefined;
  const numbers: unknown[] = [];
  for (const entry of pulls as unknown[]) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const pull = entry as {
      number?: unknown;
      merged_at?: unknown;
      merge_commit_sha?: unknown;
      base?: { repo?: { id?: unknown } | null } | null;
    };
    if (typeof pull.merged_at !== "string" || pull.merge_commit_sha !== head) continue;
    if (pull.base?.repo?.id === repositoryId) numbers.push(pull.number);
  }
  const [number] = numbers;
  return numbers.length === 1 && Number.isSafeInteger(number) && (number as number) > 0
    ? (number as number)
    : undefined;
}
