import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildReport, type Report } from "../src/report.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { type TextCheckInput as CheckInput, check } from "./text-coverage.js";

// A8 step 1 (tests exercise the changed lines), TESTS_NOT_EXERCISING_CHANGES through check(). Each case under
// fixtures/exercise/ is a diff (change.diff), the tracked files at HEAD (files.txt) and the touched test files' text at
// the merge base and at HEAD (base/ and head/, each file stored as <path>.txt). warn-* cases must give the one warn
// message and testIntegrity.exercise; pass-* cases must give neither.

const CODE = "TESTS_NOT_EXERCISING_CHANGES";
const REPO_ROOT = "/home/runner/work/demo/demo";

function sideFiles(dir: string): Array<{ path: string; text: string }> {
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
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The check input of a fixture case, with a coverage file that is not found (a warn without a threshold). */
function caseInput(name: string, extra: Partial<CheckInput> = {}): CheckInput {
  const root = `${FIXTURES}exercise/${name}/`;
  const tsconfig = `${root}base-tsconfig.json.txt`;
  return {
    version: "0.1.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: { text: fixture(`exercise/${name}/change.diff`) },
    repoRoot: REPO_ROOT,
    threshold: null,
    repoFiles: fixture(`exercise/${name}/files.txt`).trim().split("\n"),
    testSources: {
      base: { files: sideFiles(`${root}base`), dropped: [] },
      head: { files: sideFiles(`${root}head`), dropped: [] },
    },
    ...(existsSync(tsconfig) ? { baseTsconfig: readFileSync(tsconfig, "utf8") } : {}),
    ...extra,
  };
}

const exerciseOf = (report: Report) => report.messages.filter((message) => message.code === CODE);

function run(input: CheckInput): Report {
  const report = check(input);
  expectValidReport(report);
  return report;
}

describe("TESTS_NOT_EXERCISING_CHANGES, must trigger", () => {
  const cases: Array<[string, string]> = [
    ["warn-no-test", "a source file changes and no test file changes"],
    ["warn-test-imports-other", "the changed test file imports another source file"],
    ["warn-fewer-assertions", "the changed test file that imports it has fewer assertions at head"],
    ["warn-mock-only", "the added test file only mocks it (a mock path and a dynamic import passed to vi.mock)"],
    ["warn-type-only", "the added test file imports only its types"],
    [
      "warn-alias",
      "the added test file imports it through an alias and a bare specifier, with no tsconfig.json at the merge base",
    ],
    ["warn-no-assertions", "the added test file that imports it has no assertion"],
    // CORE-470: `.` names the directory's index, never src/cart.ts beside the directory, as Node and TypeScript read it.
    ["warn-dot-sibling", "the added src/cart/index.test.ts imports `.`, which is src/cart/index.ts, not src/cart.ts"],
  ];
  for (const [name, why] of cases) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      const messages = exerciseOf(report);
      expect(messages).toHaveLength(1);
      expect(messages[0]?.level).toBe("warn");
      expect(messages[0]?.text).toBe(
        "1 of 1 changed source file is not imported by a test file this change adds or modifies: `src/cart.ts`. A changed source file counts as exercised when a test file the change adds or modifies imports it directly (by a relative path or a tsconfig.json path alias) and keeps or raises its assertion count.",
      );
      expect(report.testIntegrity.exercise).toEqual({ checked: 1, notExercised: ["src/cart.ts"] });
    });
  }
});

