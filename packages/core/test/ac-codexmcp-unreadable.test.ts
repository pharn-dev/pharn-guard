import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// policy-codex-mcp (N6.5, CORE-585), AC-7, AC-8 and AC-10. A `.codex/config.toml` the reader cannot decide fails
// closed, as an unparseable MCP JSON file does; a spelling of the `mcp_servers` table outside the listed forms never
// passes silently. check() is loaded inside the test body: the AC test is written before the build adds the Codex
// reader, the test-first convention. The TOML texts are built here, so this repository tracks no decoy file.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const UNCHECKED = "this change edits a file the policy could not check";
/** The message names the file (with or without a line) and the reason `not-toml`. */
const NAMES_UNREADABLE = /`\.codex\/config\.toml`( line \d+)? \(`not-toml`\)/;

/** A unified diff with one "modify" hunk for `path`. */
const modify = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,2 +1,2 @@",
    '-model = "o3"',
    '+model = "o4"',
    " [mcp_servers.ok]",
  ].join("\n");

async function run(document: PolicyDocument, text: string, edited: boolean): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: edited ? `${modify(CODEX)}\n` : fixture("diff/empty.diff") },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
    policy: { source: "file", path: "policy/org.json", document },
    policySettingsSources: { files: [{ path: CODEX, text }], dropped: [] },
  });
  expectValidReport(report);
  return report;
}

const toml = (lines: string[]) => `${lines.join("\n")}\n`;
// fix-hints (H6): every message and finding carries a `fix`; the literals are read without it.
const invalid = (report: Report) => withoutFix(report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID"));
const naming = (report: Report) => invalid(report).filter((m) => m.text.includes(`\`${CODEX}\``));
const p09 = (report: Report) =>
  withoutFix((report.policy?.violations ?? []).filter((v) => v.id === "P09" && v.path === CODEX));
const p05 = (report: Report) =>
  withoutFix((report.policy?.violations ?? []).filter((v) => v.id === "P05" && v.path === CODEX));

const INVALID_TOML = toml(["[mcp_servers.ok]", 'command = "unterminated', 'args = ["x"]']);

const UNREADABLE: Record<string, string> = {
  "an array of tables": toml(["[[mcp_servers]]", 'name = "ok"', 'command = "ok-server"']),
  "a root inline table": toml(['model = "o3"', 'mcp_servers = { ok = { command = "ok-server" } }']),
  "invalid TOML (an unterminated string)": INVALID_TOML,
  "a key defined twice": toml(["[mcp_servers.ok]", 'command = "ok-server"', 'command = "other-server"']),
  "a multi-line string holding an mcp_servers header line": toml([
    "[mcp_servers.ok]",
    'command = "ok-server"',
    'description = """',
    "[mcp_servers.evil]",
    '"""',
  ]),
};

const OUT_OF_LIST: Record<string, string> = {
  'the header ["mcp_servers".evil]': toml(['["mcp_servers".evil]', 'command = "evil-server"']),
  "the header [ mcp_servers . evil ]": toml(["[ mcp_servers . evil ]", 'command = "evil-server"']),
  'the root key "mcp_servers".evil.command': toml(['"mcp_servers".evil.command = "evil-server"']),
  "the root key mcp_servers.evil = { … }": toml(['mcp_servers.evil = { command = "evil-server" }']),
};

describe("an unreadable .codex/config.toml fails closed under an org policy", { timeout: 60_000 }, () => {
  it("AC-7: an array of tables, a root inline table, invalid TOML, a duplicate key and a multi-line string holding an mcp_servers header are each a not-toml error, P09 blocks the edit and the verdict fails", async () => {
    const document: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: ["ok"] } };
    for (const [label, text] of Object.entries(UNREADABLE)) {
      const report = await run(document, text, true);
      const messages = naming(report);
      expect(messages, `${label}: one POLICY_SETTINGS_INVALID message names the file`).toHaveLength(1);
      expect(messages[0]?.level, label).toBe("error");
      expect(messages[0]?.text, label).toMatch(NAMES_UNREADABLE);
      expect(
        p09(report).some((v) => v.severity === "block" && v.detail === UNCHECKED),
        `${label}: P09 blocks the edit (${JSON.stringify(p09(report))})`,
      ).toBe(true);
      expect(report.verdict, label).toBe("fail");
    }
  });

  it("AC-8: invalid TOML the change does not edit is a not-toml error with no P09 entry; under a policy with no MCP list nothing names the file", async () => {
    const mcp: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: ["evil"] } };
    const report = await run(mcp, INVALID_TOML, false);
    const messages = naming(report);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.level).toBe("error");
    expect(messages[0]?.text).toMatch(NAMES_UNREADABLE);
    expect(p09(report)).toEqual([]);
    expect(report.verdict).toBe("fail");

    const permissionsOnly: PolicyDocument = { version: 1, setup: { forbidden_permissions: ["Bash(*)"] } };
    const quiet = await run(permissionsOnly, INVALID_TOML, false);
    expect(naming(quiet)).toEqual([]);
  });

  it("AC-10: each spelling of server evil outside the listed forms gives a P05 or a not-toml error, never a silent pass", async () => {
    const document: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: ["evil"] } };
    for (const [label, text] of Object.entries(OUT_OF_LIST)) {
      const report = await run(document, text, false);
      const found = p05(report).length > 0;
      const refused = naming(report).some((m) => m.level === "error" && NAMES_UNREADABLE.test(m.text));
      expect(found || refused, `${label}: a P05 for the file or a not-toml error`).toBe(true);
      expect(report.verdict, label).toBe("fail");
    }
  });
});
