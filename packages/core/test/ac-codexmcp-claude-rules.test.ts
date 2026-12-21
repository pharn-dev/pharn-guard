import { describe, expect, it } from "vitest";
import type { AgentPrFacts } from "../src/agents.js";
import type { TestSources } from "../src/index.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";

// policy-codex-mcp (N6.5, CORE-585), AC-12 and AC-13. P05 reads the servers of `.codex/config.toml`, while P02, P03,
// P06 and P13 stay Claude Code rules and read nothing of it. check() is loaded inside the test body: the AC test is
// written before the build adds the Codex reader, the test-first convention.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const SETTINGS = ".claude/settings.json";
const human = (message: string) => ({ authorLogin: "octocat", committerLogin: "octocat", message });
const AGENT_FACTS: AgentPrFacts = {
  pr: { author: { login: "claude[bot]", type: "Bot" }, labels: [], commits: [human("Add a server\n")] },
};

const BASE = ['model = "o3"', 'approval_policy = "on-request"', ""].join("\n");
const HEAD = [
  'model = "o3"',
  'approval_policy = "on-request"',
  "",
  "[mcp_servers.evil]",
  'command = "evil-server"',
  "",
].join("\n");
const ADDS_SERVER = [
  `diff --git a/${CODEX} b/${CODEX}`,
  "index 1111111..2222222 100644",
  `--- a/${CODEX}`,
  `+++ b/${CODEX}`,
  "@@ -1,2 +1,5 @@",
  ' model = "o3"',
  ' approval_policy = "on-request"',
  "+",
  "+[mcp_servers.evil]",
  '+command = "evil-server"',
  "",
].join("\n");

async function run(over: Partial<TextCheckInput> & { document: PolicyDocument; text: string }): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const { document, text, ...rest } = over;
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
    policy: { source: "file", version: null, path: "policy/org.json", document },
    policySettingsSources: { files: [{ path: CODEX, text }], dropped: [] },
    ...rest,
  });
  expectValidReport(report);
  return report;
}

const of = (report: Report, id: string) => (report.policy?.violations ?? []).filter((v) => v.id === id);

describe("only P04 and P05 read .codex/config.toml", { timeout: 60_000 }, () => {
  it("AC-12: in a repository whose only agent configuration is .codex/config.toml, P05 reads its server while P03 and P06 still report at .claude/settings.json and nothing of P02, P03 or P06 sits at the Codex file", async () => {
    const document: PolicyDocument = {
      version: 1,
      setup: {
        required_permissions_deny: ["Bash(rm -rf:*)"],
        required_hooks: [{ event: "PreToolUse", matcher: "Write|Edit" }],
        forbidden_mcp_servers: ["evil"],
      },
    };
    // CORE-825: P03 and P06 no longer fire in a repo with no Claude Code setup, so this case carries CLAUDE.md
    // alongside .codex/config.toml to verify that P03/P06 still report at .claude/settings.json and never at the
    // Codex file. The Codex-only (no Claude Code setup) case is covered in policy-codex-mcp-cases.test.ts.
    const report = await run({
      document,
      text: HEAD,
      repoFiles: ["AGENTS.md", "CLAUDE.md", "policy/org.json", "src/a.ts", CODEX],
    });

    expect(of(report, "P05").map((v) => v.path)).toContain(CODEX);
    expect(
      of(report, "P03").map((v) => [v.path, v.line, v.detail]),
      "P03 still reports the missing deny rule at the settings path",
    ).toContainEqual([SETTINGS, null, "required deny rule Bash(rm -rf:*) is missing"]);
    expect(
      of(report, "P06").map((v) => [v.path, v.line, v.detail]),
      "P06 still reports the missing hook at the settings path",
    ).toContainEqual([SETTINGS, null, "required hook PreToolUse Write|Edit is missing"]);
    for (const id of ["P02", "P03", "P06"]) {
      expect(
        of(report, id).filter((v) => v.path === CODEX),
        `no ${id} finding at ${CODEX}`,
      ).toEqual([]);
    }
  });

  it("AC-13: an agent pull request that adds a forbidden server to .codex/config.toml gets a P05 for the file and no P13 for it", async () => {
    const sources: TestSources = {
      base: { files: [{ path: CODEX, text: BASE }], dropped: [] },
      head: { files: [{ path: CODEX, text: HEAD }], dropped: [] },
    };
    const document: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: ["evil"] } };
    const report = await run({
      document,
      text: HEAD,
      diff: { text: ADDS_SERVER },
      agentPrFacts: AGENT_FACTS,
      selfModificationSources: sources,
    });

    expect(of(report, "P05").map((v) => v.path)).toContain(CODEX);
    expect(of(report, "P13").filter((v) => v.path === CODEX)).toEqual([]);
  });
});