describe("TESTS_NOT_EXERCISING_CHANGES, must not trigger", () => {
  const cases: Array<[string, string]> = [
    ["pass-added-test", "an added test imports both changed files, one without an extension, one by its .ts path"],
    ["pass-js-twin", "a modified test keeps its assertion count and imports ../src/cart.js, the TypeScript twin"],
    ["pass-index", "the test imports the directory whose index.ts changes"],
    ["pass-require", "a CommonJS test requires the changed .js file"],
    ["pass-dynamic-import", "the test imports the changed file dynamically"],
    // CORE-470: the bare `.` and `..` (honojs/hono and TanStack/query tests) reach the directory's index.ts.
    ["pass-dot-index", "an added src/cart/index.test.ts imports `.`, the directory whose index.ts changes"],
    ["pass-dot-dot-index", "a modified src/cart/__tests__/cart.test.ts imports `..` and adds an assertion"],
  ];
  for (const [name, why] of cases) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      expect(exerciseOf(report)).toEqual([]);
      expect("exercise" in report.testIntegrity).toBe(false);
    });
  }

  // Re-pinned for CORE-104 (R3.8): Python source files are now asked too, so the case's scripts/build.py (no test
  // imports it) is checked; the case excludes it along with src/excluded.ts, and the control names both.
  it("pass-not-checked: build output, vendored, minified, generated, declaration, config, test-directory, Markdown, binary, deleted, rename-only, removal-only and coverage-excluded files are not checked", () => {
    const report = run(caseInput("pass-not-checked", { exclude: ["src/excluded.ts", "scripts/build.py"] }));
    expect(exerciseOf(report)).toEqual([]);
    expect("exercise" in report.testIntegrity).toBe(false);
    // Control: without the exclusions the excluded files are the ones checked, and they are not exercised.
    const control = run(caseInput("pass-not-checked"));
    expect(control.testIntegrity.exercise).toEqual({
      checked: 2,
      notExercised: ["scripts/build.py", "src/excluded.ts"],
    });
  });
});

// CORE-1615: `./X.js` names X.ts and, failing that, X.tsx, as TypeScript resolves it. Before, only X.ts was tried, so an
// added Playground.contentType.test.tsx that imports `./Playground.js` left Playground.tsx not exercised (zuplo/zudoku
// pull request 2952).
describe("TESTS_NOT_EXERCISING_CHANGES, a .js specifier and a .tsx file", () => {
  it("pass-js-names-tsx: an added test imports { type Header, Playground } from ./Playground.js beside Playground.tsx", () => {
    const report = run(caseInput("pass-js-names-tsx"));
    expect(exerciseOf(report)).toEqual([]);
    expect("exercise" in report.testIntegrity).toBe(false);
  });

  const warns: Array<[string, string]> = [
    ["warn-js-ts-before-tsx", "./cart.js names the unchanged src/cart.ts, so the changed src/cart.tsx has no test"],
    ["warn-js-names-no-file", "./cart.mjs and ./cart.cjs never name a .tsx file, and ./basket.js names no file"],
  ];
  for (const [name, why] of warns) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      expect(exerciseOf(report).map((message) => message.level)).toEqual(["warn"]);
      expect(report.testIntegrity.exercise).toEqual({ checked: 1, notExercised: ["src/cart.tsx"] });
    });
  }
});

// wadehammes/filtermydiscogs pull request 1792: the tests import the changed files as `src/lib/…`, which the root
// tsconfig.json maps, and the check named every one of them.
describe("TESTS_NOT_EXERCISING_CHANGES, a tsconfig.json path alias", () => {
  it("pass-alias: a modified test imports src/lib/report dynamically, an added one @/lib/deliver", () => {
    const report = run(caseInput("pass-alias"));
    expect(exerciseOf(report)).toEqual([]);
    expect("exercise" in report.testIntegrity).toBe(false);
    // Control: the aliases alone make the difference.
    const control = run(caseInput("pass-alias", { baseTsconfig: undefined }));
    expect(control.testIntegrity.exercise?.notExercised).toEqual(["src/lib/deliver.ts", "src/lib/report.ts"]);
  });

  const warns: Array<[string, string]> = [
    ["warn-alias-config-changed", "the change points @/* at another directory, so the merge-base alias is no evidence"],
    ["warn-alias-nearer-config", "the test's own package has a tsconfig.json, whose @/* the check does not read"],
    [
      "warn-alias-nearer-config-deleted",
      "the change deletes that tsconfig.json, which must not turn the root alias on",
    ],
    ["warn-alias-nearer-config-renamed", "the change renames that tsconfig.json away, which must not either"],
    ["warn-alias-other-file", "@/cart/index names the unchanged src/cart/index.ts, not src/cart.ts"],
    ["warn-alias-mock-only", "the added test only mocks @/cart"],
  ];
  for (const [name, why] of warns) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      expect(exerciseOf(report).map((message) => message.level)).toEqual(["warn"]);
      expect(report.testIntegrity.exercise).toEqual({ checked: 1, notExercised: ["src/cart.ts"] });
    });
  }
});

