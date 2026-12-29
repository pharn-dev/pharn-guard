import type { TestIndexResult as Result } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { measureGrowth } from "../../core/test/growth.js";

// indexPythonTests and MAX_TEST_SOURCE_FILE_BYTES are loaded inside each test body: these tests are written before
// indexPythonTests exists, so nothing the build adds may run while the file loads. The real interpreter runs; a
// missing python3 fails the test. Timing is asserted as growth (full size over quarter size, wall-clock
// samples from measureGrowth in core's growth.ts after a warm-up of each size: the work runs in a python3 child
// process, off this thread's CPU clock) and a loose 15 s wall-clock ceiling, never a fixed budget tuned on one machine.

const CEILING_MS = 15_000;
const MAX_RATIO = 8;
const SLOW = 300_000;

/** A valid Python test file of exactly `bytes` UTF-8 bytes: test functions, then a comment line to pad. */
function sizedTests(bytes: number): string {
  let text = "";
  for (let i = 0; ; i++) {
    const unit = `def test_${String(i).padStart(6, "0")}():\n    assert value(${i}) == ${i}  # check\n`;
    if (text.length + unit.length + 2 > bytes) break;
    text += unit;
  }
  const rest = bytes - text.length;
  return `${text}#${"x".repeat(rest - 2)}\n`;
}

const parens = (n: number) => `def test_deep():\n    x = ${"(".repeat(n)}1${")".repeat(n)}\n`;
const ifs = (n: number) =>
  `def test_deep():\n${Array.from({ length: n }, (_, k) => `${" ".repeat(k + 1)}if x:\n`).join("")}${" ".repeat(n + 1)}pass\n`;
const attributes = (n: number) => `def test_deep():\n    y = x${".a".repeat(n - 1)}\n`;
/** One value that is slow to read, bound to many targets at once: reading it for each of them was quadratic. */
const chained = (target: (i: number) => string, before: string) => (n: number) => {
  const targets = Array.from({ length: Math.floor(n / 60) }, (_, i) => target(i)).join("");
  return `${before}${targets}${"a or ".repeat(Math.floor(n / 10))}a\n`;
};
const TEST_A = "def test_a():\n    assert 1\n";
const named = (n: number) =>
  `${chained((i) => `n${i} = `, TEST_A)(n)}${Array.from({ length: Math.floor(n / 60) }, (_, i) => `test_a.__test__ = n${i}\n`).join("")}`;
const TEST_CLASS = "class TestA:\n    def test_a(self):\n        assert 1\n";
const boundBases = (n: number) =>
  `class B: pass\n${"B = 1\n".repeat(Math.floor(n / 12))}${Array.from({ length: Math.floor(n / 40) }, (_, i) => `class T${i}(B): pass\n`).join("")}${TEST_CLASS}`;
const repeat = (count: number, make: (i: number) => string) =>
  Array.from({ length: Math.floor(count) }, (_, i) => make(i)).join("");
const manyBases = (n: number) =>
  `class TestA(${repeat(n / 6, (i) => `b${i % 9}.c, `)}): pass\n${"TestA.__test__=0;del TestA.__test__\n".repeat(Math.floor(n / 70))}`;
const walruses = (n: number) =>
  `${TEST_A}x = ${"(test_a := ".repeat(80)}[${"1, ".repeat(Math.floor(n / 4))}]${")".repeat(80)}\n`;
const manyKeywords = (n: number) =>
  `class B(${repeat(n / 20, (i) => `k${i}=1, `)}): pass\n${repeat(n / 40, (i) => `class Test${i}(B): pass\n`)}`;
const chains = (n: number) => `${TEST_A}${repeat(n / 1000, () => `test_a = x${".b".repeat(490)}\n`)}`;
const longName = (n: number) =>
  `class Test${"x".repeat(Math.floor(n / 2))}:\n${repeat(n / 60, (i) => `    def test_${i}(self): pass\n`)}`;
const keptChains = (n: number) =>
  `${TEST_A}${repeat(20, () => `x = y${".b".repeat(490)}\n`)}${"test_a = x\n".repeat(Math.floor(n / 12))}`;
const runBases = (n: number) =>
  `class B(${repeat(n / 12, (i) => `b${i}.c, `)}):\n    def run(self, r): pass\n${repeat(n / 60, (i) => `class Test${i}(B): pass\n`)}`;
const markList = (n: number) =>
  `${TEST_A}test_a.pytestmark = ${"test_a.pytestmark = ".repeat(Math.floor(n / 60))}[${"m, ".repeat(Math.floor(n / 6))}]\n`;
const sameBase = (n: number) =>
  `class B: pass\n${"class B(B): pass\nclass TestA(B): pass\n".repeat(Math.floor(n / 40))}`;
const sameName = (n: number) =>
  `class B: pass\n${"class TestA(B): pass\n".repeat(Math.floor(n / 44))}${"TestA.__test__ = []\n".repeat(Math.floor(n / 42))}`;
const sharedCall = (n: number) =>
  `import unittest\nclass B(unittest.TestCase):\n def run(s, r): pass\n def __call__(s, *a): return super().__call__(*a)\n${"B.__call__=a.__call__\n".repeat(Math.floor(n / 44))}${repeat(n / 46, (i) => `class Test${i}(B):pass\n`)}`;
const nameChain = (n: number) => `class B: pass\n${repeat(n / 40, (i) => `if x: B = B\nclass Test${i}(B): pass\n`)}`;
const guessedBases = (n: number) =>
  `class G: pass\n${repeat(20, () => `if x:\n class G: pass\n${" class G(G): pass\n".repeat(18)}`)}class C(G): __test__ = 0\n${"class C(C, G): pass\n".repeat(18)}${"class Test(C): pass\n".repeat(Math.floor(n / 24))}`;
