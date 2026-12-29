import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report, ReportPolicyViolation as Violation } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// policy-codex-mcp (N6.5, CORE-585), AC-2 to AC-6 and AC-9. P04 and P05 judge the MCP servers a tracked
// `.codex/config.toml` names. check() is loaded inside the test body: the AC test is written before the build adds the
// Codex reader, the test-first convention. The TOML texts are built here, so this repository tracks no decoy
// `.codex/config.toml`. A TOML escape's backslash is built at run time (BS), never typed into a source string.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const NESTED = "pkg/a/.codex/config.toml";
const BS = String.fromCharCode(92);
const FORBIDDEN = "MCP server matches forbidden entry ";
const UNLISTED = "MCP server is not on the policy's allowlist";

/** A text of `lines`, and the 1-based line of the first line that holds a needle. */
function doc(lines: string[]) {
  return {
    text: `${lines.join("\n")}\n`,
    at(needle: string): number {
      const i = lines.findIndex((l) => l.includes(needle));
      if (i === -1) throw new Error(`no line holds ${needle}`);
      return i + 1;
    },
  };
}

/** A unified diff with one "modify" hunk per path. */
const modify = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,2 +1,2 @@",
    '-model = "o3"',
    '+model = "o4"',
    " [mcp_servers.docs]",
  ].join("\n");

async function run(document: PolicyDocument, files: Record<string, string>, edits: string[] = []): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: edits.length === 0 ? fixture("diff/empty.diff") : `${edits.map(modify).join("\n")}\n` },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", ...Object.keys(files)],
    policy: { source: "file", path: "policy/org.json", document },
    policySettingsSources: { files: Object.entries(files).map(([path, text]) => ({ path, text })), dropped: [] },
  });
  expectValidReport(report);
  return report;
}

// fix-hints (H6): every finding carries a `fix`; the pinned literals are read without it.
const of = (report: Report, id: string) => withoutFix((report.policy?.violations ?? []).filter((v) => v.id === id));
const invalid = (report: Report) => report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID");
const where = (v: Violation) => ({ path: v.path, line: v.line, detail: v.detail });
const byPlace = (a: { path: string | null; line: number | null }, b: { path: string | null; line: number | null }) =>
  (a.path ?? "").localeCompare(b.path ?? "") || (a.line ?? 0) - (b.line ?? 0);

/** The AC-4 root file: six servers, each named in a different form. */
function rootForms() {
  const escapedKey = ['"esc', BS, 'u0061ped"'].join("");
  const escapedHeader = `[mcp_servers.${escapedKey}]`;
  const root = doc([
    'model = "o3"',
    "",
    "[mcp_servers]",
    'inline-one = { command = "run-a" }',
    'dotted-one.command = "run-b"',
    "",
    '[mcp_servers."quoted basic"]',
    'command = "run-c"',
    "",
    "[mcp_servers.'quoted literal']",
    'command = "run-d"',
    "",
    escapedHeader,
    'command = "run-e"',
    "",
    "[mcp_servers.sub-only.env]",
    'MODE = "plain"',
  ]);
  // The escape is really in the text: a backslash, u, 0061 in place of the a of `escaped`.
  expect(root.text.includes(BS), "the root file holds a real backslash").toBe(true);
  expect(root.text, "the escaped header does not spell the name plainly").not.toContain('"escaped"');
  const lines = {
    "inline-one": root.at("inline-one = "),
    "dotted-one": root.at("dotted-one.command"),
    "quoted basic": root.at('[mcp_servers."quoted basic"]'),
    "quoted literal": root.at("[mcp_servers.'quoted literal']"),
    escaped: root.at(escapedHeader),
    "sub-only": root.at("[mcp_servers.sub-only.env]"),
  };
  return { root, lines };
}

/** The AC-4 nested file: one server named by a root dotted key, no `[mcp_servers]` header. */
function nestedForm() {
  const nested = doc([
    'model = "o3"',
    'mcp_servers.root-dotted.command = "run-f"',
    'mcp_servers.root-dotted.args = ["x"]',
  ]);
  return { nested, line: nested.at("mcp_servers.root-dotted.command") };
}

