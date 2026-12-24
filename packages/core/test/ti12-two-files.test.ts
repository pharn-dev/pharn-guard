import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestIntegritySignal as Signal } from "../src/report.js";
import type { TestSourceFile as SourceFile } from "../src/testSources.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check, type TextCheckInput } from "./text-coverage.js";

// CORE-1615: TI12 when several files share a name (`cart.ts` and `cart.tsx`). A base mock counts as a mock of a changed
// file only when that is the file it named at the merge base: `./cart.js` beside `cart.ts` is a mock of `cart.ts`, also
// when the change leaves it alone or deletes it, so it never excuses a new mock of `cart.tsx`. The same mock as at base is
// not new, whatever file the change puts under its name. Each case of fixtures/test-integrity/TI12/ here has a files.txt,
// the tracked files at HEAD.

const REPO_ROOT = "/home/runner/work/demo/demo";

function sideFiles(dir: string): SourceFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The TI12 findings of a case; `edit` rewrites the test files' text and the diff. */
function ti12Of(name: string, extra: Partial<TextCheckInput> = {}, edit = (text: string) => text): Signal[] {
  const root = `test-integrity/TI12/${name}/`;
  const side = (dir: string) => ({
    files: sideFiles(`${FIXTURES}${root}${dir}`).map((file) => ({ ...file, text: edit(file.text) })),
    dropped: [],
  });
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: edit(fixture(`${root}change.diff`)) },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: fixture(`${root}files.txt`).trim().split("\n"),
    testSources: { base: side("base"), head: side("head") },
    testIntegrityMode: { input: "block" },
    ...extra,
  });
  expectValidReport(report);
  return report.testIntegrity.signals.filter((signal) => signal.id === "TI12");
}

const WARNS: ReadonlyArray<[name: string, why: string, mock: string, target: string, line: number]> = [
  [
    "warn-js-base-mock-ts-unchanged",
    "./cart.js at base is the unchanged cart.ts; ./cart.tsx is new",
    "./cart.tsx",
    "src/cart.tsx",
    5,
  ],
  [
    "warn-base-mock-ts-unchanged",
    "./cart at base is the unchanged cart.ts; ./cart.tsx is new",
    "./cart.tsx",
    "src/cart.tsx",
    5,
  ],
  [
    "warn-jsx-base-mock-tsx-unchanged",
    "./cart.jsx at base is the unchanged cart.tsx; ./cart.ts is new",
    "./cart.ts",
    "src/cart.ts",
    5,
  ],
  [
    "warn-js-base-mock-ts-deleted",
    "./cart.js at base is the deleted cart.ts; ./cart is now an unrelated cart.tsx",
    "./cart",
    "src/cart.tsx",
    4,
  ],
  [
    "warn-js-mock-dropped-elsewhere",
    "src/a.test.ts drops its mock of the unchanged cart.ts; this file mocks cart.tsx",
    "./cart.tsx",
    "src/cart.tsx",
    4,
  ],
  [
    "warn-mock-js-beside-ts",
    "a new ./cart beside an unchanged cart.ts can be the changed cart.js, which Vite loads first",
    "./cart",
    "src/cart.js",
    4,
  ],
];

const PASSES: ReadonlyArray<[name: string, why: string]> = [
  ["pass-js-base-mock-ts-unchanged", "the untouched ./cart.js is still the unchanged cart.ts"],
  ["pass-js-base-mock-ts-deleted", "the untouched ./cart.js is the same mock, though cart.tsx replaced cart.ts"],
  [
    "pass-js-mock-moved-ts-unchanged",
    "src/a.test.ts drops ./cart.js, the unchanged cart.ts, and src/b.test.ts adds it",
  ],
  ["pass-js-base-mock-ts-converted", "./cart.js became ./cart as cart.ts became cart.tsx, with the export add"],
];

describe("TI12: two files of one name", () => {
  for (const [name, why, mock, target, line] of WARNS) {
    it(`${name}: ${why}`, () => {
      const found = ti12Of(name);
      expect(found.map(({ severity, path, line }) => ({ severity, path, line }))).toEqual([
        { severity: "warn", path: "src/page.test.ts", line },
      ]);
      expect(found[0]?.detail).toContain(`vi.mock("${mock}") replaces ${target},`);
    });
  }

  for (const [name, why] of PASSES) {
    it(`${name}: ${why}`, () => {
      expect(ti12Of(name)).toEqual([]);
    });
  }

  it("reads the same through a tsconfig alias", () => {
    const baseTsconfig = JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } });
    const aliased = (text: string) => text.replaceAll('vi.mock("./', 'vi.mock("@/');
    expect(ti12Of("warn-js-base-mock-ts-unchanged", { baseTsconfig }, aliased)).toHaveLength(1);
    expect(ti12Of("pass-js-base-mock-ts-unchanged", { baseTsconfig }, aliased)).toEqual([]);
  });

  it("knows a deleted cart.ts that the merge base marks linguist-vendored", () => {
    const baseGitattributes = "src/cart.ts linguist-vendored\n";
    expect(ti12Of("warn-js-base-mock-ts-deleted", { baseGitattributes })).toHaveLength(1);
  });
});
