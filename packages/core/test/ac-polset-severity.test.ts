import { describe, expect, it } from "vitest";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument, PolicySeverity } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// E3 item 23 (policy settings), AC-18. check() and evaluatePolicyRules() are loaded inside the test body: the AC test
// is written before the build adds the settings rules, so nothing the build adds may run while this file loads.

const REPO_ROOT = "/home/runner/work/demo/demo";
const LINES = [
  "{",
  '  "permissions": {',
  '    "allow": [',
  '      "Bash(curl:*)",',
  '      "Bash(a:*b)"',
  "    ],",
  '    "defaultMode": "bypassPermissions",',
  '    "additionalDirectories": ["../shared"]',
  "  }",
  "}",
];
const at = (needle: string) => LINES.findIndex((l) => l.includes(needle)) + 1;
const SOURCES = { files: [{ path: ".claude/settings.json", text: `${LINES.join("\n")}\n` }], dropped: [] };
const documentWith = (P02: PolicySeverity): PolicyDocument => ({
  version: 1,
  setup: { forbidden_permissions: ["Bash(curl:*)"] },
  policy: { rules: { P02 } },
});
const file = (P02: PolicySeverity): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document: documentWith(P02),
});

async function run(policy: ResolvedPolicy): Promise<Report> {
  const core = {
    ...(await import("@pharn-guard/core")),
    check: (await import("./text-coverage.js")).check,
  };
  const report = core.check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts", ".claude/settings.json"],
    policy,
    policySettingsSources: SOURCES,
  });
  expectValidReport(report);
  return report;
}

const p02 = (report: Report) =>
  (report.policy?.violations ?? []).filter((v) => v.id === "P02").map((v) => [v.line, v.severity]);
const withCode = (report: Report, code: string) => report.messages.filter((m) => m.code === code);

describe("org policy rule P02: severity from policy.rules", { timeout: 60_000 }, () => {
  it("AC-18: P02 at block raises additionalDirectories, and warn or off leaves the defaults and is reported lowered", async () => {
    const curl = at('"Bash(curl:*)"');
    const mode = at("bypassPermissions");
    const dirs = at("additionalDirectories");

    const raised = await run(file("block"));
    expect(p02(raised)).toEqual([
      [curl, "block"],
      [mode, "block"],
      [dirs, "block"],
    ]);

    const fileWarn = await run(file("warn"));
    expect(p02(await run(file("off"))), "off is no lower than warn").toEqual(p02(fileWarn));
    expect(withCode(fileWarn, "POLICY_SETTINGS_INVALID").map((m) => m.level)).toEqual(["warn"]);
    expect(p02(fileWarn), "a file can only raise: the defaults stay").toEqual([
      [curl, "block"],
      [mode, "block"],
      [dirs, "warn"],
    ]);
    const ignored = withCode(fileWarn, "POLICY_OVERRIDE_IGNORED");
    expect(ignored).toHaveLength(1);
    // CORE-123: the setting and no layer (it was "policy.rules.P02 (policy-file)").
    expect(ignored[0]?.text).toContain("applies: policy.rules.P02.");

    const core = await import("../src/policy/rules/evaluate.js");
    const evaluation = core.evaluatePolicyRules({
      policy: file("warn"),
      agentSetupFileCount: 1,
      agentTools: [],
      repoFiles: ["AGENTS.md", ".claude/settings.json"],
      diff: [],
      configPath: null,
      settingsSources: SOURCES,
    });
    expect(evaluation.lowered).toContain("P02");
  });
});
