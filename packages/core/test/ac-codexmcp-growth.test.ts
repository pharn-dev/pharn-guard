import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { measureGrowth, threadCpuMs } from "./growth.js";
import { fixture } from "./helpers.js";

// policy-codex-mcp (N6.5, CORE-585), AC-15. Reading `.codex/config.toml` through check() grows close to linearly in
// the file's size. check() is loaded inside the test body: the AC test is written before the build adds the Codex
// reader, the test-first convention. Growth is measured on this thread's CPU time with measureGrowth (growth.ts), after
// a warm-up call of each input whose answer is checked; the slowest single call must finish within 15 s of CPU time.
// No wall-clock assertion.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CODEX = ".codex/config.toml";
const UNLISTED = "MCP server is not on the policy's allowlist";

/** The 1-based line of the first line of `text` that equals `needle`. */
function lineOf(text: string, needle: string): number {
  const i = text.split("\n").indexOf(needle);
  if (i === -1) throw new Error(`no line is ${needle}`);
  return i + 1;
}

/** Many allowed `[mcp_servers.<name>]` headers, then one unlisted server. */
const headers = (n: number) =>
  [
    ...Array.from({ length: n }, (_, i) => `[mcp_servers.s${i}]\ncommand = "run-${i}"\n`),
    "[mcp_servers.unlisted]",
    'command = "run"',
    "",
  ].join("\n");

/** One server whose note is one long multi-line string, then one unlisted server. */
const longString = (n: number) =>
  [
    "[mcp_servers.ok]",
    'command = "run"',
    'note = """',
    ...Array.from({ length: n }, (_, i) => `line ${i} of the note, key = "value" [other.table]`),
    '"""',
    "",
    "[mcp_servers.unlisted]",
    'command = "run"',
    "",
  ].join("\n");

/** A value that opens `n` arrays and closes none. */
const unclosed = (n: number) => ["[mcp_servers.ok]", 'command = "run"', `args = ${"[".repeat(n)}`, ""].join("\n");

describe("reading .codex/config.toml grows close to linearly", { timeout: 300_000 }, () => {
  it("AC-15: many headers, one long multi-line string and a long run of unclosed [ each get the same answer at 4n as at n, and take less than 8 times as long", async () => {
    const { check } = await import("./text-coverage.js");
    const coverage = fixture("golden/coverage.info");
    const diff = fixture("diff/empty.diff");
    const run = (document: PolicyDocument, text: string) => (): Report =>
      check({
        version: "0.1.0",
        coverage: { text: coverage, format: "lcov" },
        diff: { text: diff },
        repoRoot: REPO_ROOT,
        threshold: null,
        repoFiles: ["AGENTS.md", "policy/org.json", "src/a.ts", CODEX],
        policy: { source: "file", path: "policy/org.json", document },
        policySettingsSources: { files: [{ path: CODEX, text }], dropped: [] },
      });
    const p04 = (report: Report) =>
      (report.policy?.violations ?? []).filter((v) => v.id === "P04").map((v) => [v.path, v.line, v.detail]);
    const notToml = (report: Report) =>
      report.messages.some(
        (m) =>
          m.code === "POLICY_SETTINGS_INVALID" &&
          m.level === "error" &&
          /`\.codex\/config\.toml`( line \d+)? \(`not-toml`\)/.test(m.text),
      );

    const growthOf = async (label: string, small: () => Report, large: () => Report) => {
      let slowest = 0;
      const timed = (fn: () => Report) => () => {
        const start = threadCpuMs();
        fn();
        slowest = Math.max(slowest, threadCpuMs() - start);
      };
      const growth = await measureGrowth(timed(small), timed(large));
      expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
      expect(growth.ratio, `${label} growth: ${growth.detail}`).toBeLessThan(8);
    };

    // Many headers: the same allowlist for both sizes, so the one unlisted server is the one P04 of each.
    const n = 1000;
    const allowed: PolicyDocument = {
      version: 1,
      setup: { allowed_mcp_servers: ["ok", ...Array.from({ length: 4 * n }, (_, i) => `s${i}`)] },
    };
    const manySmall = headers(n);
    const manyLarge = headers(4 * n);
    for (const text of [manySmall, manyLarge]) {
      expect(p04(run(allowed, text)()), "many headers: one P04 for the unlisted server").toEqual([
        [CODEX, lineOf(text, "[mcp_servers.unlisted]"), UNLISTED],
      ]);
    }
    await growthOf("many headers", run(allowed, manySmall), run(allowed, manyLarge));

    // One long multi-line string: read as a string, the unlisted server after it is the one P04.
    const okOnly: PolicyDocument = { version: 1, setup: { allowed_mcp_servers: ["ok"] } };
    const longSmall = longString(5000);
    const longLarge = longString(20_000);
    for (const text of [longSmall, longLarge]) {
      const report = run(okOnly, text)();
      expect(notToml(report), "long string: read, not refused").toBe(false);
      expect(p04(report), "long string: one P04 for the unlisted server").toEqual([
        [CODEX, lineOf(text, "[mcp_servers.unlisted]"), UNLISTED],
      ]);
    }
    await growthOf("long multi-line string", run(okOnly, longSmall), run(okOnly, longLarge));

    // A long run of unclosed [: the file is unreadable at both sizes.
    const openSmall = unclosed(5000);
    const openLarge = unclosed(20_000);
    for (const text of [openSmall, openLarge]) {
      expect(notToml(run(okOnly, text)()), "unclosed [: the not-toml problem").toBe(true);
    }
    await growthOf("unclosed [", run(okOnly, openSmall), run(okOnly, openLarge));
  });
});
