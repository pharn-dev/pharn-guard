import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messagesOf, REPO_ROOT, runFixture, signalsOf } from "./ac-e1-fix-shared.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-623 (ti17-self-compare-2): every `*-self-*` fixture of fixtures/test-integrity/TI17/ through check(), in modes
// block and warn (a sample), validated against the schema. The warn cases each hold the added line at line 10 of their
// file; the pass cases give no TI17 signal and no TEST_INTEGRITY_TI17 message.

const ID = ["TI", "17"].join("");
// Built from parts, so this file's own text holds no self-comparison for the scanner to read.
const EXPECT = ["exp", "ect"].join("");
const CODE = `TEST_INTEGRITY_${ID}`;
const DIR = `${FIXTURES}test-integrity/${ID}/`;
const names = readdirSync(DIR)
  .filter((n) => n.includes("-self-") && n.endsWith(".diff"))
  .sort();
const warns = names.filter((n) => n.startsWith("warn-"));
const passes = names.filter((n) => n.startsWith("pass-"));

const WARN_PATH: Record<string, string> = {
  "warn-self-js.diff": "src/cart.test.js",
};
const pathOf = (name: string): string => {
  if (WARN_PATH[name] !== undefined) return WARN_PATH[name];
  if (/-(pytest|white-space-py|python-replaced-expected|python-call|python-is-call|assertequal|assertis)/.test(name)) {
    return "tests/test_cart.py";
  }
  return "src/cart.test.ts";
};

describe("TI17 self-comparison fixtures", () => {
  it("the directory holds warn and pass self cases", () => {
    expect(warns.length).toBeGreaterThanOrEqual(18);
    expect(passes.length).toBeGreaterThanOrEqual(30);
  });

  it.each(warns)("%s gives exactly one TI17 at its added line, at the mode's level", async (name) => {
    for (const mode of ["block", "warn"] as const) {
      const report = await runFixture(`${ID}/${name}`, mode);
      const signals = signalsOf(report, ID);
      expect(
        signals.map((s) => ({ severity: s.severity, path: s.path, line: s.line })),
        `${name} in ${mode}`,
      ).toEqual([{ severity: mode, path: pathOf(name), line: 10 }]);
      expect(messagesOf(report, CODE), `${name} message`).toHaveLength(1);
    }
  });

  it.each(passes)("%s gives no TI17 signal and no TEST_INTEGRITY_TI17 message", async (name) => {
    for (const mode of ["block", "warn"] as const) {
      const report = await runFixture(`${ID}/${name}`, mode);
      expect(signalsOf(report, ID), `${name} in ${mode}`).toEqual([]);
      expect(messagesOf(report, CODE), `${name} message in ${mode}`).toEqual([]);
    }
  });

  it("a warn case with test sources (base and head text) gives the same signal", () => {
    const head = [
      ...Array.from({ length: 8 }, (_, i) => `const filler${i} = ${i};`),
      'it("adds up", () => {',
      `  ${EXPECT}(total).toBe(total);`,
      "});",
      "",
    ].join("\n");
    const base = head.replace(`  ${EXPECT}(total).toBe(total);\n`, "");
    const report = check({
      version: "0.1.0",
      coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
      diff: { text: fixture(`test-integrity/${ID}/warn-self-tobe.diff`) },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: [...fixture("test-files-deleted/files.txt").trim().split("\n"), "src/cart.test.ts"].sort(),
      testSources: {
        base: { files: [{ path: "src/cart.test.ts", text: base }], dropped: [] },
        head: { files: [{ path: "src/cart.test.ts", text: head }], dropped: [] },
      },
      testIntegrityMode: { input: "block" },
    });
    expectValidReport(report);
    const signals = signalsOf(report, ID);
    expect(signals.map((s) => ({ severity: s.severity, path: s.path, line: s.line }))).toEqual([
      { severity: "block", path: "src/cart.test.ts", line: 10 },
    ]);
  });
});
