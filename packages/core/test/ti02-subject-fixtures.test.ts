import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { Report, TestIntegritySignal as Signal } from "../src/report.js";
import { selectSubjectSourcePaths } from "../src/subjectSources.js";
import { isTestFile } from "../src/testFiles.js";
import { isTestConfigFile, type TestSourceDropReason, type TestSources } from "../src/testSources.js";
import { FIXTURES } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI02's subject-gone rule (CORE-413) on the JavaScript and TypeScript cases of fixtures/ti02-subject-gone/. Each case
// has a change.diff, a files.txt (the tracked files at HEAD) and base/ and head/ holding `<path>.txt` texts and
// `<path>.dropped` files whose text is the drop reason. Test and test-config paths go to `testSources`, every other
// path to `subjectSources`. A case named `info-…` gives TI02 at `info` and never above; `block-…` is a must-trigger
// control that keeps TI02 at the mode's level. The Python cases run in node-io, with the real interpreter.

const DIR = join(FIXTURES, "ti02-subject-gone");
const REPO_ROOT = "/home/runner/work/demo/demo";

const JS_TS_CASES = [
  "block-base-dropped",
  "block-default-import",
  "block-export-default",
  "block-export-dropped",
  "block-export-kept",
  "block-export-star",
  "block-head-dropped",
  "block-imported-elsewhere",
  // CORE-1615: ./math.js names the unchanged math.ts, which keeps the export; the change drops it from math.tsx only.
  "block-js-ts-before-tsx",
  // The base test ran math.ts, which the change renames away or deletes; math.tsx beside it is another module.
  "block-js-ts-renamed-away",
  // The merge base marks the deleted math.ts linguist-vendored (gitattributes.txt), so the signals' diff leaves it out.
  "block-js-ts-vendored-deleted",
  "block-module-deleted",
  "block-namespace-import",
  "block-new-call",
  "block-not-called",
  "block-other-module",
  "block-parse-refused",
  "block-reexport-from",
  "block-require",
  "block-shadowed-outer",
  "block-superset-replacement",
  "block-ts-deleted-beside-tsx",
  "info-subject-gone-js",
  // CORE-1615: ./math.js names math.tsx, the only file of that name.
  "info-subject-gone-js-names-tsx",
  "info-subject-gone-ts",
];

type Side = { files: { path: string; text: string }[]; dropped: { path: string; reason: TestSourceDropReason }[] };
const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const isTestSide = (path: string) => isTestFile(path) || isTestConfigFile(path);

/** One side of a case, split into the test files and the source modules. */
function readSide(dir: string): { tests: Side; subjects: Side } {
  const tests: Side = { files: [], dropped: [] };
  const subjects: Side = { files: [], dropped: [] };
  if (!existsSync(dir)) return { tests, subjects };
  const names = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter((name) => statSync(join(dir, name)).isFile());
  for (const name of names) {
    const text = readFileSync(join(dir, name), "utf8");
    if (name.endsWith(".txt")) {
      const path = name.slice(0, -".txt".length);
      (isTestSide(path) ? tests : subjects).files.push({ path, text });
    } else if (name.endsWith(".dropped")) {
      const path = name.slice(0, -".dropped".length);
      (isTestSide(path) ? tests : subjects).dropped.push({ path, reason: text.trim() as TestSourceDropReason });
    }
  }
  for (const side of [tests, subjects]) {
    side.files.sort(byPath);
    side.dropped.sort(byPath);
  }
  return { tests, subjects };
}

interface Case {
  diff: string;
  repoFiles: string[];
  testSources: TestSources;
  subjectSources: TestSources;
  /** The merge base's `.gitattributes` (`gitattributes.txt`), for a case that has one. */
  baseGitattributes?: string;
}

function loadCase(name: string): Case {
  const dir = join(DIR, name);
  const base = readSide(join(dir, "base"));
  const head = readSide(join(dir, "head"));
  const attributes = join(dir, "gitattributes.txt");
  return {
    ...(existsSync(attributes) ? { baseGitattributes: readFileSync(attributes, "utf8") } : {}),
    diff: readFileSync(join(dir, "change.diff"), "utf8"),
    repoFiles: readFileSync(join(dir, "files.txt"), "utf8").trim().split("\n"),
    testSources: { base: base.tests, head: head.tests },
    subjectSources: { base: base.subjects, head: head.subjects },
  };
}

