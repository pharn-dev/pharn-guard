import type { PolicyFileBase } from "../policy/agents.js";
import { POLICY_SPEC_SIGNAL_IDS } from "../policy/limits.js";
import type { IgnoredSetting, ResolvedPolicy } from "../policy/resolved.js";
import { p16Settings } from "../policy/rules/p16.js";
import type { PolicySeverity, SpecSignalId } from "../policy/types.js";

/** Each task contract signal warns unless an org policy says otherwise. */
export const DEFAULT_SPEC_SEVERITIES = {
  SC02: "warn",
  SC03: "warn",
} as const satisfies Readonly<Record<SpecSignalId, PolicySeverity>>;

const RANK: Readonly<Record<PolicySeverity, number>> = { off: 0, info: 1, warn: 2, block: 3 };

type EffectiveSeverity = Exclude<PolicySeverity, "off"> | null;

/** The task contract settings in effect for one run. */
export interface SpecSettings {
  /** Each signal's severity as the policy sets it, or null when an app policy switched it off. `block` needs a contract that binds. */
  severity: Readonly<Record<SpecSignalId, EffectiveSeverity>>;
  /**
   * The signals the policy sets to `block`, whatever kind of policy it is: a run that cannot tell then fails instead of
   * passing in silence. Under a `file:` policy too, since a reviewer's approval can bind a contract there.
   */
  failsClosed: readonly SpecSignalId[];
  /** The `spec.signals` keys a policy file set lower than the default (`looser`); not applied. */
  ignored: IgnoredSetting[];
}

/**
 * The settings from the org policy's `spec` key. An app policy replaces a default severity (`off` switches the signal
 * off). A `file:` policy is carried by the pull request, so it and its merge-base copy can only raise one; a head value
 * below the default is recorded as `looser` (`uniteFilePolicy` records one below the base's). No workflow input and no
 * `.pharn/ci.yml` key sets anything here. Pure.
 */
export function specSettingsOf(policy: ResolvedPolicy | undefined, base?: PolicyFileBase): SpecSettings {
  const severity: Record<SpecSignalId, EffectiveSeverity> = { ...DEFAULT_SPEC_SEVERITIES };
  const ignored: IgnoredSetting[] = [];
  const document = policy?.document;
  if (policy !== undefined && policy.source !== "none" && document !== null && document !== undefined) {
    for (const id of POLICY_SPEC_SIGNAL_IDS) {
      const value = document.spec?.signals?.[id];
      if (policy.source === "app") {
        if (value !== undefined) severity[id] = value === "off" ? null : value;
        continue;
      }
      const floor = RANK[DEFAULT_SPEC_SEVERITIES[id]];
      const baseValue = base?.kind === "document" ? base.document.spec?.signals?.[id] : undefined;
      if ([value, baseValue].some((given) => given !== undefined && RANK[given] > floor)) severity[id] = "block";
      // The head copy's own value: `document` may hold the merge base's.
      const own = policy.copies === undefined ? value : policy.copies.head.spec?.signals?.[id];
      if (own !== undefined && RANK[own] < floor) ignored.push({ setting: `spec.signals.${id}`, reason: "looser" });
    }
  }
  return { severity, failsClosed: POLICY_SPEC_SIGNAL_IDS.filter((id) => severity[id] === "block"), ignored };
}

/** The task contract signals the org policy asks for: set to any value but `off`. */
export function policyAsksFor(policy: ResolvedPolicy | undefined): SpecSignalId[] {
  const signals = policy === undefined || policy.source === "none" ? undefined : policy.document?.spec?.signals;
  return POLICY_SPEC_SIGNAL_IDS.filter((id) => signals?.[id] !== undefined && signals[id] !== "off");
}

/**
 * True when the org policy asks for a task contract signal (SC02, SC03) or sets rule P16, so the Action reads the contract
 * whatever the workflow's `spec` input says: a pull request can edit the workflow. `off` asks for nothing.
 */
export function policyReadsContract(policy: ResolvedPolicy | undefined): boolean {
  return policyAsksFor(policy).length > 0 || p16Settings(policy).severity !== null;
}
