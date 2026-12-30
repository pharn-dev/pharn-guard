import { withMessageFix } from "./fix/attach.js";
import { parseIsoInstant } from "./isoInstant.js";
import {
  type Message,
  type Report,
  type TestIntegritySignal,
  testIntegritySignalMessages,
  verdictOf,
} from "./report.js";
import { CONTRACT_APPROVAL_LABEL } from "./spec/types.js";
import { WHOLE_RUN_SENTENCE_LEADS } from "./testIntegrityUnreadable.js";
import { hasUnsafeChar } from "./text.js";

/**
 * The accept label: a pull request label that a reviewer who is not the PR author applies to record a sign-off on
 * test-integrity block findings. Only the Action looks at it. Everything here is a pure function over plain data: the
 * Action reads the pull request and its issue events and passes them in.
 */

/** The label name used when the `accept-label` input is empty. */
export const DEFAULT_ACCEPT_LABEL = "pharn/accepted";

/** Most code points an `accept-label` value may have. */
export const MAX_ACCEPT_LABEL_LENGTH = 50;

/**
 * What a GitHub user login looks like: 1 to 39 characters of letters, digits and hyphens, not starting with a hyphen;
 * or an Enterprise Managed User login, `handle_shortcode` (the handle, one `_` and a shortcode of 3 to 8 letters or
 * digits), at most 39 characters in all. No `[bot]` suffix on purpose: only a user account other than the author can
 * accept (`LOGIN_PATTERN` in agents.ts is the author pattern, Apps included, and documents the two forms).
 */
export const GITHUB_LOGIN =
  /^(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}|(?=[A-Za-z0-9_-]{1,39}$)[A-Za-z0-9][A-Za-z0-9-]*_[A-Za-z0-9]{3,8})$/;

const INVALID_LABEL =
  "the accept-label input must be at most 50 characters and must not contain control or invisible formatting characters";

const RESERVED_LABEL = `the accept-label input must not be ${CONTRACT_APPROVAL_LABEL}: that label approves a task contract, and one label must not do both`;

export type AcceptLabelValidation = { ok: true; label: string } | { ok: false; error: string };

/**
 * The accept label an input value names: trimmed, the default when empty or a spelling of the default in other letter
 * case. At most 50 code points and none of the control, invisible or bidirectional characters of text.ts (control
 * characters, zero-width and directional marks, line and paragraph separators, bidirectional embeddings, overrides and
 * isolates, the byte order mark): a right-to-left override in the label would make the fixed hint text around it read
 * differently from what it says. Not the label that approves a task contract, in any letter case. The error is one fixed
 * sentence that never repeats the value.
 */
export function validateAcceptLabel(raw: string): AcceptLabelValidation {
  const label = raw.trim();
  if (label === "") return { ok: true, label: DEFAULT_ACCEPT_LABEL };
  if ([...label].length > MAX_ACCEPT_LABEL_LENGTH || hasUnsafeChar(label)) return { ok: false, error: INVALID_LABEL };
  // One label for both would let the approval of a contract accept test-integrity blocks nobody looked at.
  if (sameName(label, CONTRACT_APPROVAL_LABEL)) return { ok: false, error: RESERVED_LABEL };
  // A spelling of the default in other letter case is the default: the hints, `accepted.label` and the absent
  // `acceptLabel` then all name `pharn/accepted`, as GitHub matches labels case-insensitively anyway.
  return { ok: true, label: isDefaultAcceptLabel(label) ? DEFAULT_ACCEPT_LABEL : label };
}

/** True when `label` is the default label in any ASCII letter case. */
export function isDefaultAcceptLabel(label: string): boolean {
  return sameName(label, DEFAULT_ACCEPT_LABEL);
}

