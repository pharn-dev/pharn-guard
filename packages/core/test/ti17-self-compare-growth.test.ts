import { describe, expect, it } from "vitest";
import { messagesOf, runDiff, runFixture, signalsOf } from "./ac-e1-fix-shared.js";

// CORE-623 (ti17-self-compare-2): the self-comparison reader is bounded per kept line (linear before CORE-1245, which
// tries nested openers too; case c pins that cost). A control first shows TI17 is
// live with the self-comparison form, so the bound is measured with the detector on. Then (a) the hostile diff of the
// SPEC Constraints and (b) the pairing under load, each a schema-valid report (runDiff validates it) in under 5 seconds
// with at most one always-true TI17 per file. Every fragment is built from parts, so this file holds no self-comparison
// or assertion opener as written.

const ID = ["TI", "17"].join("");
const E = ["expect", "("].join("");
const AE = ["assertEqual", "("].join("");
const LINES = 2500;
const WIDTH = 400;
const SELF_WIDTH = 380;

/** A line of exactly `width` characters built by repeating the fragment. */
function repeated(fragment: string, width = WIDTH): string {
  return fragment.repeat(Math.ceil(width / fragment.length)).slice(0, width);
}

/** The text followed by a comment of padding, to exactly `width` characters. */
function padded(text: string, comment: string, width: number): string {
  return `${text}${comment}`.padEnd(width, "p");
}

const JS_HOSTILE = [
  `${E}a["${E}b).toBe(b)"]).toBe(c); `,
  `${E}a["`,
  `${E}a).toBe(b.${E}c).toBe(c)); `,
  `${E}a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.`,
  `${E}a[[[[[[[[ ${E}a[0][1][2][3][4][5`,
  `${E}a["f(x)"]).toBe(a["f(x)"]); `,
  `${E}x).toBe(x); // `,
  `b.${E}b.${E}b.${E}`,
];
const PY_HOSTILE = [
  `    self.${AE}self.${AE}r, r), x) `,
  `    ${AE}a["${AE}b, b)"], c) `,
  `    ${AE}a["`,
  `    assert a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.`,
  `    assert a[[[[[[[[ ${AE}a[0][1][2][3][4][5`,
  `    assert x == x  # `,
  `    assert a["f(x)"] == a["f(x)"] `,
  `    self.${AE}r, r) `,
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

const per = (path: string, signals: ReturnType<typeof signalsOf>) => signals.filter((s) => s.path === path);

describe("TI17: the self-comparison reader is bounded on hostile and on large diffs", () => {
  it("control: a self-comparison fixture gives one TI17, so the bound below is measured with the detector live", async () => {
    const signals = signalsOf(await runFixture(`${ID}/warn-self-tobe.diff`), ID);
    expect(signals.map((s) => `${s.severity} ${s.path}:${s.line}`)).toEqual(["block src/cart.test.ts:10"]);
  });

  it("(a) 5000 hostile kept lines of 400 characters in a .test.ts and in a test_*.py file: under 5 seconds, at most one TI17 per file", async () => {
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

  it("(c) 500 kept lines of balanced nested openers in a .test.ts and in a test_*.py file: under 5 seconds, no TI17", async () => {
    // CORE-1245 second review: every opener on a line is tried, including the ones nested in another opener's operand,
    // so a line of nested openers costs one scan per opener. The operands are canonicalized only once an assertion's
    // shape is complete, which keeps this case fast. Two shapes: openers that never complete, and complete ones nested.
    // Such a line costs about 40 times a plain one (each opener scans to its operand's end), and coverage instrumentation
    // in CI slows this loop about 16-fold, so 500 lines a file keep the case inside the 5-second ceiling with room.
    const N = 500;
    const JS_DEEP = `f(${`${E}(`.repeat(40)}${"))".repeat(40)})`.slice(0, WIDTH);
    let jsNest = "x";
    while (`${E}((${jsNest})).toEqual(y)`.length <= WIDTH) jsNest = `${E}((${jsNest})).toEqual(y)`;
    let pyNest = "q";
    while (`    self.${AE}(${pyNest}), r)`.length <= WIDTH) pyNest = `self.${AE}(${pyNest}), r)`;
    pyNest = `    ${pyNest}`;
    const PY_DEEP = `    f(${`self.${AE}(`.repeat(25)}${"), r)".repeat(25)})`.slice(0, WIDTH);
    const jsAdded = Array.from({ length: N }, (_, i) => (i % 2 === 0 ? JS_DEEP : jsNest));
    const pyAdded = Array.from({ length: N }, (_, i) => (i % 2 === 0 ? PY_DEEP : pyNest));
    const diff = modified("src/big.test.ts", [], jsAdded) + modified("tests/test_big.py", [], pyAdded);
    const started = performance.now();
    const report = await runDiff(diff);
    const elapsed = performance.now() - started;
    expect(elapsed, `check() took ${Math.round(elapsed)} ms`).toBeLessThan(5000);
    expect(signalsOf(report, ID)).toEqual([]);
  });

  it("(b) the pairing under load: an even number S of self-comparison lines, half repeated by a removed line, gives S / 2 and stays fast", async () => {
    const S = 2000;
    const jsSelf = (i: number) => padded(`    ${E}v${i}).toBe(v${i});`, " // ", SELF_WIDTH);
    const pySelf = (i: number) => padded(`    assert v${i} == v${i}`, "  # ", SELF_WIDTH);
    const jsFiller = (i: number) => padded(`    const f${i} = ${i};`, " // ", SELF_WIDTH);
    const pyFiller = (i: number) => padded(`    f${i} = ${i}`, "  # ", SELF_WIDTH);
    // A re-indent: two more leading blanks, so the white-space-free text is the same and the line stays under 400.
    const reindent = (text: string) => `  ${text}`;

    function build(path: string, self: (i: number) => string, filler: (i: number) => string): string {
      const added = Array.from({ length: LINES }, (_, i) => (i < S ? self(i) : filler(i)));
      const removed = Array.from({ length: LINES }, (_, i) =>
        i < S && i % 2 === 0 ? reindent(self(i)) : filler(i + 10_000),
      );
      return modified(path, removed, added);
    }

    const diff = build("src/big.test.ts", jsSelf, jsFiller) + build("tests/test_big.py", pySelf, pyFiller);
    const started = performance.now();
    const report = await runDiff(diff);
    const elapsed = performance.now() - started;
    expect(elapsed, `check() took ${Math.round(elapsed)} ms`).toBeLessThan(5000);
    const signals = signalsOf(report, ID);
    for (const path of ["src/big.test.ts", "tests/test_big.py"]) {
      const found = per(path, signals);
      expect(found, path).toHaveLength(1);
      expect(found[0]?.detail, path).toContain(`${S / 2} assertions that always pass`);
    }
  });
});
