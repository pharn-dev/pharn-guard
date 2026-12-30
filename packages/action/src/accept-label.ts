import {
  type AcceptIgnoredReason,
  acceptLabelApplies,
  acceptTestIntegrity,
  carriesAcceptLabel,
  decideAcceptLabel,
  ignoreAcceptLabel,
  type Report,
  withAcceptLabel,
} from "@pharn-guard/core";
import { readHeadPushTime } from "./head-push.js";
import type { ActionDeps } from "./run.js";

/** Most pages of issue events read (100 events each); a longer list is not read and the label is ignored. */
export const MAX_EVENT_PAGES = 10;

/** The reasons that mean the label was applied to another diff: the Action removes such a label. */
const isStale = (reason: AcceptIgnoredReason): boolean => reason === "stale" || reason === "base-changed";

type Reads = Pick<ActionDeps, "api" | "info">;

/**
 * What started the run: `push` is set for a `synchronize` run, with the payload's `updated_at` and labels (untrusted).
 * `find` is set for a merge queue or push run, which has no `pullNumber`: it looks for the one pull request the run is
 * about and never rejects.
 */
export type AcceptRun = {
  pullNumber: number | undefined;
  push?: { at: unknown; labels: unknown } | undefined;
  find?: () => Promise<number | undefined>;
};

/**
 * Apply the accept label to the report `check()` returned. The label is only looked at when the run is for a pull
 * request (`pullNumber` is given, or `find` finds it), test integrity is in mode block, and at least one signal blocks or
 * a per-file `TEST_INTEGRITY_INDEX_UNAVAILABLE` or a `TEST_INTEGRITY_TEXT_TRUNCATED` error stands (`acceptLabelApplies`; the
 * did-not-run error alone asks nothing). Then the pull request is read; nothing more is asked unless it carries the
 * label. Whatever cannot be read, or does not have the expected shape, counts as unreadable: the label is ignored and
 * the blocks stand. The only text taken from the API is a login that matches GitHub's login pattern, and only when the
 * label is honoured; its own log lines and messages are fixed. A retried 5xx, rate limit or network error first logs
 * the shared request policy's retry line (method, URL and GitHub's error message), as for every GitHub API call.
 *
 * A label applied before the push that started the run, a force push or a change of the base branch is stale
 * (`decideAcceptLabel`): it is ignored, and the Action removes it from the pull request, the one write the accept label makes. A push run
 * (`run.push`) in mode block with no block finding looks at the label too (the sweep path), only to remove a stale one;
 * that path never changes the report. The removal's own outcome is one fixed info line, and it never fails the step.
 *
 * A merge queue or push run (`run.find`) asks for its pull request only on the block path, and follows the same rules but
 * writes nothing: a stale label is ignored there and stays. With no pull request found the report is returned unchanged,
 * without a message, since a direct push has none. No push started such a run, so for a label that would count it reads
 * when the pull request's head was pushed (`readHeadPushTime`) and judges the label against that time: a label applied
 * before the commits the run holds is stale, and a time that cannot be read is unreadable.
 */
export async function applyAcceptLabel(deps: Reads, report: Report, label: string, run: AcceptRun): Promise<Report> {
  const { push, find } = run;
  const labelled = withAcceptLabel(report, label);
  const blockPath = acceptLabelApplies(labelled);
  const pullNumber = run.pullNumber ?? (blockPath ? await find?.() : undefined);
  if (pullNumber === undefined) return labelled;
  // Only a run of the pull request itself may write to it. A run that found its pull request only reads.
  const landed = run.pullNumber === undefined;
  const mayRemove = !landed;
  if (!blockPath && !(push !== undefined && labelled.testIntegrity.mode === "block")) return labelled;
  const pushInput = push === undefined ? {} : { push: { at: push.at } };

  // The name is always the configured label, never one read from the API or the payload.
  const removeStale = async (): Promise<void> => {
    try {
      if (deps.api.removeLabel === undefined) throw new Error("the API cannot remove a label");
      await deps.api.removeLabel(pullNumber, label);
      deps.info("accept label removed: stale");
    } catch {
      deps.info("accept label not removed: the request failed");
    }
  };

  if (!blockPath && push !== undefined) {
    // The sweep path: no block finding, so the report is never touched and only the removal is logged.
    if (carriesAcceptLabel(push.labels, label) === false) return labelled;
    let signoff: { author: unknown; labels: unknown };
    try {
      signoff = await deps.api.getPullRequestSignoff(pullNumber);
    } catch {
      return labelled;
    }
    const author = loginOf(signoff?.author);
    if (author === undefined || carriesAcceptLabel(signoff.labels, label) !== true) return labelled;
    const events = await readEvents(deps, pullNumber);
    if (events === undefined) return labelled;
    const decision = decideAcceptLabel({ label, authorLogin: author, events, ...pushInput });
    if (!decision.honoured && isStale(decision.reason)) await removeStale();
    return labelled;
  }

  const ignored = async (reason: AcceptIgnoredReason): Promise<Report> => {
    deps.info(`accept label ignored: ${reason}`);
    if (isStale(reason) && mayRemove) await removeStale();
    return ignoreAcceptLabel(labelled, label, reason);
  };

  let signoff: { author: unknown; labels: unknown };
  try {
    signoff = await deps.api.getPullRequestSignoff(pullNumber);
  } catch {
    return await ignored("unreadable");
  }
  const authorLogin = loginOf(signoff?.author);
  if (authorLogin === undefined) return await ignored("unreadable");
  const carries = carriesAcceptLabel(signoff.labels, label);
  if (carries === "unreadable") return await ignored("unreadable");
  // No label, nothing asked: no events request and no message.
  if (!carries) return labelled;

  const events = await readEvents(deps, pullNumber);
  if (events === undefined) return await ignored("unreadable");
  let decision = decideAcceptLabel({ label, authorLogin, events, ...pushInput });
  if (decision.honoured && landed) {
    // The pull request's own runs removed a label that a push made stale, unless none ran or its token was read-only.
    // This run cannot rely on that: it asks when the head was pushed, only now that the answer can change the outcome.
    const at = await readHeadPushTime(deps, pullNumber);
    if (at === undefined) deps.info("accept label: the time of the pull request's last push could not be read");
    decision = decideAcceptLabel({ label, authorLogin, events, push: { at } });
  }
  if (!decision.honoured) return await ignored(decision.reason);
  deps.info("accept label honoured");
  return acceptTestIntegrity(labelled, { label, by: decision.by });
}

/** A non-empty string login of a GitHub user object, or undefined. */
function loginOf(user: unknown): string | undefined {
  if (typeof user !== "object" || user === null) return undefined;
  const login = (user as { login?: unknown }).login;
  return typeof login === "string" && login !== "" ? login : undefined;
}

/**
 * All issue events of the pull request, oldest first, read in pages of 100. Undefined when a request rejects, a page is
 * not a list, or the list does not end within MAX_EVENT_PAGES pages.
 */
export async function readEvents(deps: Pick<ActionDeps, "api">, pullNumber: number): Promise<unknown[] | undefined> {
  const events: unknown[] = [];
  try {
    for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
      const res = await deps.api.listIssueEvents(pullNumber, page);
      if (typeof res !== "object" || res === null || !Array.isArray(res.events)) return undefined;
      events.push(...res.events);
      if (res.hasNext !== true) return events;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
