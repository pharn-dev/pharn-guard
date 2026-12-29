import { describe, expect, it } from "vitest";
import type { PolicySettingsDrop } from "../src/policy/settings/types.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// policy-codex-mcp (N6.5, CORE-585), AC-11. A `.codex/config.toml` the read step dropped is handled as a dropped MCP
// file: an error under a policy that lists MCP servers, nothing under one that does not. check() is loaded inside the
// test body: the AC test is written before the build reads the Codex file, the test-first convention.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const REASONS: PolicySettingsDrop["reason"][] = ["binary", "too-large", "over-file-cap", "symlink"];

async function run(document: PolicyDocument, reason: PolicySettingsDrop["reason"]): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
    policy: { source: "file", path: "policy/org.json", document },
    policySettingsSources: { files: [], dropped: [{ path: CODEX, reason }] },
  });
  expectValidReport(report);
  return report;
}

/** The POLICY_SETTINGS_INVALID messages that name `.codex/config.toml`. */
const naming = (report: Report) =>
  report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID" && m.text.includes(`\`${CODEX}\``));
/** The file (with or without a line) followed by the reason in a code span. */
const withReason = (reason: string) => new RegExp(`\`\\.codex/config\\.toml\`( line \\d+)? \\(\`${reason}\`\\)`);

describe("a dropped .codex/config.toml is handled as a dropped MCP file", { timeout: 60_000 }, () => {
  it("AC-11: dropped as binary, too-large, over-file-cap or symlink it is an error naming its reason under an MCP list, and nothing names it under a policy without one", async () => {
    const mcp: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: ["ok"] } };
    const permissionsOnly: PolicyDocument = { version: 1, setup: { forbidden_permissions: ["Bash(*)"] } };
    for (const reason of REASONS) {
      const report = await run(mcp, reason);
      const messages = naming(report);
      expect(messages, `${reason}: one POLICY_SETTINGS_INVALID message names the file`).toHaveLength(1);
      expect(messages[0]?.level, reason).toBe("error");
      expect(messages[0]?.text, reason).toMatch(withReason(reason));

      const quiet = await run(permissionsOnly, reason);
      expect(naming(quiet), `${reason}: no message names the file without an MCP list`).toEqual([]);
    }
  });
});
