import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// E3 item 22 (policy rules), AC-10. check() is loaded inside the test body and fixtures/policy-rules/ is read there
// too: the AC test is written before the build adds the rules and the fixtures, so nothing the build adds may run
// while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";
const DETAIL = "this change edits a file the policy checks; its direction is not judged yet";
const PATHS = [".claude/settings.json", ".mcp.json", "packages/a/.claude/settings.local.json"];

async function run(policy: ResolvedPolicy): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("policy-rules/p09-violates/pr.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    policy,
  });
  expectValidReport(report);
  return report;
}

const file = (document: PolicyDocument): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document,
});
// fix-hints (H6): every message and finding now carries a `fix`; the pinned literals are unchanged, so these read without it.
const p09 = (report: Report) => withoutFix((report.policy?.violations ?? []).filter((v) => v.id === "P09"));
const p09Messages = (report: Report) => withoutFix(report.messages.filter((m) => m.code === "POLICY_P09"));

describe("org policy rule P09: a file the policy will read", { timeout: 60_000 }, () => {
  it("AC-10: editing three agent-settings files under a policy with an agent-settings list gives three P09 warn violations and a POLICY_P09 warning; empty lists and no lists give none; P09 at block raises them and P09 at off lowers nothing", async () => {
    const violates = JSON.parse(fixture("policy-rules/p09-violates/policy.json"));
    const complies = JSON.parse(fixture("policy-rules/p09-complies/policy.json"));

    const warned = await run(file(violates));
    expect(p09(warned)).toEqual(
      PATHS.map((path) => ({ id: "P09", severity: "warn", path, line: null, detail: DETAIL })),
    );
    const messages = p09Messages(warned);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.level).toBe("warn");
    expect(messages[0]?.text).toContain("This change edits 3 files that the org policy guards: ");
    for (const path of PATHS) expect(messages[0]?.text).toContain(path);

    for (const document of [complies, { version: 1 }]) {
      const none = await run(file(document));
      expect(none.policy).toBeDefined();
      expect(p09(none)).toEqual([]);
      expect(p09Messages(none)).toEqual([]);
    }

    const raised = await run(file({ ...violates, policy: { rules: { P09: "block" } } }));
    expect(p09(raised)).toEqual(
      PATHS.map((path) => ({ id: "P09", severity: "block", path, line: null, detail: DETAIL })),
    );
    expect(p09Messages(raised).map((m) => m.level)).toEqual(["error"]);

    const off = await run(file({ ...violates, policy: { rules: { P09: "off" } } }));
    expect(p09(off)).toEqual(p09(warned));
  });
});