const reboundMark = (n: number) =>
  `from unittest import skip\n${TEST_A}${"skip = a.b\nskip(test_a)\n".repeat(Math.floor(n / 30))}`;
const constantsAbove = (n: number) =>
  `if x:\n${"    s = 1\n".repeat(Math.floor(n / 20))}${TEST_A}${"s(test_a)\n".repeat(Math.floor(n / 20))}`;
const longImport = (n: number) =>
  `${TEST_A}def f(): return vars\nfrom builtins import (${repeat(n / 8, (i) => `p${i}, `)})\n`;
const nots = (n: number) => `def test_deep():\n    y = ${"not ".repeat(n)}x\n`;

/**
 * Each input as a function of its full size, and that full size. "cap" is half the 524,288-byte cap (CORE-134: a
 * temporarily quadratic index still fails the limit of 8 at that size); a file of exactly the cap is still indexed
 * once, within the 15 s ceiling, as a control outside the growth measurement.
 */
const INPUTS: [label: string, make: (n: number) => string, full: number | "cap"][] = [
  ["a valid test file of 262,144 bytes, half the 524,288-byte cap,", sizedTests, "cap"],
  ["5000 nested parentheses", parens, 5000],
  ["1000 nested if blocks", ifs, 1000],
  ["an attribute chain of 100,000 parts", attributes, 100_000],
  ["a not chain of 50,000 operators", nots, 50_000],
  ["one long value for many `test_a.__test__` targets", chained(() => "test_a.__test__ = ", TEST_A), 120_000],
  ["one long value for many `__test__` targets", chained(() => "__test__ = ", TEST_A), 120_000],
  [
    "one long value for many `__init__` targets of a class",
    chained(() => "__init__ = ", "class TestA:\n    "),
    120_000,
  ],
  ["one long value for many names that `__test__` is then set to", named, 120_000],
  ["one long value for many `test_a` targets", chained(() => "test_a = ", TEST_A), 120_000],
  ["one long value for many `TestA.test_a` targets", chained(() => "TestA.test_a = ", TEST_CLASS), 120_000],
  ["a base bound many times below many classes", boundBases, 120_000],
  ["a class with many bases that later lines change", manyBases, 120_000],
  ["one value inside many walruses", walruses, 120_000],
  ["a class with many keywords below many classes", manyKeywords, 120_000],
  ["long attribute chains bound to a test", chains, 120_000],
  ["a long class name with many tests", longName, 120_000],
  ["a name bound to long chains and then to a test", keptChains, 120_000],
  ["a run in a class with many bases below many classes", runBases, 120_000],
  ["one long list of marks for many tests", markList, 120_000],
  ["many classes named as their base", sameBase, 120_000],
  ["many classes of one name and many lines that change it", sameName, 120_000],
  ["a `__call__` set many times on a base of many classes", sharedCall, 120_000],
  ["a base bound to itself under many conditions", nameChain, 120_000],
  ["one import of many names", longImport, 60_000],
  ["many classes below bases that may each be one of many", guessedBases, 120_000],
  ["a mark called many times by a name bound again each time", reboundMark, 120_000],
  ["a mark called many times below many constants of its name", constantsAbove, 120_000],
];

describe("indexPythonTests: growth from quarter to full size", () => {
  it.each(INPUTS)(
    "AC-11: %s grows by less than 8 times from a quarter of its size, each run within 15 s",
    async (label, make, size) => {
      const io = await import("../src/index.js");
      const core = await import("../../core/src/testSources.js");
      const cap = core.MAX_TEST_SOURCE_FILE_BYTES;
      expect(cap).toBe(524_288);
      const full = size === "cap" ? cap / 2 : size;
      const fullText = make(full);
      const quarterText = make(Math.floor(full / 4));
      expect(Buffer.byteLength(fullText)).toBeLessThanOrEqual(cap);
      if (size === "cap") expect(Buffer.byteLength(fullText)).toBe(cap / 2);

      const timed = async (text: string) => {
        const started = performance.now();
        const run = await io.indexPythonTests([{ path: "tests/test_growth.py", text }]);
        const elapsed = performance.now() - started;
        if (!run.available) throw new Error(`${label}: the run is unavailable: ${JSON.stringify(run)}`);
        expect(elapsed, `${label}: a run returns within 15 s`).toBeLessThan(CEILING_MS);
        return { elapsed, result: (run.files[0] as { result: Result }).result };
      };

      if (size === "cap") {
        const capText = make(cap);
        expect(Buffer.byteLength(capText)).toBe(cap);
        const atCap = await timed(capText);
        if (!atCap.result.parsed) throw new Error(`the 524,288-byte file was refused: ${JSON.stringify(atCap.result)}`);
        expect(atCap.result.tests.length).toBeGreaterThan(1000);
      }
      const warm = await timed(fullText);
      if (size === "cap") {
        if (!warm.result.parsed) throw new Error(`the 262,144-byte file was refused: ${JSON.stringify(warm.result)}`);
        expect(warm.result.tests.length).toBeGreaterThan(500);
      }
      const warmQuarter = await timed(quarterText);
      expect(typeof warmQuarter.result.parsed, `${label}: the quarter-size run gives an index or a refusal`).toBe(
        "boolean",
      );
      const growth = await measureGrowth(
        () => timed(quarterText),
        () => timed(fullText),
        { clock: "wall" },
      );
      expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(MAX_RATIO);
    },
    SLOW,
  );
});
