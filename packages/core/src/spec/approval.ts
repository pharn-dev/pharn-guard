import { GITHUB_LOGIN, isRecord, sameName } from "../acceptLabel.js";
import { parseIsoInstant } from "../isoInstant.js";
import { type DescriptionContract, readDescriptionContract } from "./block.js";
import { CONTRACT_APPROVAL_LABEL, type ContractApproval, type TaskContractDocument } from "./types.js";

/**
 * A reviewer's approval of the task contract in a pull request description: the label below, applied by a user who is
 * not the author, while the description held the contract it holds now. It lets an org policy's `block` bind that
 * contract, or fails a run whose contract changed since; it never lowers a level, so nothing here has to be hidden from
 * an author. The Action reads the events and the description's history and passes them in. Everything is checked here:
 * what cannot be told is `unreadable`, never an approval and never silence.
 */

/** GitHub keeps this many versions of a description: the original and the newest others. It drops those in between. */
const KEPT_VERSIONS = 100;

/** An event as the walk reads it. */
type LabelEvent =
  | { kind: "other" }
  | { kind: "unreadable" }
  | { kind: "ours"; added: boolean; actorType: string; login: unknown; at: unknown };

/** What one issue event says about the approval label. */
function labelEventOf(event: unknown): LabelEvent {
  if (!isRecord(event) || typeof event.event !== "string") return { kind: "unreadable" };
  if (event.event !== "labeled" && event.event !== "unlabeled") return { kind: "other" };
  const { label, actor } = event;
  if (!isRecord(label) || typeof label.name !== "string") return { kind: "unreadable" };
  if (!sameName(label.name, CONTRACT_APPROVAL_LABEL)) return { kind: "other" };
  if (!isRecord(actor) || typeof actor.type !== "string") return { kind: "unreadable" };
  return {
    kind: "ours",
    added: event.event === "labeled",
    actorType: actor.type,
    login: actor.login,
    at: event.created_at,
  };
}

/** True when a user account ever added or removed the approval label: only then is the description's history needed. */
export function needsDescriptionHistory(events: unknown): boolean {
  return (
    Array.isArray(events) &&
    events.some((entry) => {
      const event = labelEventOf(entry);
      return event.kind === "ours" && event.actorType === "User";
    })
  );
}

const UNREADABLE = { state: "unusable", reason: "unreadable" } as const satisfies ContractApproval;

/**
 * The author's login, or null for an author that is no user account, whom no user can be: GraphQL gives a bot's login
 * without `[bot]`, so comparing it could shut out a reviewer of the same name. Undefined when it cannot be read.
 */
function authorOf(history: unknown): string | null | undefined {
  if (!isRecord(history) || !isRecord(history.author)) return undefined;
  const { __typename: type, login } = history.author;
  if (typeof type !== "string" || type === "" || typeof login !== "string" || login === "") return undefined;
  return type === "User" ? login : null;
}

/**
 * The description as it was at `at` (milliseconds), from the raw `pullRequest` node of the history query; undefined when
 * that cannot be told. An edit in the same second as the label counts as made after it. GitHub documents an entry's
 * `diff` as a summary and gives the full text, so the newest one must equal the body: if that ever changes, nothing is
 * approved in error. When the entry in question is the original version and the list is full, versions between it and the
 * next may have been dropped, and the approved one may be among them.
 */
function textAtLabel(history: unknown, at: number): string | undefined {
  if (!isRecord(history) || typeof history.body !== "string") return undefined;
  const { body, lastEditedAt, userContentEdits } = history;
  const edits = isRecord(userContentEdits) ? userContentEdits : undefined;
  const entries: unknown = edits?.nodes;
  if (lastEditedAt === null) {
    const none = userContentEdits === null || (Array.isArray(entries) && entries.length === 0);
    return none ? body : undefined;
  }
  const edited = parseIsoInstant(lastEditedAt);
  if (edited === undefined) return undefined;
  if (edited < at) return body;

  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const times: number[] = [];
  for (const entry of entries) {
    const time = isRecord(entry) ? parseIsoInstant(entry.editedAt) : undefined;
    if (time === undefined || time > (times.at(-1) ?? time)) return undefined;
    times.push(time);
  }
  const [newest] = entries;
  if (times[0] !== edited || newest.deletedAt !== null || newest.diff !== body) return undefined;
  const index = times.findIndex((time) => time < at);
  if (index === -1) return undefined;
  const more = isRecord(edits?.pageInfo) ? edits.pageInfo.hasNextPage !== false : true;
  if (index === entries.length - 1 && (entries.length >= KEPT_VERSIONS || more)) return undefined;
  const { deletedAt, diff } = entries[index];
  return deletedAt === null && typeof diff === "string" ? diff : undefined;
}

/** A contract in one spelling: every list sorted, and without the fields that do not bind anything. */
function canonical(document: TaskContractDocument): string {
  if (document.form === "reference") return JSON.stringify(["reference", document.taskId]);
  const { taskId, criteria, allowedPaths, protectedPaths } = document.contract;
  const sorted = (list: readonly string[] | undefined) => (list === undefined ? null : [...list].sort());
  return JSON.stringify([
    "whole",
    taskId,
    // The ids of a contract are distinct, so sorting the rows by their text sorts them by id.
    criteria.map(({ id, text, tests }) => JSON.stringify([id, text, sorted(tests)])).sort(),
    sorted(allowedPaths),
    sorted(protectedPaths),
  ]);
}

/**
 * Whether two documents ask for the same: the form, the task id, the criteria with their texts and tests, and the path
 * lists. The order of a list does not count, nor do `unassigned_tests`, `tests_declared_by` and `task.sha256`.
 */
export function sameContract(a: TaskContractDocument, b: TaskContractDocument): boolean {
  return canonical(a) === canonical(b);
}

/**
 * Decides the approval from the pull request's issue events (oldest first, as the API lists them; undefined when they
 * could not be read), the raw answer of the history query (undefined when it was not asked or failed) and the block the
 * run read from the description. An approval stands only when that block and the history's newer body both hold it. The newest event of a user who is not the author decides: `unlabeled` ends an approval,
 * `labeled` is one. The author's own events and those of any other account are passed over, and so is every push.
 * Undefined when no approval was given.
 */
export function decideContractApproval(input: {
  events: unknown;
  history: unknown;
  block: DescriptionContract;
}): ContractApproval | undefined {
  const { events, history, block } = input;
  if (!Array.isArray(events)) return UNREADABLE;
  const author = authorOf(history);
  let present: boolean | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = labelEventOf(events[i]);
    if (event.kind === "other") continue;
    if (event.kind === "unreadable") return UNREADABLE;
    present ??= event.added;
    if (event.actorType !== "User") continue;
    const { login } = event;
    if (typeof login !== "string" || !GITHUB_LOGIN.test(login) || author === undefined) return UNREADABLE;
    if (author !== null && sameName(login, author)) continue;
    if (!event.added) break;

    const at = parseIsoInstant(event.at);
    const text = at === undefined ? undefined : textAtLabel(history, at);
    if (text === undefined) return UNREADABLE;
    const approved = readDescriptionContract(text);
    if (approved.kind !== "document") return { state: "unusable", reason: "no-contract" };
    // The block was read before the history: an edit between the two reads is in `body` only.
    const now = readDescriptionContract((history as { body: string }).body);
    return [block, now].every((read) => read.kind === "document" && sameContract(approved.document, read.document))
      ? { state: "stands", by: login }
      : { state: "unusable", reason: "changed" };
  }
  return present === true ? { state: "not-counted" } : undefined;
}
