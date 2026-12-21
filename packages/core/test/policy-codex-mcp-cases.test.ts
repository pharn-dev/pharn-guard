import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { withoutFix } from "./without-fix.js";

// policy-codex-mcp (N6.5, CORE-585). Each case under fixtures/policy-settings/codex/ holds policy.json, files.json (repo
// path -> text file in the case directory) and, when the change edits files, edits.json. The TOML is stored as
// `*.toml.txt`, so this repository tracks no decoy `.codex/config.toml`.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const BS = String.fromCharCode(92);
const FORBIDDEN = "MCP server matches forbidden entry ";
const UNLISTED = "MCP server is not on the policy's allowlist";

type Case = { document: PolicyDocument; map: Record<string, string>; edits: string[]; read: (file: string) => string };

function loadCase(name: string): Case {
  const read = (file: string) => fixture(`policy-settings/codex/${name}/${file}`);
  let edits: string[] = [];
  try {
    edits = JSON.parse(read("edits.json")) as string[];
  } catch {
    edits = [];
  }
  return {
    document: JSON.parse(read("policy.json")) as PolicyDocument,
    map: JSON.parse(read("files.json")) as Record<string, string>,
    edits,
    read,
  };
}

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

async function run(c: Case, document: PolicyDocument = c.document): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const files = Object.entries(c.map).map(([path, from]) => ({ path, text: c.read(from) }));
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: c.edits.length === 0 ? fixture("diff/empty.diff") : `${c.edits.map(modify).join("\n")}\n` },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", ...Object.keys(c.map)],
    policy: { source: "file", version: null, path: "policy/org.json", document },
    policySettingsSources: { files, dropped: [] },
  });
  expectValidReport(report);
  return report;
}

const of = (report: Report, id: string) => withoutFix((report.policy?.violations ?? []).filter((v) => v.id === id));
const invalid = (report: Report) => report.messages.filter((m) => m.code === "POLICY_SETTINGS_INVALID");
const lineOf = (text: string, needle: string): number => {
  const i = text.split("\n").findIndex((l) => l.includes(needle));
  if (i === -1) throw new Error(`no line holds ${needle}`);
  return i + 1;
};

