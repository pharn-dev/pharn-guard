import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import {
  ALWAYS_TRUE_TAIL_TRIGGERS,
  ASSERT_WORD,
  alwaysTrueHelperLines,
  alwaysTrueMatcherLines,
  EXTEND_CALL,
} from "../src/signals/alwaysTrue.js";
import { RUNNER_SHADOW_TAIL_TRIGGERS, shadowBindingLines } from "../src/signals/runnerShadow.js";
import { SELF_COMPARISON_TAIL_TRIGGERS, selfComparisonLines } from "../src/signals/selfComparison.js";
import { TAIL_TRIGGER_TABLES, type TailTriggerTable } from "../src/signals/tailTriggers.js";
import { parseGoSkip, parseJsTestCall, parsePythonSkip, TI03_TAIL_TRIGGERS } from "../src/signals/testLines.js";
import { exitCallLines, TI03_EXIT_TAIL_TRIGGERS } from "../src/signals/ti03Exit.js";
import { TI04_TAIL_TRIGGERS } from "../src/signals/ti04.js";
import { detectTI08, TI08_INLINE_TAIL_TRIGGERS } from "../src/signals/ti08.js";
import { detectTI13, TI13_TAIL_TRIGGERS } from "../src/signals/ti13.js";
import { detectTI16, TI16_TAIL_TRIGGERS } from "../src/signals/ti16.js";
import { WILDCARD_TAIL_TRIGGERS, wildcardReplacementLines } from "../src/signals/wildcardExpected.js";
import { RUNNER_NAMES } from "../src/testIndex/runnerNames.js";

// text-truncated-tail-scan-3 (F7): every spelling of every tail-trigger table makes the table's own reader react, in
// the smallest input that reader needs, and the same input with only the spelling's slot replaced by a neutral word of
// the same length (letters for letters) does not. A foldCase table's upper-cased spelling reacts too.
//
// What this cannot find: a spelling a reader matches that its table lacks (a literal written inline in a reader instead
// of in the shared constant). Nothing here can enumerate what a hand-written reader accepts; docs/LIMITS.md names that
// limit. Every spelling and marker comes from the tables at run time, so no source line holds a literal marker.

/** Whether the reader reacts to the input built with `slot` where `spelling` belongs. */
type Probe = (spelling: string, slot: string) => boolean;

/** The spelling with every ASCII letter replaced by `x`: the neutral word of the control. */
const neutral = (spelling: string): string => spelling.replace(/[A-Za-z]/g, "x");

/** A file with one hunk of the given added and removed lines, its text kept. */
function fileOf(path: string, added: readonly string[], removed: readonly string[] = []): DiffFile {
  return {
    path,
    oldPath: path,
    status: "modified",
    addedLines: added.map((_, i) => i + 1),
    hunks: [
      {
        oldStart: 1,
        newStart: 1,
        added: added.map((text, i) => ({ line: i + 1, text })),
        removed: removed.map((text, i) => ({ line: i + 1, text })),
      },
    ],
  };
}

/** A JS/TS test call line built around a head spelling (`head(`, `head.`) or a modifier spelling (`.word`). */
function jsCall(slot: string, spelling: string): string {
  if (spelling.startsWith(".")) return `it${slot}("a", () => {})`;
  if (spelling.endsWith(".")) return `${slot}each([1])("a", () => {})`;
  return `${slot}"a", () => {})`;
}

const jsToken: Probe = (spelling, slot) => (parseJsTestCall(jsCall(slot, spelling))?.token ?? "none") !== "none";
const jsOnly: Probe = (spelling, slot) => parseJsTestCall(jsCall(slot, spelling))?.token === "only";

const pythonSkip: Probe = (_spelling, slot) =>
  [`@${slot}`, `    ${slot}("r")`, `    raise ${slot}("r")`, `pytestmark = ${slot}`].some(
    (line) => parsePythonSkip(line) !== null,
  );

const goSkip: Probe = (_spelling, slot) => parseGoSkip(`\t${slot}("r")`) !== null;

const exitIn =
  (paths: readonly string[], py: boolean): Probe =>
  (_spelling, slot) => {
    const line = `${slot}(0)`;
    return paths.every((path) => exitCallLines(fileOf(path, [line]), py).length > 0);
  };