// CORE-1648: a bare specifier is a path under the root tsconfig.json's baseUrl when no paths pattern matches it.
describe("TESTS_NOT_EXERCISING_CHANGES, a tsconfig.json baseUrl", () => {
  const passes: Array<[string, string]> = [
    ["pass-baseurl", "the added test imports src/cart, with baseUrl . and no paths"],
    ["pass-baseurl-beside-paths", "it imports cart, with baseUrl ./src and a paths pattern that does not match"],
  ];
  for (const [name, why] of passes) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      expect(exerciseOf(report)).toEqual([]);
      expect("exercise" in report.testIntegrity).toBe(false);
      // Control: the config alone makes the difference.
      const control = run(caseInput(name, { baseTsconfig: undefined }));
      expect(control.testIntegrity.exercise?.notExercised).toEqual(["src/cart.ts"]);
    });
  }

  const warns: Array<[string, string, string]> = [
    ["warn-baseurl-package-name", "src/cart.ts", "the test imports the package cart, which is no file under baseUrl ."],
    ["warn-baseurl-builtin", "src/path.ts", "the test imports path, which Node builds in, with baseUrl ./src"],
    ["warn-baseurl-paths-win", "src/cart.ts", "a paths pattern sends src/cart to generated/cart, which is not there"],
  ];
  for (const [name, source, why] of warns) {
    it(`${name}: ${why}`, () => {
      const report = run(caseInput(name));
      expect(exerciseOf(report).map((message) => message.level)).toEqual(["warn"]);
      expect(report.testIntegrity.exercise).toEqual({ checked: 1, notExercised: [source] });
    });
  }

  it("counts nothing through baseUrl when the change touches the root config or the test has a nearer one", () => {
    const input = caseInput("pass-baseurl");
    const diff = fixture("exercise/pass-baseurl/change.diff");
    const touched =
      "diff --git a/tsconfig.json b/tsconfig.json\n--- a/tsconfig.json\n+++ b/tsconfig.json\n@@ -1,0 +2 @@\n+\n";
    const changedConfig = run({ ...input, diff: { text: `${diff}${touched}` } });
    expect(changedConfig.testIntegrity.exercise?.notExercised).toEqual(["src/cart.ts"]);
    const nearer = run({ ...input, repoFiles: [...input.repoFiles, "test/tsconfig.json"] });
    expect(nearer.testIntegrity.exercise?.notExercised).toEqual(["src/cart.ts"]);
  });
});

describe("TESTS_NOT_EXERCISING_CHANGES, when it runs", () => {
  it("is silent in mode off, without test sources, with the head side unavailable, when the touched test files were not read, and without a diff", () => {
    const silent = (label: string, input: CheckInput) => {
      const report = run(input);
      expect(exerciseOf(report), label).toEqual([]);
      expect("exercise" in report.testIntegrity, label).toBe(false);
    };
    silent("mode off", caseInput("warn-no-test", { testIntegrityMode: { input: "off" } }));
    const { testSources: _sources, ...withoutSources } = caseInput("warn-no-test");
    silent("no test sources", withoutSources);
    silent(
      "head unavailable",
      caseInput("warn-no-test", {
        testSources: { base: { files: [], dropped: [] }, head: { unavailable: "shallow" } },
      }),
    );
    silent(
      "base unavailable with a modified test file (not run)",
      caseInput("warn-fewer-assertions", {
        testSources: { base: { unavailable: "shallow" }, head: { files: [], dropped: [] } },
      }),
    );
    silent("diff unavailable", caseInput("warn-no-test", { diff: { unavailable: "no merge base" } }));
  });

  it("warns and never fails, in mode block too: the verdict becomes warn, testIntegrity.verdict is left alone", () => {
    const coverage = { text: "SF:src/cart.ts\nDA:2,1\nend_of_record\n", format: "lcov" as const };
    const before = run(caseInput("pass-js-twin", { coverage, testIntegrityMode: { input: "block" } }));
    expect(before.verdict, "control: a covered, exercised change passes").toBe("pass");
    const report = run(caseInput("warn-no-test", { coverage, testIntegrityMode: { input: "block" } }));
    expect(report.messages.map((message) => [message.code, message.level])).toEqual([
      ["DIFF_COVERAGE_UNGATED", "info"],
      [CODE, "warn"],
      ["NO_AGENT_SETUP_FILES", "info"],
    ]);
    expect(report.verdict).toBe("warn");
    expect(report.testIntegrity.verdict).toBe("pass");
    expect(report.testIntegrity.signals).toEqual([]);
  });

  it("an added test file whose text was not read gives no evidence, and the unread file is named as before", () => {
    const input = caseInput("pass-added-test");
    const report = run({
      ...input,
      testSources: {
        base: { files: [], dropped: [] },
        head: { files: [], dropped: [{ path: "src/cart.test.ts", reason: "too-large" }] },
      },
    });
    expect(report.testIntegrity.exercise).toEqual({ checked: 2, notExercised: ["src/cart.ts", "src/tax.ts"] });
    expect(report.messages.map((message) => message.code)).toContain("TEST_INTEGRITY_INDEX_UNAVAILABLE");
  });
});

