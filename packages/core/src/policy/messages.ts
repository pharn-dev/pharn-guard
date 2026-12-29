import type { AgentPrIncomplete } from "../agents.js";
import { formatNumber, type Message } from "../report.js";
import { byCodeUnit } from "../text.js";
import type { IgnoredSetting } from "./resolved.js";

/** The most settings POLICY_OVERRIDE_IGNORED names; the rest are counted. */
const MAX_NAMED_SETTINGS = 20;

/**
 * The AGENT_PR_DETECTION_INCOMPLETE message: the pull request counts as an agent PR because the detection could not
 * read all of its evidence, so the org policy's protected paths apply to it. A warning that names the reason as one
 * fixed word and nothing else.
 */
export function agentPrIncompleteMessage(reason: AgentPrIncomplete): Message {
  return {
    level: "warn",
    code: "AGENT_PR_DETECTION_INCOMPLETE",
    text: `This pull request counts as an agent PR because Pharn Guard could not read all of its evidence (\`${reason}\`), so the org policy's protected paths apply to it.`,
  };
}

/**
 * The POLICY_OVERRIDE_IGNORED message: the policy-file settings that were not applied. One warning for the whole list,
 * sorted by setting in code-unit order, each setting once, at most 20 named and the rest counted. A threshold names both
 * numbers, the policy file's and the one that applies; no pattern, root or label is ever named.
 */
export function policyOverrideIgnoredMessage(ignored: readonly IgnoredSetting[]): Message {
  const seen = new Set<string>();
  const unique = ignored.filter((record) => {
    if (seen.has(record.setting)) return false;
    seen.add(record.setting);
    return true;
  });
  unique.sort((a, b) => byCodeUnit(a.setting, b.setting));
  const named = unique.slice(0, MAX_NAMED_SETTINGS).map((record) => {
    const numbers =
      record.given !== undefined && record.applied !== undefined
        ? ` ${formatNumber(record.given)} → ${formatNumber(record.applied)}`
        : "";
    return `${record.setting}${numbers}`;
  });
  const more = unique.length - MAX_NAMED_SETTINGS;
  const list = more > 0 ? `${named.join(", ")}, and ${String(more)} more` : named.join(", ");
  return {
    level: "warn",
    code: "POLICY_OVERRIDE_IGNORED",
    text: `Some settings of the policy file were not applied, because a policy file may not set them or they are looser than what already applies: ${list}.`,
  };
}
