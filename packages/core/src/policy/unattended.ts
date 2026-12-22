import type { AgentPrDetection, AgentPrFacts } from "../agents.js";
import { agentPolicyOf, detectUnderPolicy } from "./agents.js";
import type { ResolvedPolicy } from "./resolved.js";

/** The size caps of an unattended fix (rule P14) for each cap the policy does not set, so the key never means "no cap". */
export const UNATTENDED_FIX_CAPS = { maxFiles: 25, maxChangedLines: 800 } as const;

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
  if (policy?.source !== "app" || policy.document?.agents?.unattended_fixes !== true) return false;
  return detection?.isAgentPr === true && fixes.length > 0;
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
