import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";
import { withoutFix } from "./without-fix.js";

// E3 item 23 (policy settings), AC-21. check() is loaded inside the test body, and item 22's fixtures/policy-rules/
// are read there too: the AC test is written before the build adds policySettingsSources, so nothing the build adds
// may run while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";
const NEW_CODES = ["POLICY_P02", "POLICY_P03", "POLICY_P04", "POLICY_P05", "POLICY_P06", "POLICY_SETTINGS_INVALID"];
const ITEM_22_DETAIL = "this change edits a file the policy checks; its direction is not judged yet";

async function run(input: {
  policy?: ResolvedPolicy;
  repoFiles: string[];
  diff: string;
  sources?: TextCheckInput["policySettingsSources"];
}): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: input.diff },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: input.repoFiles,
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    ...(input.sources === undefined ? {} : { policySettingsSources: input.sources }),
  });
  expectValidReport(report);
  return report;
}

const file = (document: PolicyDocument): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document,
});
const settingsIds = (report: Report) =>
  (report.policy?.violations ?? []).filter((v) => /^P0[2-6]$/.test(v.id)).map((v) => v.id);
// fix-hints (H6): every message and finding now carries a `fix`; the pinned literals are unchanged, so these read without it.
const newCodes = (report: Report) => withoutFix(report.messages.filter((m) => NEW_CODES.includes(m.code)));

describe("policySettingsSources absent: item 22's reports", { timeout: 60_000 }, () => {
  it("AC-21: without sources item 22's fixtures give no P02–P06 violation and no new message, P09 class 4 keeps its warn, no policy gives no policy object, and the same policy with sources does run P02", async () => {
    const p09Diff = fixture("policy-rules/p09-violates/pr.diff");
    const emptyDiff = fixture("diff/empty.diff");
    const cases = [
      {
        label: "p01",
        policy: file(JSON.parse(fixture("policy-rules/p01-violates/policy.json"))),
        repoFiles: fixture("policy-rules/p01-violates/files.txt").trim().split("\n"),
        diff: emptyDiff,
      },
      {
        label: "p08",
        policy: file(JSON.parse(fixture("policy-rules/p08-violates/policy.json"))),
        repoFiles: fixture("policy-rules/p08-violates/files.txt").trim().split("\n"),
        diff: emptyDiff,
      },
      {
        label: "p09",
        policy: file(JSON.parse(fixture("policy-rules/p09-violates/policy.json"))),
        repoFiles: ["AGENTS.md", "src/a.ts"],
        diff: p09Diff,
      },
    ];
    for (const c of cases) {
      const report = await run(c);
      expect(report.policy, `${c.label}: a policy object`).toBeDefined();
      expect(settingsIds(report), `${c.label}: no P02–P06 violation`).toEqual([]);
      expect(newCodes(report), `${c.label}: no new message`).toEqual([]);
    }

    const p09 = await run(cases[2] as (typeof cases)[number]);
    expect(withoutFix((p09.policy?.violations ?? []).filter((v) => v.id === "P09"))).toEqual(
      [".claude/settings.json", ".mcp.json", "packages/a/.claude/settings.local.json"].map((path) => ({
        id: "P09",
        severity: "warn",
        path,
        line: null,
        detail: ITEM_22_DETAIL,
      })),
    );

    const none = await run({ repoFiles: ["AGENTS.md", "src/a.ts"], diff: p09Diff });
    expect("policy" in none, "no policy: no policy object").toBe(false);
    expect(newCodes(none)).toEqual([]);

    // Control: the same p09 policy with sources present runs P02 (its fixed defaultMode check needs no list).
    const control = await run({
      ...(cases[2] as (typeof cases)[number]),
      sources: {
        files: [{ path: ".claude/settings.json", text: '{ "permissions": { "defaultMode": "bypassPermissions" } }\n' }],
        dropped: [],
      },
    });
    expect(settingsIds(control), "control: sources present give a P02 violation").toContain("P02");
    expect(newCodes(control).map((m) => m.code)).toContain("POLICY_P02");
  });
});
