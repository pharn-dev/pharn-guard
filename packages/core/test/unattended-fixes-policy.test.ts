import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { parseConfig } from "../src/config.js";
import { applyPolicy } from "../src/policy/apply.js";
import { parsePolicyJson } from "../src/policy/parse.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import { validatePolicy } from "../src/policy/validate.js";
import { expectValidReport } from "./schema.js";

// CORE-1927: `agents.unattended_fixes` was a key of the hosted policy. It stays valid, so that a committed policy file
// which sets it still works, and it has no effect: it is named as not applied, as before.

const ON: PolicyDocument = { version: 1, agents: { unattended_fixes: true } };
const file = (document = ON): ResolvedPolicy => ({ source: "file", path: ".pharn/policy.json", document });
const layers = {
  resolved: { threshold: null, exclude: [], requireAgentSetup: false },
} as unknown as Parameters<typeof applyPolicy>[0];

/** check() on an agent's pull request that names an incident and brings no test and no task. */
function runFix(policy: ResolvedPolicy) {
  const application = applyPolicy(layers, policy);
  const report = check({
    version: "1.0.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: { text: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n" },
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    policy: application.policy,
    policyIgnored: application.ignored,
    fixes: ["INC-1"],
    agentPrFacts: { pr: { author: { login: "claude[bot]", type: "Bot" }, labels: [], commits: [] } },
  });
  expectValidReport(report);
  return report;
}

describe("agents.unattended_fixes", () => {
  it("is a boolean of the policy grammar", () => {
    expect(validatePolicy(ON).ok).toBe(true);
    for (const value of ["block", 1, null, {}]) {
      const result = validatePolicy({ version: 1, agents: { unattended_fixes: value } });
      expect(result.ok, String(value)).toBe(false);
      if (!result.ok) expect(result.errors[0]?.path).toBe("/agents/unattended_fixes");
    }
    expect(parsePolicyJson(JSON.stringify(ON)).ok).toBe(true);
  });

  it("in a policy file is not applied and is named, whatever it says", () => {
    for (const value of [true, false]) {
      const report = runFix(file({ version: 1, agents: { unattended_fixes: value } }));
      expect(report.messages.filter((m) => m.level === "error")).toEqual([]);
      expect(report.policy?.violations).toEqual([]);
      expect(report.spec).toBeUndefined();
      const ignored = report.messages.find((m) => m.code === "POLICY_OVERRIDE_IGNORED");
      expect(ignored?.level).toBe("warn");
      expect(ignored?.text).toContain("agents.unattended_fixes");
    }
  });

  it("in the merge-base copy of a policy file alone is neither applied nor named", () => {
    const base = { kind: "document", document: ON } as const;
    const united = applyPolicy(layers, file({ version: 1 }), base);
    expect(united.policy?.document?.agents?.unattended_fixes).toBeUndefined();
    expect(united.ignored).toEqual([]);
    const both = applyPolicy(layers, file(), base);
    expect(both.ignored).toEqual([{ setting: "agents.unattended_fixes", reason: "not-allowed" }]);
  });

  it("in .pharn/ci.yml is refused: the file has no such key", () => {
    expect(() => parseConfig("agents:\n  unattended_fixes: true\n")).toThrow(/unknown.*"agents"/);
  });
});
