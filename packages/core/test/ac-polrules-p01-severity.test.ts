import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// E3 item 22 (policy rules), AC-4. check() is loaded inside the test body and fixtures/policy-rules/ is read there
// too: the AC test is written before the build adds the rules and the fixtures, so nothing the build adds may run
// while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";

async function run(policy: ResolvedPolicy | undefined): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: fixture("policy-rules/p01-violates/files.txt").trim().split("\n"),
    requireAgentSetup: true,
    ...(policy === undefined ? {} : { policy }),
  });
  expectValidReport(report);
  return report;
}

const withCode = (report: Report, code: string) => report.messages.filter((m) => m.code === code);
const p01 = (report: Report) => (report.policy?.violations ?? []).filter((v) => v.id === "P01");

describe("org policy rule P01: severity from policy.rules", { timeout: 60_000 }, () => {
  it("AC-4: a policy file's warn or off for P01 is not applied: the violation stays block and the setting is reported ignored", async () => {
    const document = JSON.parse(fixture("policy-rules/p01-violates/policy.json"));
    for (const value of ["warn", "off"]) {
      const file = await run({
        source: "file",
        path: "policy/org.json",
        document: { ...document, policy: { rules: { P01: value } } },
      });
      expect(p01(file).map((v) => v.detail)).toContain("no agent setup files found");
      expect(new Set(p01(file).map((v) => v.severity))).toEqual(new Set(["block"]));
      expect(withCode(file, "NO_AGENT_SETUP_FILES").map((m) => m.level)).toEqual(["error"]);
      const ignored = withCode(file, "POLICY_OVERRIDE_IGNORED");
      expect(ignored).toHaveLength(1);
      // CORE-123: the setting and no layer (it was "policy.rules.P01 (policy-file)").
      expect(ignored[0]?.text).toContain("applies: policy.rules.P01.");
    }
  });
});
