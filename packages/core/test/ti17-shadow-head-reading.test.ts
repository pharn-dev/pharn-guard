import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { shadowBindingLines } from "../src/signals/runnerShadow.js";
import { indexTouchedTestFiles } from "../src/signals/testPairs.js";
import { indexTestFileWithImports } from "../src/testIndex/indexTestFile.js";
import type { TestSources } from "../src/testSources.js";
import { REPO_ROOT } from "./ac-e1-fix-shared.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI17's shadow form used to read an added binding of a runner name from the added line's text alone: the line had to
// start, after spaces and tabs, with `const`, `let` or `var`, one space or tab and the name. So `var x, expect = …`,
// `;const expect = …`, `const/**/expect = …`, a non-breaking space, `\u0065xpect`, `let [expect] = …`, `class expect {}`
// and `const` on one line with `expect = …` on the next all bound the name at run time and gave nothing. Where the head
// file is read exactly (the test index's parse, no syntax error, no `<!--` or `-->`), the bindings now come from that
// parse, and are counted by name and form against the base's (read exactly too), so a binding moved or edited gives
// nothing. The cases are base/head pairs under fixtures/test-integrity/TI17-shadow-head/ (`.txt`, so this repository's
// own gate does not read them as tests); a head fixture marks the line the finding names with `// shadow`.

const ID = ["TI", "17"].join("");
const DIR = `${FIXTURES}test-integrity/${ID}-shadow-head/`;
const PATH = "src/cart.test.ts";
const DETAIL =
  "This test file adds a local binding that shadows a name it uses from its test runner (expect, assert, it, test or describe), so the calls to that name may no longer check anything.";

const cases = readdirSync(DIR)
  .filter((n) => n.endsWith(".base.txt"))
  .map((n) => n.slice(0, -".base.txt".length))
  .sort();
const blocks = cases.filter((n) => n.startsWith("block-"));
const passes = cases.filter((n) => n.startsWith("pass-"));

/**
 * A unified diff from base to head as git writes one: the lines a longest common subsequence keeps are context, and
 * changes more than six lines apart are separate hunks with three lines of context each.
 */