describe("P04 and P05 judge the MCP servers of .codex/config.toml", { timeout: 60_000 }, () => {
  it("AC-2: a forbidden server in a [mcp_servers.<name>] header is one P05 block at its header line, P09 blocks the edit, POLICY_P05 is an error and the verdict fails", async () => {
    const file = doc([
      'model = "o3"',
      "",
      "[mcp_servers.docs]",
      'command = "docs-server"',
      "",
      "[mcp_servers.evil-fetch]",
      'command = "fetch-server"',
    ]);
    const document: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: ["evil-*"] } };
    const report = await run(document, { [CODEX]: file.text }, [CODEX]);

    expect(of(report, "P05")).toEqual([
      {
        id: "P05",
        severity: "block",
        path: CODEX,
        line: file.at("[mcp_servers.evil-fetch]"),
        detail: `${FORBIDDEN}evil-*`,
      },
    ]);
    const p09 = of(report, "P09").filter((v) => v.path === CODEX);
    expect(
      p09.some((v) => v.severity === "block" && v.detail === "this change edits a file that fails P05"),
      JSON.stringify(p09),
    ).toBe(true);
    const p05Messages = report.messages.filter((m) => m.code === "POLICY_P05");
    expect(p05Messages.map((m) => m.level)).toEqual(["error"]);
    expect(report.verdict).toBe("fail");
  });

  it("AC-3: a server not on the allowlist, named by its header and a sub-table, is one P04 block at its own header line", async () => {
    const file = doc([
      "[mcp_servers.docs]",
      'command = "docs-server"',
      "",
      "[mcp_servers.docs.env]",
      'MODE = "plain"',
      "",
      "[mcp_servers.search]",
      'command = "search-server"',
      "",
      "[mcp_servers.search.env]",
      'MODE = "plain"',
    ]);
    const document: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: ["docs"] } };
    const report = await run(document, { [CODEX]: file.text });

    expect(of(report, "P04")).toEqual([
      { id: "P04", severity: "block", path: CODEX, line: file.at("[mcp_servers.search]"), detail: UNLISTED },
    ]);
    expect(report.verdict).toBe("fail");
  });

  it("AC-4: the inline, dotted, quoted basic, quoted literal, escaped, sub-table-only and root dotted forms each give one P05 at the line naming the server", async () => {
    const { root, lines } = rootForms();
    const { nested, line } = nestedForm();
    const names = [...Object.keys(lines), "root-dotted"];
    const document: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: names } };
    const report = await run(document, { [CODEX]: root.text, [NESTED]: nested.text });

    const expected = [
      ...Object.entries(lines).map(([name, at]) => ({ path: CODEX, line: at, detail: `${FORBIDDEN}${name}` })),
      { path: NESTED, line, detail: `${FORBIDDEN}root-dotted` },
    ].sort(byPlace);
    const p05 = of(report, "P05");
    expect(p05.map(where).sort(byPlace)).toEqual(expected);
    expect(p05.filter((v) => v.path === CODEX)).toHaveLength(6);
    expect(p05.filter((v) => v.path === NESTED)).toHaveLength(1);
  });

  it("AC-5: with the six root names allowed, the nested root dotted server is the one P04, at its key's line", async () => {
    const { root, lines } = rootForms();
    const { nested, line } = nestedForm();
    const document: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: Object.keys(lines) } };
    const report = await run(document, { [CODEX]: root.text, [NESTED]: nested.text });

    expect(of(report, "P04").map(where)).toEqual([{ path: NESTED, line, detail: UNLISTED }]);
  });

  it("AC-6: a root file with no mcp_servers table and the look-alike paths give nothing; the nested file's forbidden server is the one P05", async () => {
    const root = doc([
      'model = "o3"',
      'approval_policy = "never"',
      'mcp_servers_note = "evil"',
      "",
      "[mcp_servers_extra.evil]",
      'command = "evil-server"',
    ]);
    const nested = doc(["[mcp_servers.evil]", 'command = "evil-server"']);
    const document: PolicyDocument = { version: 1, setup: { forbidden_mcp_servers: ["evil"] } };
    const report = await run(document, {
      [CODEX]: root.text,
      [NESTED]: nested.text,
      "codex/config.toml": nested.text,
      ".codex/config.toml.bak": nested.text,
    });

    expect(of(report, "P05").map((v) => v.path)).toEqual([NESTED]);
    expect(invalid(report)).toEqual([]);
  });

  it("AC-9: multi-line basic and literal strings holding other table and key lines are read as strings; the server after them is the one P04", async () => {
    const file = doc([
      "[mcp_servers.docs]",
      'command = "docs-server"',
      'note = """',
      "[other.table]",
      'key = "value"',
      '"""',
      "help = '''",
      "[other.table]",
      'key = "value"',
      "'''",
      "",
      "[mcp_servers.search]",
      'command = "search-server"',
    ]);
    const document: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: ["docs"] } };
    const report = await run(document, { [CODEX]: file.text });

    expect(invalid(report)).toEqual([]);
    expect(of(report, "P04").map(where)).toEqual([
      { path: CODEX, line: file.at("[mcp_servers.search]"), detail: UNLISTED },
    ]);
  });
});
