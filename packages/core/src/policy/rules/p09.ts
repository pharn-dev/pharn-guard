import { byCodeUnit } from "../../text.js";
import { isPolicyCodexMcpPath, isPolicyMcpPath, isPolicySettingsPath } from "../settings/paths.js";
import type { PolicyRuleId, PolicySetup } from "../types.js";
import type { PolicyRuleInput, PolicyViolationSeverity, RuleFinding } from "./types.js";

/** The `setup` lists the agent-settings rules read: a non-empty one makes an edit of those files worth a warning. */
const SETTINGS_LISTS = [
  "forbidden_permissions",
  "required_permissions_deny",
  "allowed_mcp_servers",
  "forbidden_mcp_servers",
  "required_hooks",
] as const satisfies readonly (keyof PolicySetup)[];

/**
 * What P02 to P06 and the settings reader found, as P09 reads it: the paths that fail a rule (with the
 * strongest severity and the rule ids) and the paths a reported error-level problem sits on.
 */
export interface SettingsView {
  failing: Map<string, { ids: PolicyRuleId[]; severity: PolicyViolationSeverity }>;
  uncheckable: Set<string>;
}

/**
 * P09, the pull request edits the policy it is graded by. Two classes of edit in the diff: the policy file itself, and
 * a settings or MCP file the agent-settings rules read. The second is a violation only when P02 to P06 found the file
 * failing a rule at HEAD (that rule's severity) or could not check it (a block); an edited file that complies gives
 * nothing (CORE-123). When the files were not read (`view` null) it is item 22's warn (its direction is not judged). A
 * diff that is unavailable gives nothing.
 */
export function detectP09(input: PolicyRuleInput, view: SettingsView | null): RuleFinding[] {
  const { policy, diff } = input;
  if (policy.source !== "file" || policy.document === null || diff === null) return [];
  const touched = new Set<string>();
  for (const file of diff) {
    touched.add(file.path);
    touched.add(file.oldPath);
  }
  const findings: RuleFinding[] = [];

  // 1. The policy file this change is checked against.
  if (typeof policy.path === "string" && touched.has(policy.path)) {
    findings.push({
      id: "P09",
      fallback: "block",
      path: policy.path,
      line: null,
      detail: "this change edits the policy file it is checked against",
    });
  }

  // 2. A settings or MCP file the agent-settings rules will read (`.codex/config.toml` included).
  const setup = policy.document.setup;
  const guarded = setup !== undefined && SETTINGS_LISTS.some((key) => (setup[key]?.length ?? 0) > 0);
  for (const path of [...touched].sort(byCodeUnit)) {
    if (!isPolicySettingsPath(path) && !isPolicyMcpPath(path) && !isPolicyCodexMcpPath(path)) continue;
    if (view === null) {
      if (!guarded) continue;
      findings.push({
        id: "P09",
        fallback: "warn",
        path,
        line: null,
        detail: "this change edits a file the policy checks; its direction is not judged yet",
      });
      continue;
    }
    const failing = view.failing.get(path);
    if (failing !== undefined) {
      const ids = [...new Set(failing.ids)].sort(byCodeUnit);
      findings.push({
        id: "P09",
        fallback: view.uncheckable.has(path) ? "block" : failing.severity,
        path,
        line: null,
        detail: `this change edits a file that fails ${ids.join(", ")}`,
      });
    } else if (view.uncheckable.has(path)) {
      findings.push({
        id: "P09",
        fallback: "block",
        path,
        line: null,
        detail: "this change edits a file the policy could not check",
      });
    }
  }
  return findings;
}