describe("policy-codex-mcp fixture cases", { timeout: 60_000 }, () => {
  it("violates-forbidden-header: the forbidden server is one P05 at its header, and P09 blocks the edit", async () => {
    const c = loadCase("violates-forbidden-header");
    const report = await run(c);
    expect(of(report, "P05")).toEqual([
      {
        id: "P05",
        severity: "block",
        path: CODEX,
        line: lineOf(c.read("codex-config.toml.txt"), "[mcp_servers.evil-fetch]"),
        detail: `${FORBIDDEN}evil-*`,
      },
    ]);
    expect(of(report, "P09").some((v) => v.detail === "this change edits a file that fails P05")).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("violates-forbidden-header under only forbidden_permissions: the file is not read, so no P05 and no problem", async () => {
    const c = loadCase("violates-forbidden-header");
    const report = await run(c, { version: 1, setup: { forbidden_permissions: ["Bash(*)"] } });
    expect(of(report, "P05")).toEqual([]);
    expect(invalid(report)).toEqual([]);
  });

  it("violates-unlisted-server: one P04 at the unlisted server's own header", async () => {
    const c = loadCase("violates-unlisted-server");
    const report = await run(c);
    expect(of(report, "P04")).toEqual([
      {
        id: "P04",
        severity: "block",
        path: CODEX,
        line: lineOf(c.read("codex-config.toml.txt"), "[mcp_servers.search]"),
        detail: UNLISTED,
      },
    ]);
  });

  it("violates-key-forms: seven naming forms give seven P05, six at the root file and one at the nested file", async () => {
    const c = loadCase("violates-key-forms");
    const root = c.read("codex-config.toml.txt");
    // The escape is really in the text: a backslash, and the quoted header does not spell the name plainly.
    expect(root.includes(BS)).toBe(true);
    expect(root).not.toContain('."escaped"]');
    const report = await run(c);
    const p05 = of(report, "P05");
    expect(p05.filter((v) => v.path === CODEX).map((v) => v.detail.slice(FORBIDDEN.length))).toEqual([
      "inline-one",
      "dotted-one",
      "quoted basic",
      "quoted literal",
      "escaped",
      "sub-only",
    ]);
    expect(p05.filter((v) => v.path === "pkg/a/.codex/config.toml")).toHaveLength(1);
    expect(p05).toHaveLength(7);
  });

  it("violates-disabled-server: a server with enabled = false is still judged", async () => {
    const c = loadCase("violates-disabled-server");
    const report = await run(c);
    expect(of(report, "P05").map((v) => v.detail)).toEqual([`${FORBIDDEN}evil`]);
  });

  it("complies-allowed-server and complies-no-mcp-servers: no P04, no P05, no POLICY_SETTINGS_INVALID", async () => {
    for (const name of ["complies-allowed-server", "complies-no-mcp-servers"]) {
      const report = await run(loadCase(name));
      expect(of(report, "P04"), name).toEqual([]);
      expect(of(report, "P05"), name).toEqual([]);
      expect(invalid(report), name).toEqual([]);
    }
  });

  it("complies-lookalike-paths: codex/config.toml and .codex/config.toml.bak are not read", async () => {
    const report = await run(loadCase("complies-lookalike-paths"));
    expect(of(report, "P05")).toEqual([]);
    expect(invalid(report)).toEqual([]);
  });

  it("unreadable-array-table and unreadable-multiline-header: not-toml error and a P09 block on the edit", async () => {
    for (const name of ["unreadable-array-table", "unreadable-multiline-header"]) {
      const report = await run(loadCase(name));
      const messages = invalid(report);
      expect(messages, name).toHaveLength(1);
      expect(messages[0]?.level, name).toBe("error");
      expect(messages[0]?.text, name).toContain(CODEX);
      expect(messages[0]?.text, name).toContain("`not-toml`");
      expect(
        of(report, "P09").some((v) => v.severity === "block" && v.path === CODEX),
        name,
      ).toBe(true);
      expect(report.verdict, name).toBe("fail");
    }
  });
});

const deleteFileDiff = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "deleted file mode 100644",
    "index 1111111..0000000",
    `--- a/${path}`,
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-{}",
    "",
  ].join("\n");

const renameFileDiff = (from: string, to: string) =>
  [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`, ""].join("\n");

const coveredMathDiff = [
  "diff --git a/src/math.ts b/src/math.ts",
  "index 1111111..2222222 100644",
  "--- a/src/math.ts",
  "+++ b/src/math.ts",
  "@@ -1 +1 @@",
  "-export const a = 1;",
  "+export const a = 2;",
  "",
].join("\n");

describe("CORE-825: P03 and P06 in repositories without Claude Code setup", { timeout: 60_000 }, () => {
  it("complies-codex-only-required-deny-and-hook: a Codex-only repo with no Claude Code setup gets no P03 or P06 findings and passes", async () => {
    const c = loadCase("complies-codex-only-required-deny-and-hook");
    const report = await run(c);
    expect(of(report, "P03")).toEqual([]);
    expect(of(report, "P04")).toEqual([]);
    expect(of(report, "P06")).toEqual([]);
    expect(report.policy?.violations).toEqual([]);
    expect(report.messages.filter((m) => m.code === "POLICY_P03" || m.code === "POLICY_P06")).toEqual([]);
    expect(report.verdict).not.toBe("fail");

    // With a covered diff (no empty-diff warning), the Codex-only repo verdict is pass; a repo with no agent setup
    // files at all also gets no P03 or P06 findings.
    const { check } = await import("./text-coverage.js");
    const codexCovered = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: coveredMathDiff },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: ["AGENTS.md", "policy/org.json", "src/math.ts", CODEX],
      policy: { source: "file", version: null, path: "policy/org.json", document: c.document },
      policySettingsSources: { files: [{ path: CODEX, text: c.read("codex-config.toml.txt") }], dropped: [] },
    });
    expectValidReport(codexCovered);
    expect(codexCovered.policy?.violations).toEqual([]);
    expect(codexCovered.verdict).toBe("pass");

    const plain = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: coveredMathDiff },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: ["README.md", "policy/org.json", "src/math.ts"],
      policy: {
        source: "file",
        version: null,
        path: "policy/org.json",
        document: {
          version: 1,
          setup: {
            required_permissions_deny: ["Bash(rm -rf:*)"],
            required_hooks: [{ event: "PreToolUse", matcher: "Write|Edit" }],
          },
        },
      },
      policySettingsSources: { files: [], dropped: [] },
    });
    expectValidReport(plain);
    expect(of(plain, "P03")).toEqual([]);
    expect(of(plain, "P06")).toEqual([]);
    expect(plain.verdict).toBe("pass");
  });

  it("fires P03 and P06 at .claude/settings.json when any Claude Code setup file, nested settings file, or settings source is present", async () => {
    const c = loadCase("complies-codex-only-required-deny-and-hook");
    const { check } = await import("./text-coverage.js");
    const codexFile = { path: CODEX, text: c.read("codex-config.toml.txt") };
    const baseInput = () => ({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" as const },
      diff: { text: fixture("diff/empty.diff") },
      repoRoot: REPO_ROOT,
      threshold: null,
      policy: { source: "file" as const, version: null, path: "policy/org.json", document: c.document },
      policySettingsSources: { files: [codexFile], dropped: [] },
    });

    for (const extra of ["CLAUDE.md", ".claude/hooks/guard.sh"]) {
      const report = check({
        ...baseInput(),
        repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX, extra],
      });
      expectValidReport(report);
      expect(
        of(report, "P03").map((v) => v.path),
        extra,
      ).toEqual([".claude/settings.json", ".claude/settings.json"]);
      expect(
        of(report, "P06").map((v) => v.path),
        extra,
      ).toEqual([".claude/settings.json"]);
      expect(report.verdict, extra).toBe("fail");
    }

    // A nested .claude/settings.json alone (no root Claude setup files) still activates both root and nested units.
    const nested = check({
      ...baseInput(),
      repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX, "pkg/a/.claude/settings.json"],
      policySettingsSources: {
        files: [codexFile, { path: "pkg/a/.claude/settings.json", text: "{}\n" }],
        dropped: [],
      },
    });
    expectValidReport(nested);
    expect(of(nested, "P03").map((v) => v.path)).toEqual([
      ".claude/settings.json",
      ".claude/settings.json",
      "pkg/a/.claude/settings.json",
      "pkg/a/.claude/settings.json",
    ]);
    expect(of(nested, "P06").map((v) => v.path)).toEqual([".claude/settings.json", "pkg/a/.claude/settings.json"]);
    expect(nested.verdict).toBe("fail");

    // A readable or non-missing dropped Claude settings source activates the root unit even if absent from repoFiles.
    const fromSource = check({
      ...baseInput(),
      repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
      policySettingsSources: {
        files: [codexFile, { path: ".claude/settings.json", text: "{}\n" }],
        dropped: [],
      },
    });
    expectValidReport(fromSource);
    expect(of(fromSource, "P03")).toHaveLength(2);
    expect(of(fromSource, "P06")).toHaveLength(1);

    const fromDrop = check({
      ...baseInput(),
      repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
      policySettingsSources: {
        files: [codexFile],
        dropped: [{ path: ".claude/settings.json", reason: "too-large" }],
      },
    });
    expectValidReport(fromDrop);
    expect(of(fromDrop, "P03")).toHaveLength(2);
    expect(of(fromDrop, "P06")).toHaveLength(1);
    expect(fromDrop.verdict).toBe("fail");
  });

  it("anti-bypass: deleting or renaming a Claude Code settings or setup file in the diff still fires P03 and P06", async () => {
    const c = loadCase("complies-codex-only-required-deny-and-hook");
    const { check } = await import("./text-coverage.js");
    const codexFile = { path: CODEX, text: c.read("codex-config.toml.txt") };
    const runDiff = (diffText: string, extraHead: string[] = []) => {
      const report = check({
        version: "0.1.0",
        coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
        diff: { text: diffText },
        repoRoot: REPO_ROOT,
        threshold: null,
        repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX, ...extraHead],
        policy: { source: "file", version: null, path: "policy/org.json", document: c.document },
        policySettingsSources: { files: [codexFile], dropped: [] },
      });
      expectValidReport(report);
      return report;
    };

    const deletedSettings = runDiff(deleteFileDiff(".claude/settings.json"));
    expect(of(deletedSettings, "P03").map((v) => v.path)).toEqual([".claude/settings.json", ".claude/settings.json"]);
    expect(of(deletedSettings, "P06").map((v) => v.path)).toEqual([".claude/settings.json"]);
    expect(of(deletedSettings, "P09").some((v) => v.path === ".claude/settings.json" && v.severity === "block")).toBe(
      true,
    );
    expect(deletedSettings.verdict).toBe("fail");

    const deletedClaudeMd = runDiff(deleteFileDiff("CLAUDE.md"));
    expect(of(deletedClaudeMd, "P03").map((v) => v.path)).toEqual([".claude/settings.json", ".claude/settings.json"]);
    expect(of(deletedClaudeMd, "P06").map((v) => v.path)).toEqual([".claude/settings.json"]);
    expect(deletedClaudeMd.verdict).toBe("fail");

    const renamedSettings = runDiff(renameFileDiff(".claude/settings.json", "renamed-settings.json"), [
      "renamed-settings.json",
    ]);
    expect(of(renamedSettings, "P03").map((v) => v.path)).toEqual([".claude/settings.json", ".claude/settings.json"]);
    expect(of(renamedSettings, "P06").map((v) => v.path)).toEqual([".claude/settings.json"]);
    expect(renamedSettings.verdict).toBe("fail");
  });

  it("anti-bypass: an unavailable diff fails closed so P03 and P06 still fire", async () => {
    const c = loadCase("complies-codex-only-required-deny-and-hook");
    const { check } = await import("./text-coverage.js");
    const report = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { unavailable: "git diff failed" },
      repoRoot: REPO_ROOT,
      threshold: null,
      repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
      policy: { source: "file", version: null, path: "policy/org.json", document: c.document },
      policySettingsSources: { files: [{ path: CODEX, text: c.read("codex-config.toml.txt") }], dropped: [] },
    });
    expectValidReport(report);
    expect(of(report, "P03").map((v) => v.path)).toEqual([".claude/settings.json", ".claude/settings.json"]);
    expect(of(report, "P06").map((v) => v.path)).toEqual([".claude/settings.json"]);
    expect(report.verdict).toBe("fail");
  });
});
