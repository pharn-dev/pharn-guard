import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// E3 item 23 (policy settings), AC-14. check() is loaded inside the test body: the AC test is written before the build
// adds the settings rules, so nothing the build adds may run while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";
const REASON = "the checkout is not the pull request head";
const DIFF = [
  "diff --git a/.claude/settings.json b/.claude/settings.json",
  "index 1111111..2222222 100644",
  "--- a/.claude/settings.json",
  "+++ b/.claude/settings.json",
  "@@ -1,3 +1,3 @@",
  " {",
  '-  "theme": "light"',
  '+  "theme": "dark"',
  " }",
  "",
].join("\n");
const SETUP = { forbidden_permissions: ["Bash(curl:*)"], required_hooks: [{ event: "Stop" }] };
const FORBID_ONLY = { forbidden_permissions: ["Bash(curl:*)"] };

async function run(policy: ResolvedPolicy): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: DIFF },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts", ".claude/settings.json"],
    policy,
    policySettingsSources: { unavailable: REASON },
  });
  expectValidReport(report);
  return report;
}

const file = (document: PolicyDocument): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document,
});

describe("POLICY_SETTINGS_INVALID: the files were not read", { timeout: 60_000 }, () => {
  it("AC-14: unavailable sources give no P02–P06 violation, one message naming the reason (error for a rule P02–P06 whose list the policy sets), and P09 keeps item 22's warn", async () => {
    // R1.2 (CORE-37): a list that cannot be checked is a demand that is not met, so each is an error when the files were
    // not read; a policy file cannot turn the rule down. A policy with no list keeps the warn
    // (policy-settings-unavailable-lists.test.ts; it has no P09 row to give here).
    const cases: [label: string, policy: ResolvedPolicy][] = [
      ["forbidden_permissions", file({ version: 1, setup: FORBID_ONLY })],
      ["P02 at warn", file({ version: 1, setup: FORBID_ONLY, policy: { rules: { P02: "warn" } } })],
      [
        "policy.required, which a file may not set",
        file({ version: 1, setup: FORBID_ONLY, policy: { required: true } }),
      ],
      ["required_hooks", file({ version: 1, setup: SETUP })],
      ["required_permissions_deny", file({ version: 1, setup: { required_permissions_deny: ["Bash(rm:*)"] } })],
      ["P06 off", file({ version: 1, setup: SETUP, policy: { rules: { P02: "warn", P06: "off" } } })],
    ];
    for (const [label, policy] of cases) {
      const report = await run(policy);
      const violations = report.policy?.violations ?? [];
      expect(
        violations.filter((v) => /^P0[2-6]$/.test(v.id)),
        `${label}: no P02–P06 violation`,
      ).toEqual([]);
      // fix-hints (H6): every message now carries a `fix`; the pinned literal is unchanged, so it is read without it.
      const invalid = withoutFix(report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID"));
      expect(invalid, label).toEqual([
        {
          level: "error",
          code: "POLICY_SETTINGS_INVALID",
          // R1.2 (CORE-37): the message now says how to make the files readable.
          text: `The agent settings files were not read (${REASON}), so P02–P06 did not run. Run the check on a checkout of the pull request head with full history (\`actions/checkout\` with \`fetch-depth: 0\`) so they can be read.`,
        },
      ]);
      expect(report.verdict, `${label}: an error message fails the verdict`).toBe("fail");
      expect(
        withoutFix(violations.filter((v) => v.id === "P09")),
        `${label}: P09 class 4 keeps item 22's warn`,
      ).toEqual([
        {
          id: "P09",
          severity: "warn",
          path: ".claude/settings.json",
          line: null,
          detail: "this change edits a file the policy checks; its direction is not judged yet",
        },
      ]);
    }
  });
});
