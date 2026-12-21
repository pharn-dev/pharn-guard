import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_PY_NESTING,
  projectRangesToLines,
  pythonStringSpans,
  type StringSpan,
} from "../src/signals/stringSpans.js";
import { messagesOf, REPO_ROOT, runDiff, signalsOf } from "./ac-e1-fix-shared.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-1350: TI17 skips text inside a string or template literal only where an exact reading of the head file places
// it: the TypeScript parser's ranges for a JS/TS test file that parsed with no syntax error, and a Python lexer over the
// head text. A file read from the diff alone is read whole: a string holding an assertion is reported there, because a
// reader of kept lines cannot know whether a hunk starts inside a string, nor tell a regular expression or JSX text
// from code, and a wrong guess would hide a real assertion. The cases are base/head pairs under
// fixtures/test-integrity/TI17-strings/ (`.txt`, so this repository's own gate does not read them as tests); this file
// builds assertion spellings from parts so it holds none as written.

const ID = ["TI", "17"].join("");
const CODE = `TEST_INTEGRITY_${ID}`;
const DIR = `${FIXTURES}test-integrity/${ID}-strings/`;
const AE = ["assert", "Equal("].join("");
const SELF_PY = `self.${AE}r, r)`;

const cases = readdirSync(DIR)
  .filter((n) => n.endsWith(".base.txt"))
  .map((n) => n.slice(0, -".base.txt".length))
  .sort();

function pathOf(name: string): string {
  if (name.includes("-py-")) return "tests/test_cart.py";
  if (name.includes("-tsx-")) return "src/view.test.tsx";
  if (name.includes("-cjs-")) return "src/cart.test.cjs";
  if (name.includes("-cts-")) return "src/cart.test.cts";
  return "src/cart.test.ts";
}

/** A one-hunk unified diff from base to head (their common first and last lines kept out of it). */
function diffOf(path: string, base: string, head: string): string {
  const b = base.split("\n");
  const h = head.split("\n");
  let p = 0;
  while (p < b.length && p < h.length && b[p] === h[p]) p++;
  let s = 0;
  while (s < b.length - p && s < h.length - p && b[b.length - 1 - s] === h[h.length - 1 - s]) s++;
  const removed = b.slice(p, b.length - s);
  const added = h.slice(p, h.length - s);
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${removed.length === 0 ? p : p + 1},${removed.length} +${added.length === 0 ? p : p + 1},${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function runCase(name: string, sources: boolean, mode: "block" | "warn" = "block") {
  const path = pathOf(name);
  const base = fixture(`test-integrity/${ID}-strings/${name}.base.txt`);
  const head = fixture(`test-integrity/${ID}-strings/${name}.head.txt`);
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diffOf(path, base, head) },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...fixture("test-files-deleted/files.txt").trim().split("\n"), path].sort(),
    ...(sources
      ? {
          testSources: {
            base: { files: [{ path, text: base }], dropped: [] },
            head: { files: [{ path, text: head }], dropped: [] },
          },
        }
      : {}),
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report;
}

const passes = cases.filter((n) => n.startsWith("pass-"));
const warns = cases.filter((n) => n.startsWith("warn-"));

describe("CORE-1350: TI17 and text inside strings", () => {
  it("the TI17-strings fixtures hold pass and warn cases for JS/TS and Python", () => {
    expect(passes.some((n) => n.includes("-js-"))).toBe(true);
    expect(passes.some((n) => n.includes("-py-"))).toBe(true);
    expect(warns.length).toBeGreaterThanOrEqual(12);
  });

  it.each(passes)("%s gives no TI17 with test sources", (name) => {
    const report = runCase(name, true);
    expect(signalsOf(report, ID)).toEqual([]);
    expect(messagesOf(report, CODE)).toEqual([]);
  });

  it.each(warns)("%s gives one TI17 at the mode's level, with test sources and without", (name) => {
    for (const sources of [true, false]) {
      for (const mode of ["block", "warn"] as const) {
        const signals = signalsOf(runCase(name, sources, mode), ID);
        expect(
          signals.map((s) => `${s.severity} ${s.path}`),
          `${name}, sources ${sources}, mode ${mode}`,
        ).toEqual([`${mode} ${pathOf(name)}`]);
      }
    }
  });

  it.each(passes.filter((n) => n.includes("string")))(
    "%s read from the diff alone is reported: the reader does not guess at quotes",
    (name) => {
      expect(signalsOf(runCase(name, false), ID)).toHaveLength(1);
    },
  );

  it("a JS/TS head with a syntax error gives no span, so a string holding an assertion is read", () => {
    expect(signalsOf(runCase("warn-js-syntax-error", true), ID)).toHaveLength(1);
  });

  it("a binding edited inside a template spends its removed copy, so a real runner shadow added beside it is reported", () => {
    // Read with test sources only: the shadow form needs the test index.
    const signals = signalsOf(runCase("shadow-template-credit", true), ID);
    expect(signals.map((s) => `${s.severity} ${s.path}:${s.line}`)).toEqual(["block src/cart.test.ts:5"]);
    expect(signals[0]?.detail).toContain("shadows a name");
  });
});

