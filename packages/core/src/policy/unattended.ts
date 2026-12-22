import type { AgentPrDetection, AgentPrFacts } from "../agents.js";
import { agentPolicyOf, detectUnderPolicy } from "./agents.js";
import type { ResolvedPolicy } from "./resolved.js";

/** The size caps of an unattended fix (rule P14) for each cap the policy does not set, so the key never means "no cap". */
export const UNATTENDED_FIX_CAPS = { maxFiles: 25, maxChangedLines: 800 } as const;

/** Whether the policy holds unattended fixes. A `file:` policy never does: the pull request carries that file. */
const holdsFixes = (policy: ResolvedPolicy | undefined): boolean =>
  policy?.source === "app" && policy.document?.agents?.unattended_fixes === true;

/**
 * Whether the run judges an unattended fix (CORE-481): an app policy sets `agents.unattended_fixes`, the pull request
 * counts as an agent's, and it names an incident (`fixes`, what `meta.fixes` holds; empty outside a pull request run).
 * P13 to P16 and the scope of the fix task then apply at `block`, whatever else the policy says. A `file:` policy never
 * turns it on: the pull request carries that file.
 */
export function isUnattendedFix(
  policy: ResolvedPolicy | undefined,
  detection: Pick<AgentPrDetection, "isAgentPr"> | undefined,
  fixes: readonly string[],
): boolean {
  return holdsFixes(policy) && detection?.isAgentPr === true && fixes.length > 0;
}

/**
 * Whether an agent's pull request may be an unattended fix and nobody can tell: the key is on, its commits could not be
 * read (`incidentsUnread`) and no label names an incident. Rule P16 then fails the check, and nothing else of the set
 * applies. It takes evidence of an agent (the author or a label), not `isAgentPr`: unread commits set that for everyone,
 * so a GitHub outage would stop every person's pull request.
 */
export function isIncidentUnknown(
  policy: ResolvedPolicy | undefined,
  detection: Pick<AgentPrDetection, "evidence"> | undefined,
  fixes: readonly string[],
  incidentsUnread: boolean,
): boolean {
  return holdsFixes(policy) && incidentsUnread && fixes.length === 0 && (detection?.evidence.length ?? 0) > 0;
}

/** `isUnattendedFix` from the raw facts, for the Action, which asks pharn.dev for the fix task before `check()` runs. */
export function asksForFixTask(
  policy: ResolvedPolicy | undefined,
  facts: AgentPrFacts,
  fixes: readonly string[],
): boolean {
  // An app policy's lists do not depend on the diff or a merge-base copy, so this is the detection `check()` makes.
  const agentPolicy = agentPolicyOf(policy, { base: undefined, diff: null });
  return isUnattendedFix(policy, detectUnderPolicy(facts, agentPolicy), fixes);
}
