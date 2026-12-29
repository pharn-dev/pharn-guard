import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// E3 item 22 (policy rules), AC-5. check() is loaded inside the test body and fixtures/policy-rules/ is read there
// too: the AC test is written before the build adds the rules and the fixtures, so nothing the build adds may run
// while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";

async function run(filesFixture: string): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: fixture(filesFixture).trim().split("\n"),
    policy: {
      source: "file",
      path: "policy/org.json",
      document: JSON.parse(fixture("policy-rules/p08-violates/policy.json")),
    },
  });
  expectValidReport(report);
  return report;
}

describe("org policy rule P08: forbidden file tracked", { timeout: 60_000 }, () => {
  it("AC-5: a tracked CLAUDE.local.md matching setup.forbidden_files gives a P08 block violation, a POLICY_P08 error naming it and a failing verdict; untracked gives none", async () => {
    const report = await run("policy-rules/p08-violates/files.txt");
    // fix-hints (H6): every finding now carries a `fix`; the pinned literal is unchanged, so it is read without it.
    expect(withoutFix(report.policy?.violations.filter((v) => v.id === "P08"))).toEqual([
      {
        id: "P08",
        severity: "block",
        path: "CLAUDE.local.md",
        line: null,
        detail: "tracked file matches forbidden pattern CLAUDE.local.md",
      },
    ]);
    const messages = report.messages.filter((m) => m.code === "POLICY_P08");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.level).toBe("error");
    expect(messages[0]?.text).toContain(
      "This repository tracks 1 file that matches a forbidden file pattern of the org policy: ",
    );
    expect(messages[0]?.text).toContain("CLAUDE.local.md");
    expect(report.verdict).toBe("fail");

    const complies = await run("policy-rules/p08-complies/files.txt");
    expect(complies.policy).toBeDefined();
    expect(complies.policy?.violations.filter((v) => v.id === "P08")).toEqual([]);
    expect(complies.messages.filter((m) => m.code === "POLICY_P08")).toEqual([]);
  });
});