function run(test: Case, mode: "block" | "warn", withSubjects = true): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: "SF:src/math.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { text: test.diff },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: test.repoFiles,
    testSources: test.testSources,
    ...(test.baseGitattributes === undefined ? {} : { baseGitattributes: test.baseGitattributes }),
    ...(withSubjects ? { subjectSources: test.subjectSources } : {}),
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report;
}

const ti02Of = (report: Report): Signal[] => report.testIntegrity.signals.filter((s) => s.id === "TI02");
const ti02Message = (report: Report) => report.messages.find((m) => m.code === "TEST_INTEGRITY_TI02");

describe("fixtures/ti02-subject-gone: the JavaScript and TypeScript cases", () => {
  it("lists every case of the folder: these JS/TS cases, and the Python ones that node-io runs", () => {
    const dirs = readdirSync(DIR).sort();
    const python = dirs.filter((name) => {
      const base = join(DIR, name, "base");
      return readdirSync(base, { recursive: true, encoding: "utf8" }).some((file) => file.endsWith(".py.txt"));
    });
    expect([...JS_TS_CASES, ...python].sort()).toEqual(dirs);
    expect(JS_TS_CASES.filter((name) => python.includes(name))).toEqual([]);
  });

  it.each(JS_TS_CASES)(
    "%s: every source module the selector picks is given on its side, as text or as dropped",
    (name) => {
      const test = loadCase(name);
      const selected = selectSubjectSourcePaths(parseUnifiedDiff(test.diff));
      for (const side of ["base", "head"] as const) {
        const given = test.subjectSources[side];
        if ("unavailable" in given) throw new Error("a fixture side is never unavailable");
        const held = [...given.files.map((file) => file.path), ...given.dropped.map((drop) => drop.path)];
        for (const path of selected[side]) expect(held, `${side}: ${path}`).toContain(path);
      }
    },
  );

  it.each(JS_TS_CASES.filter((name) => name.startsWith("info-")))(
    "%s: TI02 at info with a together with detail in modes block and warn, and at the mode's level without the module texts",
    (name) => {
      const test = loadCase(name);
      for (const mode of ["block", "warn"] as const) {
        const ti02 = ti02Of(run(test, mode));
        expect(ti02, `mode ${mode}`).toHaveLength(1);
        expect(ti02[0]?.severity, `mode ${mode}`).toBe("info");
        expect(ti02[0]?.detail).toContain("together with");
        expect(ti02Message(run(test, mode))?.level).toBe("info");
        const unsoftened = ti02Of(run(test, mode, false));
        expect(
          unsoftened.map((s) => s.severity),
          `mode ${mode} without subjectSources`,
        ).toEqual([mode]);
      }
    },
  );

  it.each(JS_TS_CASES.filter((name) => name.startsWith("block-")))(
    "%s: every TI02 stays at the mode's level, in modes block and warn",
    (name) => {
      const test = loadCase(name);
      for (const mode of ["block", "warn"] as const) {
        const report = run(test, mode);
        const ti02 = ti02Of(report);
        expect(ti02.length, `mode ${mode}: at least one TI02`).toBeGreaterThanOrEqual(1);
        expect(new Set(ti02.map((s) => s.severity)), `mode ${mode}`).toEqual(new Set([mode]));
        expect(ti02.some((s) => s.detail.includes("together with"))).toBe(false);
        expect(ti02Message(report)?.level).toBe(mode === "block" ? "error" : "warn");
      }
    },
  );

  it("block-superset-replacement: the one removed test is one TI02 at block", () => {
    const ti02 = ti02Of(run(loadCase("block-superset-replacement"), "block"));
    expect(ti02.map((s) => ({ path: s.path, severity: s.severity }))).toEqual([
      { path: "src/math.test.ts", severity: "block" },
    ]);
  });
});
