import ts from "typescript5";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { addsCodeLine, detectUnexercisedChanges, exerciseCandidates } from "../src/signals/exercise.js";
import { resolveRelativeModule } from "../src/signals/mockTargets.js";
import { indexTouchedTestFiles } from "../src/signals/testPairs.js";
import { fixture } from "./helpers.js";

// A8 step 1: the rule's parts, below check(). The candidates come from fixtures/exercise/pass-not-checked; the
// resolution and evidence cases are small diffs written here, each with the head text of its one test file.

const none = () => false;

const HUNK = ["@@ -1,0 +2 @@", "+export const b = 2;"];

/** A modified entry that adds line 2. */
const modified = (path: string) => [
  `diff --git a/${path} b/${path}`,
  "index 1111111..2222222 100644",
  `--- a/${path}`,
  `+++ b/${path}`,
  ...HUNK,
];

/** An added file of one line. */
const added = (path: string) =>
  [`diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..2222222", "--- /dev/null", `+++ b/${path}`]
    .concat(HUNK)
    .map((line) => line.replace("@@ -1,0 +2 @@", "@@ -0,0 +1 @@"));

/** A rename from `from` to `path`: without a hunk, or with one added line. */
const renamed = (from: string, path: string, edited: boolean) => {
  const head = [`diff --git a/${from} b/${path}`, `similarity index ${edited ? 90 : 100}%`];
  const names = [`rename from ${from}`, `rename to ${path}`];
  return edited ? [...head, ...names, `--- a/${from}`, `+++ b/${path}`, ...HUNK] : [...head, ...names];
};

const diffOf = (...entries: string[][]) => parseUnifiedDiff(`${entries.flat().join("\n")}\n`);

const testText = (specifier: string) =>
  `import { b } from "${specifier}";\nit("b", () => {\n  expect(b).toBe(2);\n});\n`;

const side = (files: Record<string, string>) => ({
  files: Object.entries(files).map(([path, text]) => ({ path, text })),
  dropped: [],
});

type Files = Record<string, string>;
const touchedFor = (diff: ReturnType<typeof diffOf>, head: Files, base: Files = {}) =>
  indexTouchedTestFiles(diff, { base: side(base), head: side(head) }, undefined);

describe("exerciseCandidates", () => {
  // Re-pinned for CORE-104 (R3.8): Python source files are asked too (scripts/build.py), unless `python` is false.
  it("keeps only JS/TS and Python source files with an added line that are not tests, declarations, config, generated, build output or excluded", () => {
    const diff = parseUnifiedDiff(fixture("exercise/pass-not-checked/change.diff"));
    expect(exerciseCandidates(diff, none)).toEqual(["scripts/build.py", "src/excluded.ts"]);
    expect(exerciseCandidates(diff, none, false)).toEqual(["src/excluded.ts"]);
    expect(exerciseCandidates(diff, (path) => path === "src/excluded.ts" || path === "scripts/build.py")).toEqual([]);
  });

  // CORE-481: an unattended fix picks its own file names, so none of them takes a file out.
  it("strict leaves out only deleted files, tests, declarations, dotfiles and test configs", () => {
    const diff = parseUnifiedDiff(fixture("exercise/pass-not-checked/change.diff"));
    expect(exerciseCandidates(diff, none, true, true)).toEqual([
      "dist/index.js",
      "scripts/build.py",
      "src/api.generated.ts",
      "src/app.min.js",
      "src/excluded.ts",
      "src/logo.ts",
      "src/new.ts",
      "src/trimmed.ts",
      "vendor/lib.js",
    ]);
    const quiet = parseUnifiedDiff(
      "diff --git a/src/__init__.py b/src/__init__.py\nnew file mode 100644\nindex 0000000..e69de29\ndiff --git a/run.py b/run.py\nold mode 100644\nnew mode 100755\n",
    );
    expect(quiet).toHaveLength(2);
    expect(exerciseCandidates(quiet, none, true, true)).toEqual([]);
  });
});

describe("addsCodeLine", () => {
  const adds = (line: string, keep = true) => {
    const text = `diff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n@@ -1,0 +2 @@\n+${line}\n`;
    const [file] = parseUnifiedDiff(text, { keepText: () => keep });
    if (file === undefined) throw new Error("no entry");
    return addsCodeLine(file);
  };

  it("a blank line or a comment is no code; without the kept text any added line counts", () => {
    for (const line of ["", "   ", "// x", "  # x", "/* x */", " * x"]) expect(adds(line), line).toBe(false);
    for (const line of ["x();", "  expect(1).toBe(1); // x", "});"]) expect(adds(line), line).toBe(true);
    expect(adds("// x", false)).toBe(true);
  });
});

describe("resolveRelativeModule", () => {
  const known = new Set(["src/a.ts", "src/a.js", "src/b.mts", "src/dir/index.tsx", "lib/c.cjs", "src/d.ts"]);
  const lookup = (candidate: string) => (known.has(candidate) ? candidate : undefined);
  const resolve = (from: string, specifier: string) => resolveRelativeModule(from, specifier, lookup);

  it("joins ./ and ../ to the test's directory and tries the path, its TypeScript twin, the extensions and /index", () => {
    expect(resolve("src/a.test.ts", "./a"), "TypeScript before JavaScript").toBe("src/a.ts");
    expect(resolve("src/a.test.ts", "./a.js"), "the path itself first").toBe("src/a.js");
    expect(resolve("src/a.test.ts", "./d.js"), "the .js spelling of a .ts file").toBe("src/d.ts");
    expect(resolve("src/a.test.ts", "./b.mjs"), "the .mjs spelling of a .mts file").toBe("src/b.mts");
    expect(resolve("test/x.test.ts", "../src/dir"), "a directory's index").toBe("src/dir/index.tsx");
    expect(resolve("lib/sub/c.test.js", "../c")).toBe("lib/c.cjs");
    expect(resolve("src/a.test.ts", "././/a"), "empty and dot segments").toBe("src/a.ts");
  });

  it("resolves bare, alias, absolute and root-escaping specifiers to nothing", () => {
    for (const specifier of ["a", "@/a", "~/a", "#a", "/src/a", "src/a", "../../a", "...", ".a", "..a"]) {
      expect(resolve("src/a.test.ts", specifier), specifier).toBeNull();
    }
    expect(resolve("a.test.ts", ".."), "`..` from the root climbs out of it").toBeNull();
    expect(resolve("src/a.test.ts", "../.."), "and so does `../..` one level down").toBeNull();
  });

  // CORE-470: `.` and `..` were not resolved, so a test that imports its directory's index with `from '.'` (honojs/hono)
  // or `from '..'` (TanStack/query) gave no evidence. Node and TypeScript read a specifier whose last segment is `.`,
  // `..` or empty as a directory: only its index, never a file named like the directory.
  it("resolves `.`, `..`, `./`, `../` and a specifier ending in `.`, `..` or `/` to the directory's index only", () => {
    const dirs = new Set(["src/dir/index.tsx", "src/index.js", "index.ts", "src/dir.ts", "src/cart/index.ts"]);
    const at = (from: string, specifier: string) =>
      resolveRelativeModule(from, specifier, (candidate) => (dirs.has(candidate) ? candidate : undefined));
    expect(at("src/dir/a.test.ts", "."), "`.` is the test's own directory").toBe("src/dir/index.tsx");
    expect(at("src/dir/a.test.ts", "./"), "and so is `./`").toBe("src/dir/index.tsx");
    expect(at("src/dir/sub/a.test.ts", ".."), "`..` is the parent directory").toBe("src/dir/index.tsx");
    expect(at("src/dir/sub/a.test.ts", "../"), "and so is `../`").toBe("src/dir/index.tsx");
    expect(at("src/dir/sub/x/a.test.ts", "../.."), "`../..` two levels up").toBe("src/dir/index.tsx");
    expect(at("src/dir/sub/a.test.ts", "./.."), "a last segment `..`").toBe("src/dir/index.tsx");
    expect(at("src/dir/a.test.ts", ".."), "src/index.js, by its own extension").toBe("src/index.js");
    expect(at("src/a.test.ts", ".."), "the repository root's index").toBe("index.ts");
    expect(at("a.test.ts", "."), "from a file at the root").toBe("index.ts");
    expect(at("src/x/a.test.ts", "../dir"), "control: a path with a name tries the file src/dir.ts first").toBe(
      "src/dir.ts",
    );
    expect(at("src/x/a.test.ts", "../dir/"), "a trailing `/` names the directory only").toBe("src/dir/index.tsx");
    expect(at("src/dir/sub/a.test.ts", "../../dir/."), "so does a last segment `.`").toBe("src/dir/index.tsx");
    expect(at("src/other/a.test.ts", "."), "a directory with no index resolves to nothing").toBeNull();
  });
});

// CORE-1615: a JavaScript extension names the TypeScript files TypeScript's own resolver tries for it, in its order. Each
// row is held against `ts.resolveModuleName` (moduleResolution bundler and nodenext) over every subset of the four files.
describe("resolveRelativeModule and TypeScript on a JavaScript extension", () => {
  const SOURCES = ["src/a.ts", "src/a.tsx", "src/a.mts", "src/a.cts"];
  const subsets = Array.from({ length: 2 ** SOURCES.length }, (_, bits) =>
    SOURCES.filter((_, i) => (bits & (1 << i)) !== 0),
  );
  const both: Array<[string, string | null, string | null]> = [
    // specifier, with all four files, without the first answer
    ["./a.js", "src/a.ts", "src/a.tsx"],
    ["./a.jsx", "src/a.tsx", "src/a.ts"],
    ["./a.mjs", "src/a.mts", null],
    ["./a.cjs", "src/a.cts", null],
  ];
  for (const [specifier, first, second] of both) {
    it(`${specifier} names ${first}, then ${second ?? "nothing"}, as TypeScript does`, () => {
      const resolveIn = (files: readonly string[]) =>
        resolveRelativeModule("src/a.test.ts", specifier, (path) => (files.includes(path) ? path : undefined));
      expect(resolveIn(SOURCES)).toBe(first);
      expect(resolveIn(SOURCES.filter((path) => path !== first))).toBe(second);
      for (const files of subsets) {
        const host = {
          fileExists: (path: string) => files.some((file) => path === `/${file}`),
          readFile: () => undefined,
          directoryExists: () => true,
        };
        for (const [module, moduleResolution] of [
          [ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler],
          [ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
        ] as const) {
          const options = { module, moduleResolution, jsx: ts.JsxEmit.Preserve };
          const found = ts.resolveModuleName(specifier, "/src/a.test.ts", options, host).resolvedModule;
          expect(resolveIn(files), files.join(" ")).toBe(found?.resolvedFileName.slice(1) ?? null);
        }
      }
    });
  }

  it("the path itself still comes first, and a .js specifier names no other JavaScript file", () => {
    const at = (specifier: string, ...files: string[]) =>
      resolveRelativeModule("src/a.test.ts", specifier, (path) => (files.includes(path) ? path : undefined));
    expect(at("./a.js", "src/a.js", "src/a.ts", "src/a.tsx")).toBe("src/a.js");
    expect(at("./a.js", "src/a.jsx", "src/a.mts", "src/a.js/index.ts")).toBeNull();
  });
});

describe("detectUnexercisedChanges", () => {
  it("resolves against the tracked files first: ./a names the unchanged a.ts, so the changed a.js is not exercised", () => {
    const diff = diffOf(modified("src/a.js"), added("src/a.test.ts"));
    const touched = touchedFor(diff, { "src/a.test.ts": testText("./a") });
    const tracked = ["src/a.js", "src/a.test.ts", "src/a.ts"];
    expect(detectUnexercisedChanges(diff, touched, tracked, none)).toEqual({ checked: 1, notExercised: ["src/a.js"] });
    // Without tracked files (git failed) the diff's own paths are known, and ./a names a.js.
    expect(detectUnexercisedChanges(diff, touched, [], none)).toEqual({ checked: 1, notExercised: [] });
  });

  it("counts a test file renamed with edits, and not one renamed without edits", () => {
    const base = { "src/old.test.ts": testText("./a") };
    const head = { "src/new.test.ts": testText("./a") };
    const tracked = ["src/a.ts", "src/new.test.ts"];
    const edited = diffOf(modified("src/a.ts"), renamed("src/old.test.ts", "src/new.test.ts", true));
    expect(detectUnexercisedChanges(edited, touchedFor(edited, head, base), tracked, none)).toEqual({
      checked: 1,
      notExercised: [],
    });
    const moved = diffOf(modified("src/a.ts"), renamed("src/old.test.ts", "src/new.test.ts", false));
    expect(detectUnexercisedChanges(moved, touchedFor(moved, head, base), tracked, none)).toEqual({
      checked: 1,
      notExercised: ["src/a.ts"],
    });
  });

  it("gives null when nothing is checked", () => {
    const diff = diffOf(modified("README.md"), added("src/a.test.ts"));
    expect(detectUnexercisedChanges(diff, touchedFor(diff, { "src/a.test.ts": testText("./a") }), [], none)).toBeNull();
  });
});
