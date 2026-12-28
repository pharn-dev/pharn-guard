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
function diffOf(path: string, base: string, head: string, context = 3): string {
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
    while (last + 1 < changed.length && (changed[last + 1] ?? 0) - (changed[last] ?? 0) <= 2 * context + 1) last++;
    const slice = ops.slice(
      Math.max(0, (changed[k] ?? 0) - context),
      Math.min(ops.length, (changed[last] ?? 0) + context + 1),
    );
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

function inputsOf(base: string, head: string, context = 3): { diff: string; sources: TestSources } {
  return {
    diff: diffOf(PATH, base, head, context),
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

function shadowSignals(base: string, head: string, mode: "block" | "warn" = "block", context = 3) {
  const { diff, sources } = inputsOf(base, head, context);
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
    const { base, head } = fixtureOf("pass-ts-edited-second-declarator");
    expect(shadowSignals(base, head), "edited in place, credited where the base is exact").toEqual([]);
    const broken = base.replace('it("adds"', 'const = ;\nit("adds"');
    const brokenHead = head.replace('it("adds"', 'const = ;\nit("adds"');
    const line = brokenHead.split("\n").findIndex((l) => l.includes("var total = 1")) + 1;
    expect(shadowSignals(broken, brokenHead)).toEqual([{ severity: "block", line }]);
    // Moved into another test and edited on the way: no longer the same binding in place.
    const moved = fixtureOf("pass-ts-second-declarator-moved");
    const movedEdited = moved.head.replace("var total = 0", "var total = 1");
    const movedLine = movedEdited.split("\n").findIndex((l) => l.includes("var total = 1")) + 1;
    expect(shadowSignals(moved.base, movedEdited)).toEqual([{ severity: "block", line: movedLine }]);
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

  it("takes a top-level const that is exactly Vitest's own test extended with fixtures for the runner (CORE-1647)", () => {
    const named = 'import { expect, test as base } from "vitest";';
    const bindingsOf = (text: string) =>
      indexTestFileWithImports("src/a.test.ts", `${text}\n`).runnerBindings?.map((binding) => binding.name);
    const runner = [
      `${named}\nconst test = base.extend({ n: 1 });`,
      `${named}\nconst test = base.extend<{ n: number }>({ n: 1 });`,
      `${named}\nconst test = (base.extend({ n: 1 }) as typeof base)!;`,
      `${named}\nexport const test = base.extend("n", 1);`,
      `${named}\nconst n = 1, test = base.extend({ n });`,
      `${named}\nconst it = base.extend({ n: 1 });`,
      'import { it as base } from "vitest";\nconst test = base.extend({ n: 1 });',
      'import { test } from "vitest";\nconst it = test.extend({ n: 1 });',
      // An import is hoisted, so it may stand below the binding.
      `const test = base.extend({ n: 1 });\n${named}`,
      // A name bound inside a function is another name.
      `${named}\nconst test = base.extend({ n: 1 });\nconst f = (base: number) => { var g = base; { const base = g; } };`,
      `${named}\nfunction f() { var base = 1; }\nconst test = base.extend({ n: 1 });`,
    ];
    for (const text of runner) expect(bindingsOf(text), text).toEqual([]);

    const shadows: Array<[string, string]> = [
      [`${named}\nconst test = base.skip;`, "test"],
      [`${named}\nconst test = base.extend({ n: 1 }).skip;`, "test"],
      [`${named}\nconst test = base.skip.extend({ n: 1 });`, "test"],
      [`${named}\nconst test = base.extend({ a: 1 }).extend({ b: 2 });`, "test"],
      [`${named}\nconst test = base.extend;`, "test"],
      [`${named}\nconst test = base.extend({ n: 1 }) || stub;`, "test"],
      [`${named}\nconst test = base?.extend({ n: 1 });`, "test"],
      [`${named}\nconst test = base.extend?.({ n: 1 });`, "test"],
      [`${named}\nconst test = base["extend"]({ n: 1 });`, "test"],
      [`${named}\nconst test = (...a: unknown[]) => base.extend({ n: 1 });`, "test"],
      [`${named}\nconst { test } = base.extend({ n: 1 });`, "test"],
      [`${named}\nlet test = base.extend({ n: 1 });`, "test"],
      [`${named}\nvar test = base.extend({ n: 1 });`, "test"],
      [`${named}\ndescribe("a", () => {\n  const test = base.extend({ n: 1 });\n});`, "test"],
      [`${named}\n{\n  const test = base.extend({ n: 1 });\n}`, "test"],
      [`${named}\nconst expect = base.extend({ n: 1 });`, "expect"],
      [`${named}\nconst describe = base.extend({ n: 1 });`, "describe"],
      ['import { expect as base } from "vitest";\nconst test = base.extend({ n: 1 });', "test"],
      ['import { describe as base } from "vitest";\nconst test = base.extend({ n: 1 });', "test"],
      ['import { test as base } from "./fixtures";\nconst test = base.extend({ n: 1 });', "test"],
      ['import { test as base } from "node:test";\nconst test = base.extend({ n: 1 });', "test"],
      ['import type { test as base } from "vitest";\nconst test = base.extend({ n: 1 });', "test"],
      ['import { type test as base } from "vitest";\nconst test = base.extend({ n: 1 });', "test"],
      ['import base from "vitest";\nconst test = base.extend({ n: 1 });', "test"],
      ['import * as v from "vitest";\nconst test = v.test.extend({ n: 1 });', "test"],
      ["const test = base.extend({ n: 1 });", "test"],
    ];
    for (const [text, name] of shadows) expect(bindingsOf(text), text).toEqual([name]);
    // Only the declarator that extends is the runner, not the ones after it in the list.
    expect(bindingsOf(`${named}\nconst test = base.extend({ n: 1 }), expect = stub;`)).toEqual(["expect"]);
  });

  it("takes no extended test for the runner where the file declares the imported name again (CORE-1647)", () => {
    // Vitest runs such a TypeScript file and calls the local declaration, not its own `test`.
    const named = 'import { expect, it, test as base } from "vitest";';
    const again = [
      "const base = fake;",
      "let base = fake;",
      "var base = fake;",
      "if (on) { var base = fake; }",
      "for (var base of fakes) {}",
      "const { base } = fakes;",
      "const { a: [base] } = fakes;",
      "function base() {}",
      "class base {}",
      "enum base { extend }",
      "namespace base { export const extend = fake; }",
      'import base = require("./fake");',
      'import { base } from "./fake";',
      'import base from "./fake";',
      'import * as base from "./fake";',
    ];
    for (const line of again) {
      for (const text of [
        `${named}\n${line}\nconst test = base.extend({ n: 1 });\n`,
        `${named}\nconst test = base.extend({ n: 1 });\n${line}\n`,
      ]) {
        const names = indexTestFileWithImports("src/a.test.ts", text).runnerBindings?.map((binding) => binding.name);
        expect(names, text).toEqual(["test"]);
      }
    }
  });

  it("still reports an extended test in a head that is not read exactly, from its added line (CORE-1647)", () => {
    const { base, head } = fixtureOf("pass-ts-vitest-extend");
    for (const tail of ["\n// -->\n", "\nconst = ;\n"]) {
      const line = head.split("\n").findIndex((l) => l.startsWith("const test = base.extend")) + 1;
      expect(shadowSignals(base, `${head}${tail}`), tail).toEqual([{ severity: "block", line }]);
    }
  });

  it("lets an extended test of the merge base pay for no shadow the change adds (CORE-1647)", () => {
    const base = [
      'import { expect, test as base } from "vitest";',
      "const test = base.extend({ n: 1 });",
      'test("adds", () => {',
      "  expect(1).toBe(1);",
      "});",
      "",
    ].join("\n");
    const back = base.replace("test as base", "test").replace("const test = base.extend({ n: 1 });\n", "");
    expect(shadowSignals(base, back), "back to the plain runner").toEqual([]);
    const head = back.replace('test("adds"', 'const run = () => {\n  const test = stub;\n};\ntest("adds"');
    const line = head.split("\n").findIndex((l) => l.includes("const test = stub")) + 1;
    expect(shadowSignals(base, head)).toEqual([{ severity: "block", line }]);
  });

  it("the line reader takes a runner require for the runner only where the module or one property is that runner", () => {
    const head = [
      'const it = require("vitest").it.skip;',
      'const it = require("vitest").it;',
      'const assert = require("node:assert").strict;',
      'const assert = require("node:assert").default;',
      'const assert = require("node:assert").ok;',
      'const expect = require("vitest");',
      'const assert = require("node:test");',
      'const test = require("node:test");',
      'const test = require("node:test").default;',
      'const assert = require("node:test").default;',
      "",
    ].join("\n");
    const [file] = parseUnifiedDiff(diffOf(PATH, "", head), { keepText: () => true });
    expect(file).toBeDefined();
    const names = new Set(["it", "assert", "expect", "test"]);
    expect(shadowBindingLines(file as NonNullable<typeof file>, names, new Set())).toEqual([1, 5, 6, 7, 10]);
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

  it("credits a removed binding in the same hunk only for the same keyword, pattern path and enclosing tests", () => {
    // The Action's diff has no context (`--unified=0 --inter-hunk-context=0`): a hunk is one run of changed lines.
    const stub = "(v: number) => ({ toBe(_: number) {} })";
    const base = [
      'import { expect, it } from "vitest";',
      'it("a", async (ctx: any) => {',
      "  const { expect } = ctx;",
      "  expect(1).toBe(1);",
      "});",
      'it("b", () => {',
      "  expect(2).toBe(2);",
      "});",
      "",
    ].join("\n");
    const moved = [
      'import { expect, it } from "vitest";',
      'it("a", async ({ expect }: any) => {',
      "  expect(1).toBe(1); // a",
      "}); // a",
      'it("b", () => { // b',
      `  const expect = ${stub};`,
      "  expect(2).toBe(3);",
      "}); // b",
      "",
    ].join("\n");
    const { diff } = inputsOf(base, moved, 0);
    expect(diff.match(/^@@/gm), "one hunk").toHaveLength(1);
    expect(shadowSignals(base, moved, "block", 0)).toEqual([{ severity: "block", line: 6 }]);
    // The same binding edited in place, in the same test and the same pattern, is credited.
    const edited = base.replace("const { expect } = ctx;", "const { expect } = ctx as any;");
    expect(shadowSignals(base, edited, "block", 0)).toEqual([]);
    // Another keyword or another place in the pattern is not the same binding.
    for (const other of ["let { expect } = ctx;", "const { e: { expect } } = ctx;", "const [expect] = ctx;"]) {
      expect(shadowSignals(base, base.replace("const { expect } = ctx;", other), "block", 0), other).toEqual([
        { severity: "block", line: 3 },
      ]);
    }
  });

  it("stays linear on one line of many declarators edited in place", () => {
    const count = 40000;
    const line = (value: number) => `var ${Array.from({ length: count }, () => `expect = ${value}`).join(", ")};`;
    const base = `import { expect, it } from "vitest";\nit("a", () => {\n  ${line(0)}\n});\n`;
    const head = base.replace(line(0), line(1));
    const started = performance.now();
    expect(shadowSignals(base, head, "block", 0)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(30000);
  }, 120000);

  it("credits an edit in place only inside the same function at the base, however the two scopes are named", () => {
    const stub = "(v: number) => ({ toBe(_: number) {} })";
    const top = ['import { describe, expect, it } from "vitest";', "const strictExpect = expect;"];
    // Two scopes the old scope labels could not tell apart: same callee with a non-literal title, same literal title,
    // or anonymous functions that are no call arguments.
    const scopes: Array<[string, string[], string, string, string]> = [
      [
        "describe(Cart.name) and describe(Order.name)",
        ["class Cart {}", "class Order {}"],
        "describe(Cart.name, () => {",
        "describe(Order.name, () => {",
        "});",
      ],
      [
        "template titles",
        ['const A = "a";', 'const B = "b";'],
        "describe(`${A}`, () => {",
        "describe(`${B}`, () => {",
        "});",
      ],
      ['two sibling it("works")', [], 'it("works", () => {', 'it("works", () => {', "});"],
      ["anonymous functions", [], "const suiteA = () => {", "const suiteB = () => {", "};"],
    ];
    for (const [label, extra, first, second, close] of scopes) {
      const base = [
        ...top,
        ...extra,
        first,
        "  let n = 0, expect = strictExpect;",
        "  expect(n).toBe(0);",
        close,
        second,
        "  expect(2).toBe(2);",
        close,
        "",
      ].join("\n");
      const head = [
        ...top,
        ...extra,
        first,
        "  let n = 0;",
        "  expect(n).toBe(0); // a",
        `${close} // a`,
        `${second} // b`,
        `  let expect = ${stub};`,
        "  expect(2).toBe(3);",
        `${close} // b`,
        "",
      ].join("\n");
      expect(inputsOf(base, head, 0).diff.match(/^@@/gm), `${label}: one hunk`).toHaveLength(1);
      const line = head.split("\n").findIndex((l) => l.startsWith("  let expect")) + 1;
      expect(shadowSignals(base, head, "block", 0), label).toEqual([{ severity: "block", line }]);
      // The same binding edited where it stands, its function's first line untouched, is credited.
      const edited = base.replace("let n = 0, expect", "let n = 1, expect");
      expect(shadowSignals(base, edited, "block", 0), `${label}: in place`).toEqual([]);
    }
  });

  it("finds a binding's function past a comment added above it", () => {
    const base = [
      'import { describe, expect } from "vitest";',
      "const strictExpect = expect;",
      'describe("a", () => {',
      "  let n = 0, expect = strictExpect;",
      "  expect(n).toBe(0);",
      "});",
      "",
    ].join("\n");
    const head = base
      .replace('describe("a"', '// note\ndescribe("a"')
      .replace("let n = 0, expect", "let n = 1, expect");
    expect(shadowSignals(base, head, "block", 0)).toEqual([]);
    expect(shadowSignals(base, head)).toEqual([]);
  });
});
