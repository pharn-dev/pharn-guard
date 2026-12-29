import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { ReportMeta, ReportPolicyViolation as Violation } from "../src/report.js";
import { byCodeUnit } from "../src/text.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// E3 item 22 (policy rules), AC-12. check(), evaluatePolicyRules() and the helpers they share are loaded inside the
// test body and fixtures/policy-rules/ is read there too: the AC test is written before the build adds the rules and
// the fixtures, so nothing the build adds may run while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";
const META: ReportMeta = {
  event: "pull_request",
  repository: "pharn-dev/pharn-guard",
  prNumber: 68,
  headSha: "b".repeat(40),
  baseSha: "a".repeat(40),
  scope: "ci/check",
  runId: 9,
  runAttempt: 1,
  upload: { status: "skipped" },
};

/** By id, then path (null first), then detail, in code-unit order. */
const order = (a: Violation, b: Violation) =>
  byCodeUnit(a.id, b.id) ||
  (a.path === b.path ? 0 : a.path === null ? -1 : b.path === null ? 1 : byCodeUnit(a.path, b.path)) ||
  byCodeUnit(a.detail, b.detail);

describe("the report's policy object", { timeout: 60_000 }, () => {
  it("AC-12: a policy file writes source, version and sorted violations right before meta, and evaluatePolicyRules returns the same violations", async () => {
    const core = {
      ...(await import("./text-coverage.js")),
      ...(await import("../src/diff/unified.js")),
      ...(await import("../src/policy/rules/evaluate.js")),
      ...(await import("../src/setup/scan.js")),
      ...(await import("../src/setup/summary.js")),
    };
    const repoFiles = fixture("policy-rules/p08-violates/files.txt").trim().split("\n");
    const diffText = fixture("policy-rules/p09-violates/pr.diff");
    const p08 = JSON.parse(fixture("policy-rules/p08-violates/policy.json"));
    const p09 = JSON.parse(fixture("policy-rules/p09-violates/policy.json"));
    const document: PolicyDocument = { version: 1, setup: { ...p08.setup, ...p09.setup } };

    const run = (policy: ResolvedPolicy) => {
      const report = core.check({
        version: "0.1.0",
        coverage: { text: fixture("golden/coverage.info"), format: "lcov" as const },
        diff: { text: diffText },
        repoRoot: REPO_ROOT,
        threshold: null,
        repoFiles,
        meta: META,
        policy,
      });
      expectValidReport(report);
      return report;
    };

    const POLICY: ResolvedPolicy = { source: "file", path: "policy/org.json", document };
    const file = run(POLICY);
    expect(Object.keys(file.policy ?? {})).toEqual(["source", "version", "violations"]);
    const violations = file.policy?.violations ?? [];
    expect(file.policy).toEqual({ source: "input", version: null, violations });
    expect(violations.map((v) => [v.id, v.path])).toEqual([
      ["P08", "CLAUDE.local.md"],
      ["P09", ".claude/settings.json"],
      ["P09", ".mcp.json"],
      ["P09", "packages/a/.claude/settings.local.json"],
    ]);
    expect([...violations].sort(order)).toEqual(violations);

    const keys = Object.keys(file);
    expect(keys).toContain("meta");
    expect(keys.indexOf("policy")).toBe(keys.indexOf("meta") - 1);
    expect(keys.indexOf("policy")).toBeGreaterThan(keys.indexOf("testIntegrity"));

    // The exported evaluator gives the report's violations for the same inputs.
    const inventory = core.scanAgentSetup(repoFiles);
    const evaluation = core.evaluatePolicyRules({
      policy: POLICY,
      agentSetupFileCount: inventory.files.length,
      agentTools: core.summarizeAgentSetup(inventory.files).tools,
      repoFiles,
      diff: core.parseUnifiedDiff(diffText),
      configPath: ".pharn/ci.yml",
    });
    // The evaluator gives violations with no `fix`; the report's carry one (fix-hints, H6), so they are read without it.
    expect(evaluation.violations).toEqual(withoutFix(violations));
    expect(evaluation.lowered).toEqual([]);
  });
});