/** ASCII letters to lower case, nothing else: `toLowerCase()` would fold the Kelvin sign U+212A into `k`. */
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Two label names or logins compared as GitHub compares them: ASCII letters case-insensitively, all else exactly. */
export function sameName(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a pull request's labels include `label` (compared case-insensitively). "unreadable" when `labels` is not a
 * list of objects with a string `name`.
 */
export function carriesAcceptLabel(labels: unknown, label: string): boolean | "unreadable" {
  if (!Array.isArray(labels)) return "unreadable";
  let found = false;
  for (const entry of labels) {
    if (!isRecord(entry) || typeof entry.name !== "string") return "unreadable";
    if (sameName(entry.name, label)) found = true;
  }
  return found;
}

/**
 * The issue events after which a pull request shows another diff without a push: its base branch was changed by a person,
 * or by GitHub when the old base was deleted, or the base branch was rewritten.
 */
const BASE_CHANGES: ReadonlySet<unknown> = new Set([
  "base_ref_changed",
  "automatic_base_change_succeeded",
  "base_ref_force_pushed",
]);

/** Why a label was not honoured. The last two mean that the label is stale: it was applied to another diff. */
export type AcceptIgnoredReason = "author" | "not-user" | "no-event" | "unreadable" | "stale" | "base-changed";

export type AcceptDecision = { honoured: true; by: string } | { honoured: false; reason: AcceptIgnoredReason };

/**
 * Decide from a pull request's issue events whether the accept label counts. The newest `labeled` event for the label
 * (compared case-insensitively; the API lists events oldest first) decides: its actor must be a user account whose
 * login is not the PR author's. Anything unreadable is not honoured.
 *
 * A label that would count is then judged for staleness, by two rules. `push` present means the caller knows when the
 * commits under review were pushed, and `push.at` is that time as GitHub gave it (the payload of a run a push started,
 * or the head branch's list of changes in a merge queue or push run): the label counts only when it was applied strictly
 * after the push. And any `head_ref_force_pushed` event in the list at or after the label's time makes it stale. A change of the
 * base branch (`BASE_CHANGES`) at or after the label's time does the same, as `base-changed`: the reviewer accepted the
 * findings of another diff (CORE-1646). All fail closed: a time the rules need that is not in GitHub's form
 * (`parseIsoInstant`) is `unreadable`, and unreadable beats stale, which beats `base-changed`. With no `push` and none of
 * these events no time is read at all.
 */
export function decideAcceptLabel(input: {
  label: string;
  authorLogin: string;
  events: unknown;
  push?: { at?: unknown };
}): AcceptDecision {
  const { label, authorLogin, events, push } = input;
  if (!Array.isArray(events)) return { honoured: false, reason: "unreadable" };
  let newest: Record<string, unknown> | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event: unknown = events[i];
    if (!isRecord(event) || event.event !== "labeled") continue;
    const named = event.label;
    if (isRecord(named) && typeof named.name === "string" && sameName(named.name, label)) {
      newest = event;
      break;
    }
  }
  if (newest === undefined) return { honoured: false, reason: "no-event" };
  const actor = newest.actor;
  if (!isRecord(actor)) return { honoured: false, reason: "unreadable" };
  if (typeof actor.type !== "string") return { honoured: false, reason: "unreadable" };
  // The type is judged before the login, so claude[bot] is a bot, not an unreadable login.
  if (actor.type !== "User") return { honoured: false, reason: "not-user" };
  const login = actor.login;
  if (typeof login !== "string" || !GITHUB_LOGIN.test(login)) return { honoured: false, reason: "unreadable" };
  if (sameName(login, authorLogin)) return { honoured: false, reason: "author" };
  const forcePushes = events.filter(
    (e): e is Record<string, unknown> => isRecord(e) && e.event === "head_ref_force_pushed",
  );
  const baseChanges = events.filter((e): e is Record<string, unknown> => isRecord(e) && BASE_CHANGES.has(e.event));
  if (push === undefined && forcePushes.length === 0 && baseChanges.length === 0) return { honoured: true, by: login };
  // Every time the rules need is read before any is judged, so an unreadable one beats stale.
  const labelTime = parseIsoInstant(newest.created_at);
  const pushTime = push === undefined ? undefined : parseIsoInstant(push.at);
  const forcePushTimes = forcePushes.map((e) => parseIsoInstant(e.created_at));
  const baseChangeTimes = baseChanges.map((e) => parseIsoInstant(e.created_at));
  if (
    labelTime === undefined ||
    (push !== undefined && pushTime === undefined) ||
    forcePushTimes.includes(undefined) ||
    baseChangeTimes.includes(undefined)
  ) {
    return { honoured: false, reason: "unreadable" };
  }
  if (
    (pushTime !== undefined && pushTime >= labelTime) ||
    forcePushTimes.some((t) => t !== undefined && t >= labelTime)
  ) {
    return { honoured: false, reason: "stale" };
  }
  if (baseChangeTimes.some((t) => t !== undefined && t >= labelTime)) {
    return { honoured: false, reason: "base-changed" };
  }
  return { honoured: true, by: login };
}

/**
 * The report with `testIntegrity.acceptLabel` set to `label`, unless it is the default label in any letter case, when
 * the report is returned as it is. Returns a new report; never changes its input.
 */
export function withAcceptLabel(report: Report, label: string): Report {
  if (isDefaultAcceptLabel(label)) return report;
  return { ...report, testIntegrity: { ...report.testIntegrity, acceptLabel: label } };
}

const TEST_INTEGRITY_SIGNAL_CODE = /^TEST_INTEGRITY_TI\d\d$/;

function isSignalMessage(message: Message): boolean {
  return TEST_INTEGRITY_SIGNAL_CODE.test(message.code);
}

/** The messages with `added` put after the last `TEST_INTEGRITY_TI*` message, or at the end when there is none. */
function insertAfterSignalMessages(messages: readonly Message[], added: readonly Message[]): Message[] {
  let last = -1;
  messages.forEach((m, i) => {
    if (isSignalMessage(m)) last = i;
  });
  if (last === -1) return [...messages, ...added];
  return [...messages.slice(0, last + 1), ...added, ...messages.slice(last + 1)];
}