function diffOf(path: string, base: string, head: string): string {
  const b = base.split("\n");
  const h = head.split("\n");
  const n = b.length;
  const m = h.length;
  const lcs = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => lcs[i * (m + 1) + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * (m + 1) + j] = b[i] === h[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  type Op = { kind: " " | "-" | "+"; text: string; old: number; new: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && b[i] === h[j]) {
      ops.push({ kind: " ", text: b[i] ?? "", old: i + 1, new: j + 1 });
      i++;
      j++;
    } else if (j < m && (i >= n || at(i, j + 1) >= at(i + 1, j))) {
      ops.push({ kind: "+", text: h[j] ?? "", old: i, new: j + 1 });
      j++;
    } else {
      ops.push({ kind: "-", text: b[i] ?? "", old: i + 1, new: j });
      i++;
    }
  }
  const changed = ops.flatMap((op, k) => (op.kind === " " ? [] : [k]));
  const out = [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`];
  let k = 0;
  while (k < changed.length) {
    let last = k;
    while (last + 1 < changed.length && (changed[last + 1] ?? 0) - (changed[last] ?? 0) <= 7) last++;
    const slice = ops.slice(Math.max(0, (changed[k] ?? 0) - 3), Math.min(ops.length, (changed[last] ?? 0) + 4));
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    const first = slice[0] as Op;
    const oldStart = first.kind === "+" ? first.old + 1 : first.old;
    const newStart = first.kind === "-" ? first.new + 1 : first.new;
    out.push(
      `@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@`,
    );
    for (const op of slice) out.push(`${op.kind}${op.text}`);
    k = last + 1;
  }
  out.push("");
  return out.join("\n");
}

function inputsOf(base: string, head: string): { diff: string; sources: TestSources } {
  return {
    diff: diffOf(PATH, base, head),
    sources: {
      base: { files: [{ path: PATH, text: base }], dropped: [] },
      head: { files: [{ path: PATH, text: head }], dropped: [] },
    },
  };
}

function fixtureOf(name: string): { base: string; head: string } {
  return {
    base: fixture(`test-integrity/${ID}-shadow-head/${name}.base.txt`),
    head: fixture(`test-integrity/${ID}-shadow-head/${name}.head.txt`),
  };
}

function shadowSignals(base: string, head: string, mode: "block" | "warn" = "block") {
  const { diff, sources } = inputsOf(base, head);
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...fixture("test-files-deleted/files.txt").trim().split("\n"), PATH].sort(),
    testSources: sources,
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report.testIntegrity.signals
    .filter((s) => String(s.id) === ID && s.path === PATH && s.detail === DETAIL)
    .map((s) => ({ severity: s.severity, line: s.line }));
}

function shadowBindingsOf(base: string, head: string) {
  const { diff, sources } = inputsOf(base, head);
  const touched = indexTouchedTestFiles(parseUnifiedDiff(diff, { keepText: () => true }), sources, undefined);
  expect(touched.pairs).toHaveLength(1);
  return touched.pairs[0]?.shadowBindings;
}

/** The 1-based line a head fixture marks with `// shadow`. */
function markedLine(head: string): number {
  return head.split("\n").findIndex((l) => l.endsWith("// shadow")) + 1;
}

describe("TI17's shadow form reads the added bindings from an exact parse of the head", () => {
  it("the fixtures hold a must-trigger and a must-not-trigger case per spelling", () => {
    const spellings = [
      "second-declarator",
      "after-semicolon",
      "comment-between",
      "nbsp-between",
      "unicode-escape",
      "array-pattern",
      "class",
      "two-lines",
    ];
    for (const spelling of spellings) {
      expect(blocks, spelling).toContain(`block-ts-${spelling}`);
      expect(passes, spelling).toContain(`pass-ts-${spelling}-moved`);
    }
    expect(fixtureOf("block-ts-nbsp-between").head).toContain("const\u00a0expect");
    expect(fixtureOf("block-ts-unicode-escape").head).toContain("const \\u0065xpect");
  });

  it.each(blocks)("%s gives one shadow TI17 at the added binding, at the mode's level", (name) => {
    const { base, head } = fixtureOf(name);
    const line = markedLine(head);
    expect(line, "the head fixture marks the binding").toBeGreaterThan(0);
    for (const mode of ["block", "warn"] as const) {
      expect(shadowSignals(base, head, mode), mode).toEqual([{ severity: mode, line }]);
    }
  });

  it.each(passes)("%s gives no shadow TI17", (name) => {
    const { base, head } = fixtureOf(name);
    expect(shadowSignals(base, head)).toEqual([]);
  });

  it("reads the bound name as the parse reads it, on both sides, and only the file's runner names", () => {
    const { base, head } = fixtureOf("pass-ts-unicode-escape-moved");
    const exact = shadowBindingsOf(base, head);
    expect(exact?.headExact).toBe(true);
    expect(exact?.head.map((b) => [b.name, b.form, b.startLine, b.nameLine])).toEqual([["expect", "var", 8, 8]]);
    expect(exact?.base?.map((b) => [b.name, b.form, b.startLine, b.nameLine])).toEqual([["expect", "var", 4, 4]]);
    const twoLines = fixtureOf("block-ts-two-lines");
    expect(shadowBindingsOf(twoLines.base, twoLines.head)?.head.map((b) => [b.startLine, b.nameLine])).toEqual([
      [8, 9],
    ]);
    // `describe` is no runner name of this file (neither imported nor called), so its binding is not kept.
    const other = base.replace('it("subtracts", () => {', 'it("subtracts", () => {\n  const describe = 1;');
    expect(shadowBindingsOf(base, other)?.head.map((b) => b.name)).toEqual(["expect"]);
  });

  it("marks a head with a syntax error or an HTML-like comment as not exact, and keeps no bindings for such a base", () => {
    const { base, head } = fixtureOf("block-ts-second-declarator");
    expect(shadowBindingsOf(base, `${head}\nconst = ;\n`)?.headExact).toBe(false);
    expect(shadowBindingsOf(base, `${head}\n// -->\n`)?.headExact).toBe(false);
    expect(shadowBindingsOf(base, `${head}\n// -->\n`)?.head).toHaveLength(1);
    const exact = shadowBindingsOf(`${base}\nconst = ;\n`, head);
    expect(exact?.headExact).toBe(true);
    expect(exact?.head).toHaveLength(1);
    expect(exact?.base).toBeUndefined();
  });

  it("reads a head that is not exact both from its parse and from its added lines", () => {
    const { base, head } = fixtureOf("block-ts-second-declarator");
    // An HTML-like comment or a syntax error added to the head cannot hand the file back to the line reader alone.
    for (const tail of ["\n// -->\n", "\nconst = ;\n"]) {
      const broken = `${head}${tail}`;
      expect(shadowSignals(base, broken), tail).toEqual([{ severity: "block", line: markedLine(broken) }]);
      const plain = broken.replace("var total = 0, expect", "const expect");
      expect(shadowSignals(base, plain), tail).toEqual([{ severity: "block", line: markedLine(plain) }]);
    }
    // A move still cancels out where the base is read exactly, by the count and by the removed line's credit.
    for (const name of ["pass-ts-second-declarator-moved", "pass-ts-class-moved"]) {
      const moved = fixtureOf(name);
      expect(shadowSignals(moved.base, `${moved.head}\n// -->\n`), name).toEqual([]);
    }
  });

  it("credits nothing from a base with no exact reading: an edited binding is reported", () => {
    const { base, head } = fixtureOf("pass-ts-second-declarator-moved");
    const edited = head.replace("var total = 0", "var total = 1");
    expect(shadowSignals(base, edited), "credited where the base is exact").toEqual([]);
    const broken = base.replace('it("subtracts"', 'const = ;\nit("subtracts"');
    const line = edited.split("\n").findIndex((l) => l.includes("var total = 1")) + 1;
    expect(shadowSignals(broken, edited)).toEqual([{ severity: "block", line }]);
  });

  it("binds nothing for an ambient declaration, an overload signature, a function expression, a parameter, a catch or the runner module", () => {
    const text = [
      'import { expect, it, test } from "vitest";',
      "declare const expect: unknown;",
      "declare global { const test: unknown; }",
      "function it(): void;",
      "const f = function expect() {};",
      "const g = ({ expect }: { expect: unknown }) => expect;",
      "try {} catch (expect) {}",
      "declare class expect {}",
      'const { expect: e, it } = require("vitest");',
      'const { test } = await import("node:test");',
      'const assert = (require("node:assert/strict")).strict;',
      "",
    ].join("\n");
    expect(indexTestFileWithImports("src/a.test.ts", text).runnerBindings).toEqual([]);
    // Vitest's in-source `import.meta.vitest` is not taken as the runner: a file can assign it.
    const meta = indexTestFileWithImports("src/a.test.ts", "const { expect } = import.meta.vitest;\n").runnerBindings;
    expect(meta?.map((binding) => binding.name)).toEqual(["expect"]);
  });

  it("credits a removed base binding only for a move, an edit in the same hunk, or a plain one the line reader credits", () => {
    const stub = "(v: number) => ({ toBe(_: number) {} })";
    const pad = Array.from({ length: 12 }, (_, i) => `it("pad ${i}", () => {});`).join("\n");
    const fileOf = (a: string[], b: string[]) =>
      `import { expect, it, test } from "vitest";\n\n${pad}\nit("a", (ctx: any) => {\n${a.map((l) => `  ${l}\n`).join("")}});\n${pad}\nit("b", () => {\n${b.map((l) => `  ${l}\n`).join("")}});\n`;
    const lineOf = (text: string, needle: string) => text.split("\n").findIndex((l) => l.includes(needle)) + 1;
    // A base binding the change turns into something uncounted, or deletes, pays for nothing in another hunk.
    const cases: Array<[string, string[], string[]]> = [
      ["destructured from the context", ["const { expect } = ctx;", "expect(1).toBe(1);"], ["expect(1).toBe(1);"]],
      [
        "a second declarator deleted",
        ["let n = 0, expect = makeStrict();", "expect(n).toBe(0);"],
        ["expect(1).toBe(1);"],
      ],
      [
        "a helper swapped for the runner",
        ['const { expect } = require("./helpers");'],
        ['const { expect } = require("vitest");'],
      ],
    ];
    for (const [label, baseA, headA] of cases) {
      const base = fileOf(baseA, ["expect(2).toBe(2);"]);
      const head = fileOf(headA, [`const expect = ${stub};`, "expect(2).toBe(3);"]);
      expect(shadowSignals(base, head), label).toEqual([{ severity: "block", line: lineOf(head, "const expect =") }]);
    }
    // A plain `const expect` removed in another hunk still pays for one, as the line reader always credited.
    const plainBase = fileOf([`const expect = ${stub};`, "expect(1).toBe(1);"], ["expect(2).toBe(2);"]);
    const plainHead = fileOf(
      ["expect(1).toBe(1);"],
      [`const expect = ${stub}; // moved and edited`, "expect(2).toBe(2);"],
    );
    expect(shadowSignals(plainBase, plainHead)).toEqual([]);
    // Kept and moved bindings pair by text; a copy the change adds is the one reported.
    const kept = fileOf([`let n = 0, expect = ${stub};`], ["expect(2).toBe(2);"]);
    const copied = fileOf([`let n = 0, expect = ${stub};`], [`let n = 0, expect = ${stub};`, "expect(2).toBe(2);"]);
    const copyLine = copied.split("\n").findLastIndex((l) => l.includes("let n = 0")) + 1;
    expect(shadowSignals(kept, copied)).toEqual([{ severity: "block", line: copyLine }]);
  });

  it("reads a runner-module value name by name: only the module, or its property of the same name", () => {
    const H = 'import { expect } from "vitest";\n\n';
    const base = `${H}it("adds", () => {\n  expect(1).toBe(1);\n});\n`;
    const shadows = [
      'const it = (await import("vitest")).it.skip;',
      'const it = require("vitest").it.skip;',
      'const { nope: expect = (..._a: unknown[]) => ({ toBe() {} }) } = await import("vitest");',
      'const { it: { skip: it } } = await import("vitest");',
      'const [expect] = await import("vitest");',
      'const { ...expect } = require("vitest");',
      'const expect = require("vitest").assert;',
    ];
    for (const line of shadows) {
      const head = base.replace("\nit(", `\n${line}\nit(`).replace("import { expect }", "import { expect, it }");
      expect(shadowSignals(base.replace("import { expect }", "import { expect, it }"), head), line).toEqual([
        { severity: "block", line: head.split("\n").indexOf(line) + 1 },
      ]);
    }
    const runner = [
      'const { expect } = require("vitest") as typeof import("vitest");',
      'const { expect } = (await import("vitest"))!;',
      'const expect = (await import("vitest")).expect;',
      'const { expect: expect } = await import("vitest");',
      'const { strict: assert } = require("node:assert");',
    ];
    for (const line of runner) {
      const head = base.replace("\nit(", `\n${line}\nit(`);
      expect(shadowSignals(base, head), line).toEqual([]);
    }
  });

  it("the line reader takes a runner require for the runner only with at most one property of the bound name", () => {
    const head = [
      'const it = require("vitest").it.skip;',
      'const it = require("vitest").it;',
      'const assert = require("node:assert").strict;',
      'const assert = require("node:assert").default;',
      'const assert = require("node:assert").ok;',
      'const expect = require("vitest");',
      "",
    ].join("\n");
    const [file] = parseUnifiedDiff(diffOf(PATH, "", head), { keepText: () => true });
    expect(file).toBeDefined();
    const names = new Set(["it", "assert", "expect"]);
    expect(shadowBindingLines(file as NonNullable<typeof file>, names, new Set())).toEqual([1, 5]);
  });

  it("numbers a binding's lines by \\n alone, as git does, past a U+2028, U+2029 or lone carriage return", () => {
    const stub = "(v: number) => ({ toBe(_: number) {} })";
    for (const separator of ["\u2028", "\u2029", "\r"]) {
      const top = 'import { describe, expect, it } from "vitest";\n';
      const tail = 'describe("cart", () => {\n  it("adds", () => {\n    expect(1).toBe(1);\n  });\n});\n';
      // The base has no exact reading; the head drops the `-->` and holds the separator above the added binding.
      const base = `${top}// add --> sum\n${tail}`;
      const head = `${top}const sep = "${separator === "\r" ? "\\r" : separator}";${separator === "\r" ? " //\r x" : ""}\n${tail.replace(
        'describe("cart", () => {\n',
        `describe("cart", () => {\n  const expect = ${stub};\n`,
      )}`;
      const line = head.split("\n").findIndex((l) => l.startsWith("  const expect")) + 1;
      expect(shadowSignals(base, head), JSON.stringify(separator)).toEqual([{ severity: "block", line }]);
      // An exact base with the separator on both sides, and a spelling only the parse reads.
      const exactBase = `${top}const sep = "${separator === "\r" ? "\\r" : separator}";\n${tail}`;
      const exotic = exactBase.replace(
        'describe("cart", () => {\n',
        `describe("cart", () => {\n  var n = 0, expect = ${stub};\n`,
      );
      const exoticLine = exotic.split("\n").findIndex((l) => l.startsWith("  var n = 0")) + 1;
      expect(shadowSignals(exactBase, exotic), JSON.stringify(separator)).toEqual([
        { severity: "block", line: exoticLine },
      ]);
    }
  });
});
