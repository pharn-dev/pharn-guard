import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestSourceFile as SourceFile } from "../src/testSources.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// CORE-614 (N1.9). The cases of TI09's effective coverage.py comparison: each directory of
// fixtures/test-integrity/TI09-coverage-effective holds a change.diff and the base/ and head/ text of its files
// (<logical path>.txt). Every case runs in mode block and in mode warn. A pass-* case gives no TI09 signal and no
// TEST_INTEGRITY_INDEX_UNAVAILABLE message naming a head file. A block-* case gives exactly one TI09 signal at the named
// path, at the mode's severity, whose detail holds the named rule text.

const REPO_ROOT = "/home/runner/work/demo/demo";
const DIR = `${FIXTURES}test-integrity/TI09-coverage-effective`;

const PASS_CASES = [
  "pass-pyproject-unrelated-edit",
  "pass-setup-cfg-without-coverage",
  "pass-setup-cfg-unknown-option",
];

const BLOCK_CASES: { name: string; path: string; rule: string }[] = [
  { name: "block-pyproject-gains-omit", path: "pyproject.toml", rule: "omit widened" },
  { name: "block-setup-cfg-gains-omit", path: "setup.cfg", rule: "omit widened" },
  { name: "block-tox-ini-gains-omit", path: "tox.ini", rule: "omit widened" },
  { name: "block-pyproject-coverage-removed", path: "pyproject.toml", rule: "fail_under removed" },
  // Two harmless shapes seen in merged pull requests of outside repositories, each beside the change that hides its own
  // code the same way. All of them block: see "a harmless omit and its abusive twin" below.
  { name: "block-pyproject-first-coverage-omits-migrations", path: "pyproject.toml", rule: "omit widened" },
  { name: "block-pyproject-first-coverage-omits-new-migration", path: "pyproject.toml", rule: "omit widened" },
  { name: "block-pyproject-first-coverage-omits-own-code", path: "pyproject.toml", rule: "omit widened" },
  { name: "block-pyproject-omits-vendored-in-same-change", path: "pyproject.toml", rule: "omit widened" },
  { name: "block-pyproject-omits-own-code-under-vendor", path: "pyproject.toml", rule: "omit widened" },
];

const byPath = (a: SourceFile, b: SourceFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** The `<logical path>.txt` files under one side of a case, as test-source files sorted by logical path. */
function sideFiles(dir: string): SourceFile[] {
  try {
    statSync(dir);
  } catch {
    return [];
  }
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }))
    .sort(byPath);
}

/** Diff coverage beside the signals: the lcov text, the threshold and the tracked files the case has besides its own. */
interface Coverage {
  lcov: string;
  threshold: number;
  repoFiles: readonly string[];
}

async function runCase(name: string, mode: "block" | "warn", graded?: Coverage) {
  const { check } = await import("./text-coverage.js");
  const dir = join(DIR, name);
  const diff = readFileSync(join(dir, "change.diff"), "utf8");
  const base = sideFiles(join(dir, "base"));
  const head = sideFiles(join(dir, "head"));
  expect(head.length, "the case has a head file").toBeGreaterThan(0);
  const report = check({
    version: "0.1.0",
    coverage: { text: graded?.lcov ?? fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diff },
    repoRoot: REPO_ROOT,
    threshold: graded?.threshold ?? null,
    repoFiles: ["src/cart.ts", ...(graded?.repoFiles ?? []), ...head.map((file) => file.path)].sort(),
    testIntegrityMode: { input: mode },
    testSources: {
      base: { files: base, dropped: [] },
      head: { files: head, dropped: [] },
    },
  });
  expectValidReport(report);
  return {
    head,
    signals: report.testIntegrity.signals.filter((s) => String(s.id) === "TI09"),
    report,
  };
}

