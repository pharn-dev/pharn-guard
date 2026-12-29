import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// E3 item 22 (policy rules), AC-2. check() is loaded inside the test body: the AC test is written before the build
// adds the rules, so nothing the build adds may run while this file loads. expectAgentSetup carries the policy's
// setup.expect, as the adapters pass it after applyPolicy.

const REPO_ROOT = "/home/runner/work/demo/demo";
const DOCUMENT: PolicyDocument = { version: 1, setup: { expect: ["cursor"] } };

async function run(repoFiles: string[]): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles,
    expectAgentSetup: ["cursor"],
    policy: { source: "file", path: "policy/org.json", document: DOCUMENT },
  });
  expectValidReport(report);
  return report;
}

describe("org policy rule P01: setup.expect", { timeout: 60_000 }, () => {
  it("AC-2: an org policy expecting cursor with only CLAUDE.md tracked gives a P01 block violation and AGENT_SETUP_EXPECTED_MISSING at error; a cursor rules file gives none", async () => {
    const report = await run(["CLAUDE.md"]);
    // fix-hints (H6): every finding now carries a `fix`; the pinned literal is unchanged, so it is read without it.
    expect(withoutFix(report.policy?.violations.filter((v) => v.id === "P01"))).toEqual([
      { id: "P01", severity: "block", path: null, line: null, detail: "no setup file for cursor" },
    ]);
    const missing = report.messages.filter((m) => m.code === "AGENT_SETUP_EXPECTED_MISSING");
    expect(missing).toHaveLength(1);
    expect(missing[0]?.level).toBe("error");
    expect(report.verdict).toBe("fail");

    const complies = await run(["CLAUDE.md", ".cursor/rules/x.mdc"]);
    expect(complies.policy).toBeDefined();
    expect(complies.policy?.violations.filter((v) => v.id === "P01")).toEqual([]);
    expect(complies.messages.filter((m) => m.code === "AGENT_SETUP_EXPECTED_MISSING")).toEqual([]);
  });
});