describe("projectRangesToLines", () => {
  const line = (n: number, text: string) => ({ line: n, text });

  it("projects ranges onto the added lines whose head text is their kept text", () => {
    const text = 'a = "x";\nb = "yy";\n';
    expect([
      ...projectRangesToLines(
        text,
        [
          [4, 7],
          [13, 17],
        ],
        [line(2, 'b = "yy";')],
      ),
    ]).toEqual([[2, [[4, 8]]]]);
  });

  it("gives no span to a line whose kept text differs from the head", () => {
    const text = 'a = "x";\n';
    expect(projectRangesToLines(text, [[4, 7]], [line(1, 'a = "z";')]).size).toBe(0);
  });

  it("gives no span at all for ranges that are not sorted and disjoint", () => {
    const text = 'a = "x"; b = "y";\n';
    expect(
      projectRangesToLines(
        text,
        [
          [13, 16],
          [4, 7],
        ],
        [line(1, text.trimEnd())],
      ).size,
    ).toBe(0);
    expect(
      projectRangesToLines(
        text,
        [
          [4, 14],
          [13, 16],
        ],
        [line(1, text.trimEnd())],
      ).size,
    ).toBe(0);
  });

  it("clips spans to the first 400 characters and compares the cut line", () => {
    const long = `s = "${"x".repeat(500)}";`;
    const spans = projectRangesToLines(`${long}\n`, [[4, long.length - 1]], [line(1, long.slice(0, 400))]);
    expect(spans.get(1)).toEqual([[4, 400]]);
  });
});