describe("buildReport and the tests-exercise result", () => {
  const base = { version: "0.1.0", diffCoverage: null, threshold: null, agentSetup: { files: [] } };
  const result = { checked: 3, notExercised: ["src/a.ts", "src/b.ts"] };

  it("adds the message and the field only when a file is not exercised and the mode is not off", () => {
    const made = buildReport({ ...base, testExercise: result });
    expectValidReport(made);
    expect(exerciseOf(made).map((message) => message.level)).toEqual(["warn"]);
    expect(made.testIntegrity.exercise).toEqual(result);
    for (const [label, extra] of [
      ["absent", {}],
      ["every file exercised", { testExercise: { checked: 3, notExercised: [] } }],
      ["mode off", { testExercise: result, testIntegrity: { mode: "off", source: "input" } }],
    ] as const) {
      const report = buildReport({ ...base, ...extra });
      expectValidReport(report);
      expect(exerciseOf(report), label).toEqual([]);
      expect("exercise" in report.testIntegrity, label).toBe(false);
    }
  });
});

/** The diff entry that adds one line to the source file at `path`. */
const oneLineAdded = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,0 +2 @@",
    "+export const b = 2;",
  ].join("\n");

describe("TESTS_NOT_EXERCISING_CHANGES, caps", () => {
  /** A diff that adds one line to each of `n` source files, src/f000.ts upward. */
  const manySources = (n: number) => {
    const paths = Array.from({ length: n }, (_, i) => `src/f${String(i).padStart(3, "0")}.ts`);
    const diff = paths.map(oneLineAdded).join("\n");
    return { paths, input: { ...caseInput("warn-no-test"), diff: { text: `${diff}\n` }, repoFiles: paths } };
  };

  it("names the first 10 paths, in code-unit order, then +N more", () => {
    const { paths, input } = manySources(12);
    const report = run(input);
    const [message] = exerciseOf(report);
    const named = paths
      .slice(0, 10)
      .map((path) => `\`${path}\``)
      .join(", ");
    expect(message?.text).toBe(
      `12 of 12 changed source files are not imported by a test file this change adds or modifies: ${named}, +2 more. A changed source file counts as exercised when a test file the change adds or modifies imports it directly (by a relative path or a tsconfig.json path alias) and keeps or raises its assertion count.`,
    );
    expect(report.testIntegrity.exercise).toEqual({ checked: 12, notExercised: paths });
  });

  it("keeps at most 200 paths in testIntegrity.exercise and counts the rest in truncated", () => {
    const { paths, input } = manySources(205);
    const report = run(input);
    expect(report.testIntegrity.exercise).toEqual({ checked: 205, notExercised: paths.slice(0, 200), truncated: 5 });
    expect(exerciseOf(report)[0]?.text).toContain(", +195 more.");
  });

  it("quotes a path with a backtick or a control character as one code span", () => {
    const path = "src/we`ird\u0007.ts";
    const report = run({ ...caseInput("warn-no-test"), diff: { text: `${oneLineAdded(path)}\n` }, repoFiles: [path] });
    expect(exerciseOf(report)[0]?.text).toContain("`src/we'ird\uFFFD.ts`");
  });
});
