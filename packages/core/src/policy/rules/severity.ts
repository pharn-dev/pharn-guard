import type { MessageLevel } from "../../report.js";
import { cutCodeUnits } from "../../text.js";
import type { IgnoredSetting, ResolvedPolicy } from "../resolved.js";
import type { PolicyDocument, PolicyRuleId, PolicySeverity } from "../types.js";
import type { PolicyViolationSeverity } from "./types.js";

/** `off < info < warn < block`. */
const RANK: Record<PolicySeverity, number> = { off: 0, info: 1, warn: 2, block: 3 };

/** The longest `detail` a violation may carry (the schema's `maxLength`). */
const MAX_DETAIL = 300;

/**
 * The severity a rule's finding gets: the policy's `policy.rules` value for the id when it is stricter than the finding's
 * default, else the default. A policy file can only raise it: a lower value, `off` included, is reported as `lowered`
 * and not applied. For a policy united with its merge-base copy (`policy.copies`), the severity reads the united value
 * (the strictest of the two copies) and `lowered` reads the copies: the head copy's value is below the fallback, or its
 * effective value `max(fallback, head)` is below the base copy's.
 */
export function resolveSeverity(
  policy: ResolvedPolicy,
  id: PolicyRuleId,
  fallback: PolicyViolationSeverity,
): { severity: PolicyViolationSeverity; lowered: boolean } {
  const value = ruleOf(policy.document ?? undefined, id);
  if (value === undefined || policy.source !== "file") return { severity: fallback, lowered: false };
  const lowered = ruleLowered(policy, id, fallback);
  return { severity: RANK[value] > RANK[fallback] ? (value as PolicyViolationSeverity) : fallback, lowered };
}

/** A rule value of one copy of a policy document. */
function ruleOf(document: PolicyDocument | undefined, id: PolicyRuleId): PolicySeverity | undefined {
  const rules = document?.policy?.rules;
  return rules !== undefined && Object.hasOwn(rules, id) ? rules[id] : undefined;
}

/** `max(floor, value)` on the severity order; a value that is not set counts as the floor. */
function effectiveRank(floor: PolicySeverity, value: PolicySeverity | undefined): number {
  return Math.max(RANK[floor], value === undefined ? -1 : RANK[value]);
}

/**
 * Whether a `file:` policy's value of `policy.rules.<id>` was looser than what applies: the head copy's value is below
 * `fallback`, or, with the merge-base copy united in, its effective value is below the base copy's. Without `copies` the
 * document is the head copy.
 */
function ruleLowered(policy: ResolvedPolicy, id: PolicyRuleId, fallback: PolicySeverity): boolean {
  const head = ruleOf(policy.copies?.head ?? policy.document ?? undefined, id);
  if (head !== undefined && RANK[head] < RANK[fallback]) return true;
  if (policy.copies === undefined) return false;
  return effectiveRank(fallback, head) < effectiveRank(fallback, ruleOf(policy.copies.base, id));
}

/**
 * The severity of an opt-in rule, one whose default is `off` (P15): the policy's `policy.rules.<id>` value, or null when
 * it is not set or `off`, so a policy that does not name the rule changes nothing. A policy file's value applies, since
 * any value raises `off`; with `policy.copies` (a policy file the pull request edits, united with its merge-base copy)
 * the united value applies, the stricter of the two copies, and `lowered` says the head copy's value is below the base
 * copy's (a deleted key counts as `off`). Without a policy document: null.
 */
export function resolveOptInSeverity(
  policy: ResolvedPolicy,
  id: PolicyRuleId,
): { severity: PolicyViolationSeverity | null; lowered: boolean } {
  if (policy.source !== "file" || policy.document === null) return { severity: null, lowered: false };
  const value = ruleOf(policy.document, id);
  const severity = value === undefined || value === "off" ? null : value;
  return { severity, lowered: ruleLowered(policy, id, "off") };
}

/**
 * The severity of a rule that has a second, feature-specific setting next to `policy.rules.<id>` (P11 and its
 * `agents.protected_paths_mode`). `fallback` is the default of the finding's class, `off` for an opt-in rule (P16),
 * whose severity is then null until a value raises it. A policy file can only raise: the result is the strictest of the
 * fallback and every set value, null only when that is `off`; a feature value below the fallback is recorded in
 * `ignored`, and a `policy.rules` value below it is reported as `lowered`. Without a policy document the fallback
 * applies and nothing is recorded. `feature` reads the setting from a document; with `policy.copies` the severity reads
 * the united document and the records read the head copy (a feature value below the fallback) and both copies
 * (`lowered`, as `resolveSeverity`).
 */
export function resolveKeyedSeverity(
  policy: ResolvedPolicy,
  id: PolicyRuleId,
  keyed: {
    feature: (document: PolicyDocument) => PolicySeverity | undefined;
    featureSetting: string;
    fallback: PolicySeverity;
  },
): { severity: PolicyViolationSeverity | null; ignored: IgnoredSetting[]; lowered: boolean } {
  const { feature, featureSetting, fallback } = keyed;
  if (policy.source !== "file" || policy.document === null) {
    return { severity: fallback === "off" ? null : fallback, ignored: [], lowered: false };
  }
  // The feature value that applies is the document's (united with the merge-base copy when there is one); the one a record
  // is made from is the head copy's.
  const featureValue = feature(policy.document);
  const headFeatureValue = feature(policy.copies?.head ?? policy.document);
  const ruleValue = ruleOf(policy.document, id);
  let severity: PolicySeverity = fallback;
  for (const value of [featureValue, ruleValue]) {
    if (value !== undefined && RANK[value] > RANK[severity]) severity = value;
  }
  const ignored: IgnoredSetting[] =
    headFeatureValue !== undefined && RANK[headFeatureValue] < RANK[fallback]
      ? [{ setting: featureSetting, reason: "looser" }]
      : [];
  return {
    severity: severity === "off" ? null : severity,
    ignored,
    lowered: ruleValue !== undefined && ruleLowered(policy, id, fallback),
  };
}

/** The message level of a violation severity. */
export function levelOf(severity: PolicyViolationSeverity): MessageLevel {
  return severity === "block" ? "error" : severity === "warn" ? "warn" : "info";
}

/** The highest severity of a non-empty list. */
export function strongest(severities: readonly PolicyViolationSeverity[]): PolicyViolationSeverity {
  let top: PolicyViolationSeverity = "info";
  for (const severity of severities) if (RANK[severity] > RANK[top]) top = severity;
  return top;
}

/** Text of at most 300 characters: a longer one is cut (not inside a surrogate pair) and ends with `…`. */
export function boundDetail(text: string): string {
  return cutCodeUnits(text, MAX_DETAIL);
}