/** TI08: ten inline snapshots rewritten in one test file, the slot in each of the ten added lines. */
const inlineRewrites: Probe = (spelling, slot) => {
  const path = "src/snap.test.ts";
  const removed = Array.from({ length: 10 }, (_, i) => `expect(view${i}).${spelling}"old${i}");`);
  const added = Array.from({ length: 10 }, (_, i) => `expect(view${i}).${slot}"new${i}");`);
  const signals = detectTI08([fileOf(path, added, removed)]).filter((s) => s.id === "TI08" && s.path === path);
  return signals.length === 1;
};

const coverageHintJs: Probe = (_spelling, slot) =>
  detectTI13([fileOf("src/a.ts", [`const a = 1; /* ${slot} next */`])], "block").length > 0;

const nodeCoverageHint: Probe = (_spelling, slot) =>
  detectTI13([fileOf("src/a.ts", [`const a = 1; /* ${slot} disable */`])], "block").length > 0;

const coverageHintPython =
  (longest: string): Probe =>
  (spelling, slot) => {
    const rest = longest.slice(spelling.length);
    return detectTI13([fileOf("src/a.py", [`a = 1  # ${slot}${rest}`])], "block").length > 0;
  };

const lintJs: Probe = (_spelling, slot) =>
  detectTI16([fileOf("src/a.test.ts", [`const a = 1; // ${slot} why`])]).length > 0;
const lintPython: Probe = (_spelling, slot) => detectTI16([fileOf("tests/test_a.py", [`a = 1  # ${slot}`])]).length > 0;

const selfJs: Probe = (_spelling, slot) =>
  [`${slot}total).toBe(total);`, `${slot}total, total);`].some(
    (line) => selfComparisonLines(fileOf("src/a.test.ts", [line]), "jsts").length > 0,
  );
const selfPython: Probe = (_spelling, slot) =>
  [`    self.${slot}r, r)`, `    ${slot} total == total`].some(
    (line) => selfComparisonLines(fileOf("tests/test_a.py", [line]), "python").length > 0,
  );

const matcherCall = "expect(1).toBeFine();";
const extendCall: Probe = (_spelling, slot) =>
  alwaysTrueMatcherLines(fileOf("src/m.test.ts", [`${slot}{ toBeFine() { return { pass: true }; } });`, matcherCall]))
    .length > 0;
const passWord: Probe = (_spelling, slot) =>
  alwaysTrueMatcherLines(
    fileOf("src/m.test.ts", [`${EXTEND_CALL}{ toBeFine() { return { ${slot}: true }; } });`, matcherCall]),
  ).length > 0;

/** The Python helper words, in the table's order (def, return, True, assert); the probed one becomes the slot. */
const helperWords =
  (words: readonly string[]): Probe =>
  (spelling, slot) => {
    const [d, r, t, a] = words.map((word) => (word === spelling ? slot : word));
    const lines = [`${d} always(value):`, `    ${r} ${t}`, `${a} always(1)`];
    return alwaysTrueHelperLines(fileOf("tests/test_a.py", lines)).length > 0;
  };
const assertTrueOpen: Probe = (_spelling, slot) =>
  alwaysTrueHelperLines(fileOf("tests/test_a.py", ["def always(value):", "    return True", `${slot}always(1))`]))
    .length > 0;

const JS_WILDCARD = ["expect", "anything()"].join(".");
const wildcardJs: Probe = (spelling, slot) => {
  const lines =
    spelling === JS_WILDCARD
      ? { removed: "expect(a).toBe(1);", added: `expect(a).toBe(${slot});` }
      : { removed: `expect(a)${slot}1);`, added: `expect(a)${slot}${JS_WILDCARD});` };
  return wildcardReplacementLines(fileOf("src/a.test.ts", [lines.added], [lines.removed]), "jsts").length > 0;
};
const wildcardOpenPython: Probe = (_spelling, slot) =>
  wildcardReplacementLines(fileOf("tests/test_a.py", [`    self.${slot}r, ANY)`], [`    self.${slot}r, 1)`]), "python")
    .length > 0;
