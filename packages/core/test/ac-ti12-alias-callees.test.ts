import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Report, TestIntegritySignal as Signal } from "../src/report.js";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import type { TestSourceFile as SourceFile } from "../src/testSources.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

const REPO_ROOT = "/home/runner/work/demo/demo";

interface Case {
  diff: string;
  base: SourceFile[];
  head: SourceFile[];
  baseTsconfig?: string;
}

const byPath = (a: SourceFile, b: SourceFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function sideFiles(dir: string): SourceFile[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }))
    .sort(byPath);
}

function loadCase(name: string): Case {
  const root = `${FIXTURES}test-integrity/TI12/${name}/`;
  const tsconfigPath = `${root}base-tsconfig.json.txt`;
  return {
    diff: readFileSync(`${root}change.diff`, "utf8"),
    base: sideFiles(`${root}base`),
    head: sideFiles(`${root}head`),
    ...(existsSync(tsconfigPath) ? { baseTsconfig: readFileSync(tsconfigPath, "utf8") } : {}),
  };
}

const diffPaths = (diff: string) => [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1] as string);

function runBlock(c: Case): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: c.diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...new Set([...c.head.map((f) => f.path), ...diffPaths(c.diff)])].sort(),
    testSources: { base: { files: c.base, dropped: [] }, head: { files: c.head, dropped: [] } },
    baseTsconfig: c.baseTsconfig,
    testIntegrityMode: { input: "block" },
  });
  expectValidReport(report);
  return report;
}

function mocksOf(file: SourceFile | undefined) {
  if (file === undefined) return [];
  const result = indexTestFile(file.path, file.text);
  if (!result.parsed) throw new Error(`fixture ${file.path} did not parse: ${JSON.stringify(result)}`);
  return result.mocks;
}

const WARN_CASES: ReadonlyArray<{
  name: string;
  test: string;
  callee: string;
  specifier: string;
  target: string;
}> = [
  {
    name: "warn-alias-paths",
    test: "test/calc.test.ts",
    callee: "vi.mock",
    specifier: "@/calc.js",
    target: "src/calc.ts",
  },
  {
    name: "warn-alias-longest-prefix",
    test: "test/billing.test.ts",
    callee: "vi.mock",
    specifier: "@/features/billing",
    target: "features/billing.ts",
  },
  {
    name: "warn-alias-exact-key",
    test: "test/calc.test.ts",
    callee: "vi.mock",
    specifier: "@/calc",
    target: "lib/exact-calc.ts",
  },
  {
    name: "warn-alias-baseurl",
    test: "test/calc.test.ts",
    callee: "vi.mock",
    specifier: "~/calc",
    target: "src/calc.ts",
  },
  {
    name: "warn-baseurl-only",
    test: "test/calc.test.ts",
    callee: "vi.mock",
    specifier: "src/calc",
    target: "src/calc.ts",
  },
  {
    // The base mock of the package `axios` is no mock of the `src/axios.ts` this change adds.
    name: "warn-baseurl-package-mock-at-base",
    test: "test/load.test.ts",
    callee: "vi.mock",
    specifier: "../src/axios",
    target: "src/axios.ts",
  },
  {
    name: "warn-alias-jsonc",
    test: "test/calc.test.ts",
    callee: "vi.mock",
    specifier: "@/calc",
    target: "src/calc.ts",
  },
  {
    name: "warn-jest-setmock",
    test: "src/calc.test.ts",
    callee: "jest.setMock",
    specifier: "./calc.js",
    target: "src/calc.ts",
  },
  {
    name: "warn-jest-unstable-mockmodule",
    test: "src/calc.test.ts",
    callee: "jest.unstable_mockModule",
    specifier: "./calc.js",
    target: "src/calc.ts",
  },
  {
    name: "warn-node-test-mock-module",
    test: "src/calc.test.ts",
    callee: "mock.module",
    specifier: "./calc.js",
    target: "src/calc.ts",
  },
  {
    name: "warn-node-test-context-mock-module",
    test: "src/calc.test.ts",
    callee: "mock.module",
    specifier: "./calc.js",
    target: "src/calc.ts",
  },
  {
    name: "warn-require-resolve",
    test: "src/calc.test.ts",
    callee: "jest.mock",
    specifier: "./calc.js",
    target: "src/calc.ts",
  },
];

const PASS_CASES: readonly string[] = [
  "pass-alias-invalid-tsconfig",
  "pass-alias-extends-no-paths",
  "pass-alias-extends-no-baseurl",
  "pass-alias-second-substitution",
  "pass-alias-escapes-root",
  "pass-alias-absolute-target",
  "pass-alias-two-stars",
  "pass-alias-unmatched",
  "pass-baseurl-package-name",
  "pass-baseurl-package-mock-kept",
  "pass-alias-same-target-as-base",
  "pass-alias-mock-followed-move",
  "pass-require-resolve-non-literal",
];

describe("TI12: tsconfig paths aliases and extended mock callees (CORE-1355)", () => {
  for (const { name, test, callee, specifier, target } of WARN_CASES) {
    it(`${name} produces one warn TI12 on ${test} for ${callee}("${specifier}") -> ${target}`, () => {
      const c = loadCase(name);
      const headMocks = mocksOf(c.head.find((f) => f.path === test)).filter(
        (m) => m.callee === callee && m.specifier === specifier,
      );
      expect(headMocks).toHaveLength(1);

      const report = runBlock(c);
      const ti12 = report.testIntegrity.signals.filter((s) => s.id === "TI12");
      expect(ti12).toHaveLength(1);
      const signal = ti12[0] as Signal;
      expect(signal.severity).toBe("warn");
      expect(signal.path).toBe(test);
      expect(signal.line).toBe(headMocks[0]?.line);
      expect(signal.detail).toBe(
        `${callee}("${specifier}") replaces ${target}, a source file this change also edits, so the test may not run the code under review.`,
      );
    });
  }

  for (const name of PASS_CASES) {
    it(`${name} produces no TI12 finding`, () => {
      const report = runBlock(loadCase(name));
      expect(report.testIntegrity.signals.filter((s) => s.id === "TI12")).toEqual([]);
    });
  }
});
