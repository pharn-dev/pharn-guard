import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// E3 item 22 (policy rules), AC-15. check() and renderMarkdown() are loaded inside the test body and
// fixtures/policy-rules/ is read there too: the AC test is written before the build adds the Policy section and the
// fixtures, so nothing the build adds may run while this file loads. The reports use the golden inputs, so the
// comment has a Test integrity section and a Messages section around the Policy section.

const REPO_ROOT = "/home/runner/work/demo/demo";
const HEADING = "### 📜 Policy";

/** The lines of the Policy section, from its heading to the next `### ` heading (exclusive). */
function policySection(md: string): string[] {
  const lines = md.split("\n");
  const at = lines.indexOf(HEADING);
  expect(at, "the Policy heading").toBeGreaterThanOrEqual(0);
  expect(lines.indexOf(HEADING, at + 1), "one Policy heading").toBe(-1);
  const next = lines.findIndex((l, i) => i > at && l.startsWith("### "));
  return lines.slice(at, next === -1 ? undefined : next);
}

/** The Policy section sits after Test integrity and before Messages. */
function expectPlacement(md: string): void {
  const lines = md.split("\n");
  const integrity = lines.indexOf("### 🔍 Test integrity");
  const policy = lines.indexOf(HEADING);
  const messages = lines.findIndex((l) => l.startsWith("### 💬 Messages"));
  expect(integrity).toBeGreaterThanOrEqual(0);
  expect(policy).toBeGreaterThan(integrity);
  expect(messages).toBeGreaterThan(policy);
}

describe("the Policy section header", { timeout: 60_000 }, () => {
  it("AC-15: a policy file renders its header line, between Test integrity and Messages, and never its path", async () => {
    const core = {
      ...(await import("@pharn-guard/core")),
      check: (await import("./text-coverage.js")).check,
    };
    const run = (policy?: ResolvedPolicy) => {
      const report = core.check({
        version: "0.1.0",
        coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
        diff: { text: fixture("golden/pr.diff") },
        repoRoot: REPO_ROOT,
        threshold: 80,
        repoFiles: fixture("golden/files.txt").trim().split("\n"),
        ...(policy === undefined ? {} : { policy }),
      });
      expectValidReport(report);
      return report;
    };

    const file = core.renderMarkdown(run({ source: "file", path: "policy/org.json", document: { version: 1 } }));
    expect(policySection(file).slice(0, 3)).toEqual([
      HEADING,
      "",
      "Policy file — the pull request can edit this file, so it can only tighten the check",
    ]);
    expect(policySection(file).join("\n")).not.toContain("policy/org.json");
    expectPlacement(file);
  });
});
