import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { evaluatePolicyRules } from "../src/policy/rules/evaluate.js";
import { policyRuleMessages } from "../src/policy/rules/messages.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Message } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";
import { withoutFix } from "./without-fix.js";

// R1.2 (CORE-37): when the agent settings files cannot be read (no local diff, which a checkout without
// `fetch-depth: 0` gives), POLICY_SETTINGS_INVALID is an error exactly when a rule whose list the policy sets (P02 to
// P06) resolves to block: a demand that cannot be checked is not met. P02, P04 and P05 now fail closed as P03 and P06
// already did; a policy with none of the five lists keeps the warning.

const REASON = "the diff came from the GitHub compare API, so the checkout may not be the pull request head";
const TEXT = `The agent settings files were not read (${REASON}), so P02–P06 did not run. Run the check on a checkout of the pull request head with full history (\`actions/checkout\` with \`fetch-depth: 0\`) so they can be read.`;

const LISTS = {
  P02: { forbidden_permissions: ["Bash(curl:*)"] },
  P03: { required_permissions_deny: ["Bash(rm -rf:*)"] },
  P04: { allowed_mcp_servers: ["github"] },
  P05: { forbidden_mcp_servers: ["evil-server"] },
  P06: { required_hooks: [{ event: "Stop" }] },
} as const;
type Rule = keyof typeof LISTS;
type Severity = "block" | "warn" | "off";

// The documents are built by hand below, from readonly lists and computed rule keys; they are read as policy documents.
const file = (document: unknown): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document: document as PolicyDocument,
});

function settingsMessage(policy: ResolvedPolicy): Message[] {
  const evaluation = evaluatePolicyRules({
    policy,
    agentSetupFileCount: 1,
    agentTools: [],
    repoFiles: [".claude/settings.json"],
    diff: [],
    configPath: null,
    settingsSources: { unavailable: REASON },
  });
  return withoutFix(policyRuleMessages(evaluation).filter((m) => m.code === "POLICY_SETTINGS_INVALID")) as Message[];
}

describe("POLICY_SETTINGS_INVALID for unread settings: P02 to P06 fail closed at block", () => {
  // The five lists times severity. A policy file can only raise a rule's default (block), so its warn and off are not
  // applied (`lowered`) and the rule stays at block.
  const rows = (Object.keys(LISTS) as Rule[]).flatMap((rule) =>
    (["block", "warn", "off"] as const).map((severity): [Rule, Severity] => [rule, severity]),
  );
  it.each(rows)("%s at %s with its list is an error", (rule, severity) => {
    const document = { version: 1, setup: LISTS[rule], policy: { rules: { [rule]: severity } } };
    expect(settingsMessage(file(document))).toEqual([{ level: "error", code: "POLICY_SETTINGS_INVALID", text: TEXT }]);
  });

  it("each list at its default severity (block) gives an error, with no rules set", () => {
    for (const rule of Object.keys(LISTS) as Rule[]) {
      const document = { version: 1, setup: LISTS[rule] };
      expect(
        settingsMessage(file(document)).map((m) => m.level),
        rule,
      ).toEqual(["error"]);
    }
  });

  it("a policy with none of the five lists keeps the warning, even with every rule at block", () => {
    const rules = { P02: "block", P03: "block", P04: "block", P05: "block", P06: "block" };
    for (const document of [
      { version: 1 },
      { version: 1, setup: {} },
      { version: 1, setup: { forbidden_permissions: [], allowed_mcp_servers: [] } },
      { version: 1, policy: { rules } },
    ]) {
      expect(settingsMessage(file(document))).toEqual([{ level: "warn", code: "POLICY_SETTINGS_INVALID", text: TEXT }]);
    }
  });

  it("check(): a blocking forbidden_permissions list with unavailable settings fails the run and says how to fix it, naming no file content", () => {
    const report = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: fixture("golden/pr.diff") },
      repoRoot: "/home/runner/work/demo/demo",
      threshold: null,
      repoFiles: ["AGENTS.md", "src/a.ts", ".claude/settings.json"],
      policy: file(JSON.parse(fixture("policy-settings/p02/violates-forbidden-allow/policy.json"))),
      policySettingsSources: { unavailable: REASON },
    });
    expectValidReport(report);
    const invalid = withoutFix(report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID"));
    expect(invalid).toEqual([{ level: "error", code: "POLICY_SETTINGS_INVALID", text: TEXT }]);
    expect(report.verdict).toBe("fail");
    expect(TEXT).toContain("fetch-depth: 0");
    // No P02–P06 violation: nothing was read, so nothing is claimed about the files.
    expect((report.policy?.violations ?? []).filter((v) => /^P0[2-6]$/.test(v.id))).toEqual([]);
  });
});