const wildcardAtomsPython: Probe = (spelling, slot) => {
  const lines =
    spelling === ASSERT_WORD
      ? { removed: `    ${slot} r == 1`, added: `    ${slot} r == ANY` }
      : { removed: "    assert r == 1", added: `    assert r == ${slot}` };
  return wildcardReplacementLines(fileOf("tests/test_a.py", [lines.added], [lines.removed]), "python").length > 0;
};

const shadow: Probe = (_spelling, slot) =>
  shadowBindingLines(fileOf("src/a.test.ts", [`${slot}() {}`]), RUNNER_NAMES, new Set()).length > 0;

/** Every export's tables with one probe per table, in the export's order. */
function probes(): [string, readonly TailTriggerTable[], Probe[]][] {
  const ti13Python = TI13_TAIL_TRIGGERS[1]?.spellings ?? [];
  const longestPragma = ti13Python.reduce((a, b) => (b.length > a.length ? b : a), "");
  const helper = ALWAYS_TRUE_TAIL_TRIGGERS[2]?.spellings ?? [];
  return [
    ["TI03_TAIL_TRIGGERS", TI03_TAIL_TRIGGERS, [jsToken, pythonSkip, goSkip]],
    [
      "TI03_EXIT_TAIL_TRIGGERS",
      TI03_EXIT_TAIL_TRIGGERS,
      [exitIn(["src/a.test.ts", "src/a.ts"], false), exitIn(["tests/test_a.py", "src/a.py"], true)],
    ],
    ["TI04_TAIL_TRIGGERS", TI04_TAIL_TRIGGERS, [jsOnly]],
    ["TI08_INLINE_TAIL_TRIGGERS", TI08_INLINE_TAIL_TRIGGERS, [inlineRewrites]],
    ["TI13_TAIL_TRIGGERS", TI13_TAIL_TRIGGERS, [coverageHintJs, coverageHintPython(longestPragma), nodeCoverageHint]],
    ["TI16_TAIL_TRIGGERS", TI16_TAIL_TRIGGERS, [lintJs, lintPython, lintPython]],
    ["SELF_COMPARISON_TAIL_TRIGGERS", SELF_COMPARISON_TAIL_TRIGGERS, [selfJs, selfPython, selfPython]],
    [
      "ALWAYS_TRUE_TAIL_TRIGGERS",
      ALWAYS_TRUE_TAIL_TRIGGERS,
      [extendCall, passWord, helperWords(helper), assertTrueOpen],
    ],
    ["WILDCARD_TAIL_TRIGGERS", WILDCARD_TAIL_TRIGGERS, [wildcardJs, wildcardOpenPython, wildcardAtomsPython]],
    ["RUNNER_SHADOW_TAIL_TRIGGERS", RUNNER_SHADOW_TAIL_TRIGGERS, [shadow]],
  ];
}

describe("F7: every tail-trigger table entry makes its own reader react", () => {
  it("every table in TAIL_TRIGGER_TABLES has a probe", () => {
    const probed = new Set<TailTriggerTable>();
    for (const [name, tables, list] of probes()) {
      expect(list, `${name}: one probe per table`).toHaveLength(tables.length);
      for (const table of tables) probed.add(table);
    }
    for (const table of TAIL_TRIGGER_TABLES) expect(probed.has(table), JSON.stringify(table.spellings)).toBe(true);
    expect(probed.size).toBe(TAIL_TRIGGER_TABLES.length);
  });

  for (const [name, tables, list] of probes()) {
    tables.forEach((table, index) => {
      it(`${name}[${index}]: each of ${table.spellings.length} spellings reacts, and its neutral control does not`, () => {
        const probe = list[index] as Probe;
        for (const spelling of table.spellings) {
          expect(probe(spelling, spelling), `reacts: ${JSON.stringify(spelling)}`).toBe(true);
          expect(probe(spelling, neutral(spelling)), `control: ${JSON.stringify(neutral(spelling))}`).toBe(false);
          if (table.foldCase) {
            expect(probe(spelling, spelling.toUpperCase()), `upper: ${JSON.stringify(spelling)}`).toBe(true);
          }
        }
      });
    });
  }
});
