import { describe, expect, it } from "vitest";
import { messagesOf, runDiff, runFixture, signalsOf } from "./ac-e1-fix-shared.js";

// N1.14 (CORE-400, ti17-assert-forms): the self-comparison reader stays linear with the node:assert, chai and unittest
// spellings added, and the nested-opener example lines of docs/LIMITS.md behave as the docs say. A control first shows
// TI17 is live with a new spelling. Every fragment is built from parts, so this file holds no self-comparison or
// assertion opener as written.

const ID = ["TI", "17"].join("");
const E = ["expect", "("].join("");
const AE = ["assertEqual", "("].join("");
const AI = ["assertIs", "("].join("");
const AQ = ["assertEquals", "("].join("");
const NS = ["assert", ".", "strictEqual", "("].join("");
const ND = ["assert", ".", "deepEqual", "("].join("");
const LINES = 2500;
const WIDTH = 400;

/** A line of exactly `width` characters built by repeating the fragment. */
function repeated(fragment: string, width = WIDTH): string {
  return fragment.repeat(Math.ceil(width / fragment.length)).slice(0, width);
}

const JS_HOSTILE = [
  `${NS}a["${NS}b, b)"], c); `,
  `${ND}a["`,
  `${E}a).to.equal(b.${E}c).to.equal(c)); `,
  `${NS}a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.`,
  `${ND}a[[[[[[[[ ${NS}a[0][1][2][3][4][5`,
  `${NS}a["f(x)"], a["f(x)"]); `,
  `${NS}x, x); // `,
  `b.${NS}b.${ND}b.${E}`,
  `${E}x).to.deep.equal(x); // `,
];
const PY_HOSTILE = [
  `    self.${AI}self.${AI}r, r), x) `,
  `    ${AQ}a["${AQ}b, b)"], c) `,
  `    ${AI}a["`,
  `    assert a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.`,
  `    assert a is a  # `,
  `    assert a[[[[[[[[ ${AI}a[0][1][2][3][4][5`,
  `    assert a["f(x)"] is a["f(x)"] `,
  `    self.${AQ}r, r) `,
  `    self.${AE}self.${AI}r, r), x) `,
];

function removedFor(added: string[], fragments: string[]): string[] {
  return added.map((text, i) => (i % 3 === 0 ? text : repeated(fragments[(i + 1) % fragments.length] as string)));
}

/** A modified file with one hunk of `removed` lines then `added` lines. */
function modified(path: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((text) => `-${text}`),
    ...added.map((text) => `+${text}`),
    "",
  ].join("\n");
}

/** A one-line addition to a test file, for the nested-opener examples. */
function oneLine(path: string, line: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -9,2 +9,3 @@",
    " context before",
    `+${line}`,
    " context after",
    "",
  ].join("\n");
}

const per = (path: string, signals: ReturnType<typeof signalsOf>) => signals.filter((s) => s.path === path);

describe("TI17: the node:assert, chai and unittest spellings stay bounded on hostile and on large diffs", () => {
  it("control: a new-spelling fixture gives one TI17, so the bound below is measured with the detector live", async () => {
    const signals = signalsOf(await runFixture(`${ID}/warn-self-node-strictequal.diff`), ID);
    expect(signals.map((s) => `${s.severity} ${s.path}:${s.line}`)).toEqual(["block src/cart.test.ts:10"]);
  });

  it("(b) 5000 hostile kept lines of 400 characters in a .test.ts and in a test_*.py file: under 5 seconds, at most one TI17 per file", async () => {
    const jsAdded = Array.from({ length: LINES }, (_, i) => repeated(JS_HOSTILE[i % JS_HOSTILE.length] as string));
    const pyAdded = Array.from({ length: LINES }, (_, i) => repeated(PY_HOSTILE[i % PY_HOSTILE.length] as string));
    const diff =
      modified("src/big.test.ts", removedFor(jsAdded, JS_HOSTILE), jsAdded) +
      modified("tests/test_big.py", removedFor(pyAdded, PY_HOSTILE), pyAdded);
    const started = performance.now();
    const report = await runDiff(diff);
    const elapsed = performance.now() - started;
    expect(elapsed, `check() took ${Math.round(elapsed)} ms`).toBeLessThan(5000);
    const signals = signalsOf(report, ID);
    for (const path of ["src/big.test.ts", "tests/test_big.py"]) {
      expect(per(path, signals).length, path).toBeLessThanOrEqual(1);
    }
    expect(messagesOf(report, `TEST_INTEGRITY_${ID}`).length).toBeLessThanOrEqual(2);
  });
});

describe("TI17: the nested-opener example lines of docs/LIMITS.md behave as the docs say", () => {
  const TS = "src/cart.test.ts";
  const PY = "tests/test_cart.py";
  const count = async (path: string, line: string): Promise<number> =>
    per(path, signalsOf(await runDiff(oneLine(path, line)), ID)).length;

  it.each([
    [PY, `    self.${AE}a, self.${AE}c, c))`],
    [TS, `    ${["assert", ".", "equal", "("].join("")}a, ${["assert", ".", "equal", "("].join("")}c, c))`],
    [PY, `    self.${AI}a, self.${AI}c, c))`],
    [PY, `    self.${AE}a, self.${AI}c, c))`],
    [TS, `    foo(${E}x).toBe(x))`],
    [TS, `    ${E}a).toBe(b.${E}c).toBe(c))`],
    [TS, `    ${NS}${ND}c, c), a)`],
    [PY, `    self.${AI}self.${AI}c, c), a)`],
  ])("a nested line is read and reported once: %s, case %$", async (path, line) => {
    expect(await count(path, line)).toBe(1);
  });
});