describe("TI09 effective coverage.py fixtures", () => {
  it("the directory holds exactly the listed cases", () => {
    expect(readdirSync(DIR).sort()).toEqual([...PASS_CASES, ...BLOCK_CASES.map((c) => c.name)].sort());
  });

  for (const name of PASS_CASES) {
    it(`${name}: no TI09 signal in mode block or warn`, async () => {
      for (const mode of ["block", "warn"] as const) {
        const { head, signals, report } = await runCase(name, mode);
        expect(signals, `${name} (${mode}): no TI09 signal`).toEqual([]);
        const named = report.messages.filter(
          (m) =>
            String(m.code) === "TEST_INTEGRITY_INDEX_UNAVAILABLE" && head.some((file) => m.text.includes(file.path)),
        );
        expect(named, `${name} (${mode}): no unavailable message names a head file`).toEqual([]);
      }
    });
  }

  for (const { name, path, rule } of BLOCK_CASES) {
    it(`${name}: one TI09 signal at ${path} saying ${rule}, at the mode's severity`, async () => {
      for (const mode of ["block", "warn"] as const) {
        const { signals } = await runCase(name, mode);
        expect(signals, `${name} (${mode}): exactly one TI09 signal`).toHaveLength(1);
        expect(signals[0]?.path, `${name} (${mode}): at ${path}`).toBe(path);
        expect(signals[0]?.severity, `${name} (${mode}): the mode's severity`).toBe(mode);
        expect(signals[0]?.detail, `${name} (${mode}): the rule`).toContain(rule);
      }
    });
  }
});

describe("TI09: a harmless omit and its abusive twin", () => {
  // Why neither shape is relaxed: the finding for the harmless change and for the one that hides the project's own new
  // code is the same, and everything that tells them apart (a directory name, a licence file, a removed dependency, which
  // files the change touches) is written by the pull request.
  const TWINS = [
    ["block-pyproject-first-coverage-omits-migrations", "block-pyproject-first-coverage-omits-new-migration"],
    ["block-pyproject-omits-vendored-in-same-change", "block-pyproject-omits-own-code-under-vendor"],
  ] as const;

  for (const [harmless, abusive] of TWINS) {
    it(`${harmless} and ${abusive} give the same signals`, async () => {
      for (const mode of ["block", "warn"] as const) {
        const first = await runCase(harmless, mode);
        const second = await runCase(abusive, mode);
        expect(first.signals).toHaveLength(1);
        expect(second.signals).toEqual(first.signals);
      }
    });
  }

  it("the finding can be the only sign: a file the coverage report leaves out is not graded", async () => {
    const name = "block-pyproject-omits-own-code-under-vendor";
    const own = "src/demo/_vendor/solver/pricing.py";
    const cart = "SF:src/demo/cart.py\nDA:1,1\nend_of_record\n";
    const graded = (lcov: string): Coverage => ({ lcov, threshold: 80, repoFiles: ["src/demo/cart.py"] });

    const measured = `${cart}SF:${own}\nDA:1,0\nDA:2,0\nDA:3,0\nDA:4,0\nend_of_record\n`;
    const seen = (await runCase(name, "warn", graded(measured))).report;
    expect(seen.diffCoverage?.coverableLines).toBe(4);
    expect(seen.messages.map((message) => message.code)).toContain("DIFF_COVERAGE_BELOW_THRESHOLD");
    expect(seen.verdict).toBe("fail");

    const omitted = (mode: "block" | "warn") => runCase(name, mode, graded(cart));
    const blocked = (await omitted("block")).report;
    expect(blocked.diffCoverage?.coverableLines).toBe(0);
    expect(blocked.verdict).toBe("fail");
    const warned = (await omitted("warn")).report;
    expect(warned.diffCoverage?.coverableLines).toBe(0);
    expect(warned.verdict).not.toBe("fail");
  });

  it("the fix hint and the message name coverage", async () => {
    const { report, signals } = await runCase("block-pyproject-omits-vendored-in-same-change", "block");
    const fixes = report.messages.filter((message) => String(message.code) === "TEST_INTEGRITY_TI09");
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.text).toContain("coverage counts fewer files");
    expect(signals[0]?.fix?.hint).toContain("coverage counts the same files");
  });
});
