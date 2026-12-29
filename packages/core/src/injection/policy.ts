import type { PolicyFileBase } from "../policy/agents.js";
import type { IgnoredSetting, ResolvedPolicy } from "../policy/resolved.js";
import type { InjectionSignalId, PolicySeverity } from "../policy/types.js";
import { byCodeUnit } from "../text.js";
import { MAX_POLICY_PHRASES } from "./phrases.js";

/** The prompt-injection signal ids, in order. */
export const INJECTION_SIGNAL_IDS: readonly InjectionSignalId[] = ["PI01", "PI02", "PI03", "PI04", "PI05"];

/** A finding's severity: `block` fails the check. */
export type InjectionSeverity = "block" | "warn" | "info";

/** The default severity of each signal: PI01 (invisible Unicode) blocks, the others warn. */
export const DEFAULT_INJECTION_SEVERITIES: Readonly<Record<InjectionSignalId, InjectionSeverity>> = {
  PI01: "block",
  PI02: "warn",
  PI03: "warn",
  PI04: "warn",
  PI05: "warn",
};

const RANK: Readonly<Record<PolicySeverity, number>> = { off: 0, info: 1, warn: 2, block: 3 };

/** The prompt-injection settings in effect for one run. */
export interface InjectionSettings {
  /** Extra phrases: the policy's `injection.phrases` (a policy file's united with its list at the base commit). */
  phrases: string[];
  /**
   * A `file:` policy's phrases at the base commit, which the scan keeps first when `phrases` holds more than the scanner's
   * cap (`MAX_POLICY_PHRASES`), so the head copy cannot push them out. Set only then: with at most the cap every phrase
   * is scanned and the order does not matter.
   */
  basePhrases?: string[];
  /** The severity of each signal. */
  severities: Record<InjectionSignalId, InjectionSeverity>;
  /** The policy-file settings that were not applied: its exemptions (`not-allowed`) and lowered severities (`looser`). */
  ignored: IgnoredSetting[];
}

/** The strings of the lists, distinct and sorted by code unit. */
function tidy(...lists: (readonly unknown[] | undefined)[]): string[] {
  const out = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const value of list) if (typeof value === "string") out.add(value);
  }
  return [...out].sort(byCodeUnit);
}

/**
 * The prompt-injection settings of a run, from the org policy's `injection` key. Without a policy document the defaults
 * apply. A policy file is carried by the pull request, so it can only tighten: its phrases apply united with the
 * merge-base list when the caller read it, and its severities and the merge base's apply only above the default (a head
 * value below the default or the base's is recorded as `looser`); its exemptions are never applied (recorded as
 * `not-allowed`). The merge base's phrases and raised severities apply whether the head copy has an `injection` key or
 * not, so a pull request cannot drop them by deleting the key. No other layer (inputs, `.pharn/ci.yml`) sets anything
 * here. Pure.
 */
export function injectionSettingsOf(policy: ResolvedPolicy | undefined, base?: PolicyFileBase): InjectionSettings {
  const severities: Record<InjectionSignalId, InjectionSeverity> = { ...DEFAULT_INJECTION_SEVERITIES };
  const settings: InjectionSettings = { phrases: [], severities, ignored: [] };
  const document = policy?.document;
  if (policy === undefined || policy.source !== "file" || document === null || document === undefined) return settings;
  const injection = document.injection;
  // The head copy's `injection` key may be missing, while the merge base's still applies.
  const baseInjection = base?.kind === "document" ? base.document.injection : undefined;
  settings.phrases = tidy(injection?.phrases, baseInjection?.phrases);
  if (settings.phrases.length > MAX_POLICY_PHRASES) {
    const basePhrases = tidy(baseInjection?.phrases, policy.copies?.base.injection?.phrases);
    if (basePhrases.length > 0) settings.basePhrases = basePhrases;
  }
  if (injection?.exempt !== undefined && injection.exempt.length > 0) {
    settings.ignored.push({ setting: "injection.exempt", reason: "not-allowed" });
  }
  const wanted = injection?.signals ?? {};
  const baseWanted = baseInjection?.signals ?? {};
  // A policy united with its merge-base copy (`policy.copies`) holds the strictest of the two copies in `wanted` (and the
  // union of the phrases, which the base union above leaves as it is); then a record is made for the head copy's own
  // value below the default, and `uniteFilePolicy` names a head value below the base's.
  const headWanted = policy.copies === undefined ? wanted : (policy.copies.head.injection?.signals ?? {});
  for (const id of INJECTION_SIGNAL_IDS) {
    const fallback = DEFAULT_INJECTION_SEVERITIES[id];
    // The merge base's value only raises, like the head's; a lower one is not applied and not recorded again here.
    const baseValue = Object.hasOwn(baseWanted, id) ? baseWanted[id] : undefined;
    if (baseValue !== undefined && RANK[baseValue] > RANK[fallback]) severities[id] = baseValue as InjectionSeverity;
    const value = Object.hasOwn(wanted, id) ? wanted[id] : undefined;
    if (value === undefined) continue;
    // Below the default or below the merge base's raised value: not applied, recorded as `looser`.
    const current = severities[id];
    if (RANK[value] > RANK[current]) severities[id] = value as InjectionSeverity;
    const headValue = Object.hasOwn(headWanted, id) ? headWanted[id] : undefined;
    const below = policy.copies === undefined ? value : headValue;
    if (below !== undefined && RANK[below] < RANK[policy.copies === undefined ? current : fallback]) {
      settings.ignored.push({ setting: `injection.signals.${id}`, reason: "looser" });
    }
  }
  return settings;
}
