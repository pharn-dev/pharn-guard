import type { PolicyFileBase } from "../policy/agents.js";
import type { IgnoredSetting, ResolvedPolicy } from "../policy/resolved.js";
import type { PolicySeverity } from "../policy/types.js";

/** SC02 (a criterion's test did not run or did not pass) warns unless an org policy says otherwise. */
export const DEFAULT_SC02_SEVERITY = "warn";

const RANK: Readonly<Record<PolicySeverity, number>> = { off: 0, info: 1, warn: 2, block: 3 };

/** The task contract settings in effect for one run. */
export interface SpecSettings {
  /** SC02's severity as the policy sets it, or null when an app policy switched it off. `block` binds an app contract only. */
  severity: Exclude<PolicySeverity, "off"> | null;
  /**
   * True when an app policy sets SC02 to `block`: a run that cannot tell then fails instead of passing in silence. Never
   * for a `file:` policy, under which pharn.dev is not asked, so no contract can come from it.
   */
  failsClosed: boolean;
  /** `spec.signals.SC02` when a policy file set it lower than the default (`looser`); not applied. */
  ignored: IgnoredSetting[];
}

/**
 * SC02's settings from the org policy's `spec` key. An app policy replaces the default severity (`off` switches SC02
 * off). A `file:` policy is carried by the pull request, so it and its merge-base copy can only raise it; a head value
 * below the default is recorded as `looser` (`uniteFilePolicy` records one below the base's). No workflow input and no
 * `.pharn/ci.yml` key sets anything here. Pure.
 */
export function specSettingsOf(policy: ResolvedPolicy | undefined, base?: PolicyFileBase): SpecSettings {
  const none: SpecSettings = { severity: DEFAULT_SC02_SEVERITY, failsClosed: false, ignored: [] };
  const document = policy?.document;
  if (policy === undefined || policy.source === "none" || document === null || document === undefined) return none;
  const value = document.spec?.signals?.SC02;
  if (policy.source === "app") {
    if (value === undefined) return none;
    return { severity: value === "off" ? null : value, failsClosed: value === "block", ignored: [] };
  }
  const baseValue = base?.kind === "document" ? base.document.spec?.signals?.SC02 : undefined;
  const raised = [value, baseValue].some((given) => given !== undefined && RANK[given] > RANK[DEFAULT_SC02_SEVERITY]);
  // The head copy's own value: `document` may hold the merge base's.
  const own = policy.copies === undefined ? value : policy.copies.head.spec?.signals?.SC02;
  return {
    severity: raised ? "block" : DEFAULT_SC02_SEVERITY,
    failsClosed: false,
    ignored:
      own !== undefined && RANK[own] < RANK[DEFAULT_SC02_SEVERITY]
        ? [{ setting: "spec.signals.SC02", reason: "looser" }]
        : [],
  };
}

/**
 * True when the org policy asks for SC02, so the Action reads the task contract whatever the workflow's `spec` input
 * says: a pull request can edit the workflow. `off` asks for nothing.
 */
export function policyReadsContract(policy: ResolvedPolicy | undefined): boolean {
  const value = policy?.source === "none" ? undefined : policy?.document?.spec?.signals?.SC02;
  return value !== undefined && value !== "off";
}
