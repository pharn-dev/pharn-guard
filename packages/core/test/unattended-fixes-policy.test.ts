import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { applyPolicy } from "../src/policy/apply.js";
import { parsePolicyJson } from "../src/policy/parse.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { validatePolicy } from "../src/policy/validate.js";
import { document, errors, runFix } from "./unattended-run.js";

// CORE-481: only an app policy turns `agents.unattended_fixes` on. The pull request carries a policy file and
// `.pharn/ci.yml`, so neither can.

const file = (policy = document()): ResolvedPolicy => ({
  source: "file",
  version: null,
  path: ".pharn/policy.json",
  document: policy,
});
const ignoredText = (report: ReturnType<typeof runFix>) =>
  report.messages.find((m) => m.code === "POLICY_OVERRIDE_IGNORED");

describe("agents.unattended_fixes", () => {
  it("is a boolean of the policy grammar", () => {
    expect(validatePolicy(document()).ok).toBe(true);
    for (const value of ["block", 1, null, {}]) {
      const result = validatePolicy({ version: 1, agents: { unattended_fixes: value } });
      expect(result.ok, String(value)).toBe(false);
      if (!result.ok) expect(result.errors[0]?.path).toBe("/agents/unattended_fixes");
    }
    expect(parsePolicyJson(JSON.stringify(document())).ok).toBe(true);
  });

  it("in a file: policy is not applied and is named, whatever it says", () => {
    for (const value of [true, false]) {
      const policy = file({ version: 1, agents: { unattended_fixes: value } });
      const report = runFix("no-test", { policy });
      expect(errors(report)).toEqual([]);
      expect(report.policy?.violations.filter((v) => v.id !== "P09")).toEqual([]);
      expect(report.spec).toBeUndefined();
      expect(ignoredText(report)?.level).toBe("warn");
      expect(ignoredText(report)?.text).toContain("agents.unattended_fixes");
    }
  });

  it("in the merge-base copy of a file: policy alone is neither applied nor named", () => {
    const layers = {
      config: {},
      raw: {},
      resolved: { threshold: null, exclude: [], requireAgentSetup: false },
    } as unknown as Parameters<typeof applyPolicy>[0];
    const base = { kind: "document", document: document() } as const;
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