function signalsVerdict(signals: readonly TestIntegritySignal[]): "pass" | "warn" | "fail" {
  if (signals.some((s) => s.severity === "block")) return "fail";
  if (signals.some((s) => s.severity === "warn")) return "warn";
  return "pass";
}

/**
 * Whether a message is an error the accept label lowers to a warning: a `TEST_INTEGRITY_TEXT_TRUNCATED` error, or a
 * `TEST_INTEGRITY_INDEX_UNAVAILABLE` error whose text holds no whole-run sentence (`WHOLE_RUN_SENTENCE_LEADS`), that is,
 * a per-file error. A message that holds a per-file error and a whole-run sentence stays an error: the did-not-run error
 * is never lifted.
 */
export function isLiftableUnreadableError(message: Message): boolean {
  if (message.level !== "error") return false;
  if (message.code === "TEST_INTEGRITY_TEXT_TRUNCATED") return true;
  if (message.code !== "TEST_INTEGRITY_INDEX_UNAVAILABLE") return false;
  return !WHOLE_RUN_SENTENCE_LEADS.some((lead) => message.text.includes(lead));
}

/**
 * Whether the accept label is worth looking at for this report: the mode is `block` and the report holds a `block`
 * signal or a message `isLiftableUnreadableError`. Anything else asks nothing.
 */
export function acceptLabelApplies(report: Report): boolean {
  if (report.testIntegrity.mode !== "block") return false;
  return (
    report.testIntegrity.signals.some((s) => s.severity === "block") || report.messages.some(isLiftableUnreadableError)
  );
}

/**
 * A reviewer's sign-off: every `block` signal becomes `warn` (same id, path, line, detail), the `TEST_INTEGRITY_TI*`
 * messages are rebuilt from the new severities, every per-file `TEST_INTEGRITY_INDEX_UNAVAILABLE` error and every
 * `TEST_INTEGRITY_TEXT_TRUNCATED` error becomes a warning (`isLiftableUnreadableError`; text and fix kept, the
 * did-not-run error stays), one `TEST_INTEGRITY_ACCEPTED` message and `testIntegrity.accepted` record who accepted it,
 * and both verdicts are recomputed. Other messages, such as a diff coverage error, stay. `by` must already be a
 * validated login. Returns a new report; never changes its input.
 */
export function acceptTestIntegrity(report: Report, accepted: { label: string; by: string }): Report {
  const signals = report.testIntegrity.signals.map((s) =>
    s.severity === "block" ? { ...s, severity: "warn" as const } : s,
  );
  const accepting: Message = withMessageFix({
    level: "info",
    code: "TEST_INTEGRITY_ACCEPTED",
    text: `The accept label "${accepted.label}" was applied by ${accepted.by}, who is not the PR author, so the block findings above are warnings.`,
  });
  // The TI02 and TI05 messages keep their text (and the "not listed" counts only the report held); their level follows.
  const rebuilt = testIntegritySignalMessages(signals, { previous: report.messages }).map(withMessageFix);
  const messages: Message[] = [];
  let placed = false;
  for (const message of report.messages) {
    if (!isSignalMessage(message)) {
      messages.push(isLiftableUnreadableError(message) ? { ...message, level: "warn" } : message);
      continue;
    }
    if (placed) continue;
    messages.push(...rebuilt, accepting);
    placed = true;
  }
  if (!placed) messages.push(...rebuilt, accepting);
  return {
    ...report,
    verdict: verdictOf(messages),
    messages,
    testIntegrity: {
      ...report.testIntegrity,
      verdict: signalsVerdict(signals),
      accepted: { label: accepted.label, by: accepted.by },
      signals,
    },
  };
}

const IGNORED_BECAUSE: Record<AcceptIgnoredReason, string> = {
  author: "it was applied by the PR author, and a reviewer other than the author must apply it",
  "not-user": "it was not applied by a user account",
  "no-event": "no labeling event for it was found",
  unreadable: "the pull request or its labeling events could not be read",
  stale: "commits were pushed after the label was applied, so the label must be applied again",
  "base-changed": "the base branch changed after the label was applied, so the label must be applied again",
};

/**
 * The label was looked at and does not count: one `TEST_INTEGRITY_ACCEPT_IGNORED` warn message after the
 * `TEST_INTEGRITY_TI*` messages, and nothing else changes except the verdict recomputed from the messages. The text is
 * a fixed sentence and the label; no login and nothing the API returned goes in it. Returns a new report.
 */
export function ignoreAcceptLabel(report: Report, label: string, reason: AcceptIgnoredReason): Report {
  const ignored: Message = withMessageFix({
    level: "warn",
    code: "TEST_INTEGRITY_ACCEPT_IGNORED",
    text: `The accept label "${label}" was ignored: ${IGNORED_BECAUSE[reason]}.`,
  });
  const messages = insertAfterSignalMessages(report.messages, [ignored]);
  return { ...report, verdict: verdictOf(messages), messages };
}