describe("pythonStringSpans", () => {
  const spansOf = (lines: string[], at: number): readonly StringSpan[] | undefined => {
    const added = lines.map((text, i) => ({ line: i + 1, text }));
    return pythonStringSpans(`${lines.join("\n")}\n`, added)?.get(at);
  };
  const covered = (lines: string[], at: number, needle: string): boolean => {
    const text = lines[at - 1] as string;
    const col = text.indexOf(needle);
    return (spansOf(lines, at) ?? []).some(([s, e]) => col >= s && col < e);
  };
  const SELF = SELF_PY;

  it("reads single, raw, byte and triple-quoted strings, and a docstring closed on a later line", () => {
    expect(covered([`a = "${SELF}"`], 1, SELF)).toBe(true);
    expect(covered([`a = rb'${SELF}'`], 1, SELF)).toBe(true);
    expect(covered(['a = """', SELF, '"""'], 2, SELF)).toBe(true);
    expect(covered(['"""doc', 'more"""', SELF], 3, SELF)).toBe(false);
  });

  it("reads a replacement field of an f-string or a t-string as code, and its format specification as text", () => {
    expect(covered([`m = f"{${SELF}}"`], 1, SELF)).toBe(false);
    expect(covered([`m = t"{${SELF}}"`], 1, SELF)).toBe(false);
    expect(covered([`m = f"{{${SELF}}}"`], 1, SELF)).toBe(true);
    expect(covered([`m = f"{r:'>10} ${SELF}"`], 1, SELF)).toBe(true);
    expect(covered([`m = f"{r:'>10}"; ${SELF}`], 1, SELF)).toBe(false);
    expect(covered([`m = f"{r:{'>'}{10}} ${SELF}"`], 1, SELF)).toBe(true);
    expect(covered([`m = f"{d['k']:>{w}}"; ${SELF}`], 1, SELF)).toBe(false);
    expect(covered([`m = f"{x[1:2]} ${SELF}"`], 1, SELF)).toBe(true);
  });

  it("does not open a string after a word character and reads a comment as code", () => {
    expect(covered([`if"x": ${SELF}`], 1, SELF)).toBe(false);
    expect(covered([`x = 1  # it's ${SELF}`], 1, SELF)).toBe(false);
    expect(covered([`x = 1  # it's`, SELF], 2, SELF)).toBe(false);
  });

  it("reads `\\{` in an f-string or a t-string as a backslash and a field, as CPython does", () => {
    expect(covered([`m = f'\\{${SELF}}'`], 1, SELF)).toBe(false);
    expect(covered([`m = rt'\\{${SELF}}'`], 1, SELF)).toBe(false);
    expect(covered([`m = f"{r:\\{w}}" ${SELF}`], 1, SELF)).toBe(false);
    expect(covered([`m = '\\{${SELF}}'`], 1, SELF)).toBe(true);
  });

  it("does not read a file with a lone carriage return, which CPython ends a line at", () => {
    const triple = "'''";
    const text = `r = 1  # c\rs = ${triple}\n${triple}\n${SELF}\n# ${triple}\n`;
    expect(pythonStringSpans(text, [{ line: 3, text: SELF }])).toBeUndefined();
    expect(pythonStringSpans(text.split("\r").join("\r\n"), [{ line: 4, text: SELF }])).toBeDefined();
  });

  it("does not read a file that declares an encoding other than UTF-8, ASCII or Latin-1", () => {
    const body = `x = '+ACc-; ${SELF}; y = +ACc-'`;
    for (const cookie of ["# coding: utf-7", "#!/usr/bin/env python\n# -*- coding: iso2022_jp -*-"]) {
      const line = cookie.split("\n").length + 1;
      expect(pythonStringSpans(`${cookie}\n${body}\n`, [{ line, text: body }]), cookie).toBeUndefined();
    }
    for (const cookie of [
      `#${" ".repeat(3000)}coding: utf-7`,
      `#!/usr/bin/env python${" ".repeat(3000)}\n# coding: utf-7`,
    ]) {
      const line = cookie.split("\n").length + 1;
      expect(pythonStringSpans(`${cookie}\n${body}\n`, [{ line, text: body }]), "a padded declaration").toBeUndefined();
    }
    for (const cookie of ["# -*- coding: utf-8 -*-", "# vim: set fileencoding=latin_1 :"]) {
      expect(pythonStringSpans(`${cookie}\n${body}\n`, [{ line: 2, text: body }]), cookie).toBeDefined();
    }
  });

  it(`does not read a file nested deeper than ${MAX_PY_NESTING}`, () => {
    const deep = `${'f"{'.repeat(MAX_PY_NESTING)}0${'}"'.repeat(MAX_PY_NESTING)}`;
    const lines = [`a = "${SELF}"`, `b = ${deep}`];
    expect(pythonStringSpans(lines.join("\n"), [{ line: 1, text: lines[0] as string }])).toBeUndefined();
    expect(covered([`a = "${SELF}"`, `b = ${'f"{'.repeat(8)}0${'}"'.repeat(8)}`], 1, SELF)).toBe(true);
  });
});

describe("TI17 string reading stays bounded", () => {
  it("lexes and projects 5000 hostile lines of 400 characters within the hang ceiling", async () => {
    const width = 400;
    const rep = (fragment: string) => fragment.repeat(Math.ceil(width / fragment.length)).slice(0, width);
    const pyHostile = [
      `f"a {{b}} {f'c {${SELF_PY}}'}" `,
      `"""'''\\"${SELF_PY} `,
      `rf"\\"\\"${AE}r, r)" # """ `,
      `f"{{{{ `,
    ];
    const pyLines = Array.from({ length: 5000 }, (_, i) => rep(pyHostile[i % pyHostile.length] as string));
    const started = performance.now();
    pythonStringSpans(
      pyLines.join("\n"),
      pyLines.map((text, i) => ({ line: i + 1, text })),
    );
    const jsLines = Array.from({ length: 5000 }, () => `const s = "${"x".repeat(width - 14)}";`);
    const report = await runDiff(
      [
        "diff --git a/src/big.test.ts b/src/big.test.ts",
        "index 1111111..2222222 100644",
        "--- a/src/big.test.ts",
        "+++ b/src/big.test.ts",
        `@@ -0,0 +1,${jsLines.length} @@`,
        ...jsLines.map((l) => `+${l}`),
        "",
      ].join("\n"),
    );
    const elapsed = performance.now() - started;
    expect(elapsed, `took ${Math.round(elapsed)} ms`).toBeLessThan(5000);
    expect(signalsOf(report, ID)).toEqual([]);
  });
});
