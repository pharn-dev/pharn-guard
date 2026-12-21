import type { DiffFile } from "../diff/unified.js";
import { tokenText } from "../testIndex/filteredTable.js";
import type { TestBlock, TestFilter } from "../testIndex/types.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { type PythonSkipLine, parseJsTestCall, parsePythonSkip } from "./testLines.js";
import type { TestMatch } from "./testMatch.js";
import { languageOf, type TouchedTests } from "./testPairs.js";
import type { Ti03Aliases } from "./ti03Aliases.js";

/**
 * A TI03 category: `existing` and `body-existing` (an unconditional `ctx.skip()` or `this.skip()` at the top of the
 * body of a test that existed, N1.12) take the mode as their severity; `conditional`, `module` (a Python module-level
 * skip, CORE-53), `cannot-place` and `adds` are `warn`. So are, in every mode, `body-adds` (the in-body skip in a test
 * no removed line opens) and `exit` (an added exit call in a test or test setup file).
 */
export type Ti03Category =
  | "existing"
  | "conditional"
  | "module"
  | "cannot-place"
  | "adds"
  | "body-existing"
  | "body-adds"
  | "exit";

/** One TI03 finding before its severity and fixed sentence are given: the head path, a line and a category. */
export interface Ti03Finding {
  path: string;
  line: number;
  category: Ti03Category;
}

/** How a test is skipped, ordered so the stronger state is the larger number. */
type SkipState = 0 | 1 | 2;
const NONE: SkipState = 0;
const CONDITIONAL: SkipState = 1;
const UNCONDITIONAL: SkipState = 2;

const stronger = (a: SkipState, b: SkipState): SkipState => (a > b ? a : b);
const contains = (outer: TestBlock, inner: TestBlock) => outer.line <= inner.line && inner.endLine <= outer.endLine;

/** One side of one test file as the pair pass reads it. */
interface FileView {
  python: boolean;
  /** The text split into lines, or null without text. */
  lines: readonly string[] | null;
  /** The describe blocks (JS/TS `describe`, Python test classes), by line and then by end line from the last. */
  groups: readonly TestBlock[];
  /** The index of the innermost group that holds each group, or -1. */
  parent: Int32Array;
  /** Each group's effective state: its own, or that of the group holding it when that is stronger. */
  groupState: SkipState[];
  /** The side's same-file `const` aliases a JS/TS opening line is read through; undefined for Python and for none. */
  aliases: ReadonlyMap<string, string> | undefined;
}

/**
 * A JS/TS `skipIf(true)` or `runIf(false)` (unconditional), `skipIf(false)` or `runIf(true)` (no skip), else null. The
 * line is read through the side's `const` aliases (`d(true)("a", ...)` under `const d = it.skipIf`).
 */
function jsConstant(text: string | undefined, aliases: ReadonlyMap<string, string> | undefined): SkipState | null {
  if (text === undefined) return null;
  const parsed = parseJsTestCall(text, aliases);
  if (parsed === null || parsed.kind !== "call") return null;
  if (parsed.token === "skipIf") {
    return parsed.condition === "true" ? UNCONDITIONAL : parsed.condition === "false" ? NONE : null;
  }
  if (parsed.token === "runIf") {
    return parsed.condition === "false" ? UNCONDITIONAL : parsed.condition === "true" ? NONE : null;
  }
  return null;
}

/** A block's own skip state: the stronger of its modifiers' state and what else switches it off. */
function ownState(block: TestBlock, view: Pick<FileView, "python" | "lines" | "aliases">): SkipState {
  return stronger(modifierState(block, view), switchOffState(block));
}

/**
 * CORE-52: what the test index says switches a block off besides its modifiers. An empty `.each([])` or `.for([])`
 * table declares no test, like a literal skip; a guard (an `if`, or a function nothing in the file calls by name, between
 * the block and its owner) is conditional.
 */
function switchOffState(block: TestBlock): SkipState {
  if (block.emptyTable === true) return UNCONDITIONAL;
  return block.guarded === undefined ? NONE : CONDITIONAL;
}

/**
 * A block's skip state from its modifiers: `skip`, `todo` and `fails` are unconditional, `skipIf` and `runIf`
 * conditional. A JS/TS constant condition on the block's opening line decides it (the block records no condition, so
 * the line is read from the source text); in a Python file `fails` with `skipIf` (a conditional xfail) is conditional,
 * and no Python condition is read as a constant.
 */
function modifierState(block: TestBlock, view: Pick<FileView, "python" | "lines" | "aliases">): SkipState {
  const modifiers = block.modifiers;
  if (modifiers.includes("skip") || modifiers.includes("todo")) return UNCONDITIONAL;
  if (modifiers.includes("fails") && !(view.python && modifiers.includes("skipIf"))) return UNCONDITIONAL;
  if (!modifiers.includes("skipIf") && !modifiers.includes("runIf")) return NONE;
  if (view.python) return CONDITIONAL;
  return jsConstant(view.lines?.[block.line - 1], view.aliases) ?? CONDITIONAL;
}

function viewOf(
  path: string,
  groups: readonly TestBlock[],
  text: string | undefined,
  jsAliases: ReadonlyMap<string, string> | undefined,
): FileView {
  const python = languageOf(path) === "py";
  const aliases = python ? undefined : jsAliases;
  const lines = text === undefined ? null : text.split(/\r\n|\r|\n/);
  const sorted = [...groups].sort((a, b) => a.line - b.line || b.endLine - a.endLine);
  const parent = new Int32Array(sorted.length).fill(-1);
  const groupState: SkipState[] = [];
  const open: number[] = [];
  sorted.forEach((group, index) => {
    while (open.length > 0 && !contains(sorted[open[open.length - 1] as number] as TestBlock, group)) open.pop();
    const up = open.length > 0 ? (open[open.length - 1] as number) : -1;
    parent[index] = up;
    groupState[index] = stronger(
      ownState(group, { python, lines, aliases }),
      up === -1 ? NONE : (groupState[up] as SkipState),
    );
    open.push(index);
  });
  return { python, lines, groups: sorted, parent, groupState, aliases };
}

/** The index of the innermost group of the view whose line range holds `block`, or -1. */
function innermost(view: FileView, block: TestBlock): number {
  let lo = 0;
  let hi = view.groups.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((view.groups[mid] as TestBlock).line <= block.line) lo = mid + 1;
    else hi = mid;
  }
  let at = lo - 1;
  while (at !== -1 && !contains(view.groups[at] as TestBlock, block)) at = view.parent[at] as number;
  return at;
}

/** A test's effective skip state: its own, or that of the innermost group holding it when that is stronger. */
function effective(view: FileView, block: TestBlock): SkipState {
  const at = innermost(view, block);
  return stronger(ownState(block, view), at === -1 ? NONE : (view.groupState[at] as SkipState));
}

/** The text of each file one side of the test sources holds, by path; empty when the side is unavailable. */
function textsOf(side: TestSourceSide): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  if ("files" in side) for (const file of side.files) texts.set(file.path, file.text);
  return texts;
}

/** The first index of a sorted list whose value is at least `value`. */
function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as number) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const indentOf = (text: string) => text.length - text.trimStart().length;

/** Whether a Python skip line read as a decorator or a mark has the conditionality asked for; a call always has. */
const fits = (parsed: PythonSkipLine, target: SkipState) =>
  parsed.kind === "call" || (target === UNCONDITIONAL ? !parsed.conditional : parsed.conditional);

export interface Ti03PairInput {
  /** The judged pairs, as TI05 reads them: the match's pairs (with TI01's moved-file pairs), moves and replacements. */
  match: Pick<TestMatch, "pairs" | "moved" | "replaced">;
  /** The touched test files, whose describe blocks each side keeps. */
  touched: Pick<TouchedTests, "pairs" | "added" | "headOnly">;
  /** The describe blocks of each deleted test file TI01 indexed, by path: the base side of its moved-file pairs. */
  movedGroups?: ReadonlyMap<string, readonly TestBlock[]>;
  diff: readonly DiffFile[];
  sources: TestSources;
  /**
   * The index-backed alias maps; a Python skip line is read through the head file's map after its literal spelling, and a
   * JS/TS block's opening line through its own side's `const` alias map (`jsConstant`), base and head alike.
   */
  aliases?: Ti03Aliases;
}

/**
 * TI03's pair pass. For every judged pair, a head test that is unconditionally skipped while its base test was not is
 * an `existing` finding, and a head test that is conditionally skipped while its base test had no skip at all is a
 * `conditional` one. A test's skip is its own modifiers together with those of every describe block of the same file
 * whose line range holds it (a Python module-level `pytestmark` is already on every block, a class one on the class);
 * an empty table counts as an unconditional skip and a guard as a conditional one (`switchOffState`), in JS/TS and
 * Python alike. A Python block a later statement takes out of collection (`removedAt`) carries `skip`, and a head test
 * that gained a Python module-level skip (`moduleSkip`) is a `module` finding at that skip's line (CORE-53).
 *
 * A finding is placed at its skip site, so one skip covering many tests is one finding: the lowest added line of the
 * head file that brings the skip in (the opening line of the block that carries it, an added skip decorator above a
 * Python block, an added in-body skip call of a Python test, an added `pytestmark` line in a Python class, the added
 * statement that takes a Python block out of collection), trying the
 * test and then each group around it, innermost first; then an added column-0 `pytestmark` line of a Python file; else
 * the head test's own line. Each carrier's site and each file's module mark are worked out once.
 *
 * CORE-356: a compared Python file whose base the index could not give (refused, or dropped as `missing`) while its head
 * indexed is in `touched.headOnly`; every head test of it is judged as a pair whose base had no skip, so an
 * unconditional skip is `existing`, a conditional one `conditional`, and a module-level skip `module`, each placed as
 * above. Python skip decorators and calls are read through `aliases`, the Python index's import bindings of the head file.
 *
 * Last, a JS/TS test whose index carries `bodySkip` (an unconditional skip call as a top-level statement of its body)
 * on an added line: a judged pair whose base has none and whose two sides are not already unconditionally skipped is a
 * `body-existing` finding at that line; a head test of a touched file that heads no judged pair is `body-adds`.
 *
 * CORE-1291: a JS/TS test inside a loop or table call over a filtered table (`TestBlock.filteredLoops`) is a
 * `conditional` finding at an added filter line around it, or else an added line that edits one of those filters
 * (`TestBlock.filterRanges`), whether or not the test heads a judged pair: a filter is read like an added `skipIf`
 * marker. A judged pair whose head test sits in more filtered loops than its base test is one too, at the head test's
 * line or its innermost carrier's when added. A judged pair is not reported when either side is skipped unconditionally, or when
 * the pass above already reported it as gaining a conditional skip.
 */
export function detectTI03Pairs(input: Ti03PairInput): Ti03Finding[] {
  const groups = { base: new Map<string, readonly TestBlock[]>(), head: new Map<string, readonly TestBlock[]>() };
  for (const file of input.touched.pairs) {
    groups.base.set(file.basePath, file.baseGroups ?? []);
    groups.head.set(file.headPath, file.headGroups ?? []);
  }
  for (const file of input.touched.added) groups.head.set(file.headPath, file.headGroups ?? []);
  for (const file of input.touched.headOnly ?? []) groups.head.set(file.headPath, file.headGroups ?? []);
  for (const [path, list] of input.movedGroups ?? []) if (!groups.base.has(path)) groups.base.set(path, list);
  const texts = { base: textsOf(input.sources.base), head: textsOf(input.sources.head) };
  const added = new Map<string, readonly number[]>();
  for (const file of input.diff) if (file.status !== "deleted") added.set(file.path, file.addedLines);

  const views = { base: new Map<string, FileView>(), head: new Map<string, FileView>() };
  const view = (side: "base" | "head", path: string): FileView => {
    let found = views[side].get(path);
    if (found === undefined) {
      found = viewOf(path, groups[side].get(path) ?? [], texts[side].get(path), input.aliases?.[side](path));
      views[side].set(path, found);
    }
    return found;
  };
  /** A Python line as the line reader reads it: the literal spelling first, then through the head file's index aliases. */
  const readPython = (path: string, text: string): PythonSkipLine | null => {
    const literal = parsePythonSkip(text);
    if (literal !== null) return literal;
    const map = input.aliases?.head(path);
    return map === undefined ? null : parsePythonSkip(text, map);
  };

  const carrierSite = (headView: FileView, path: string, carrier: TestBlock, target: SkipState): number | null => {
    const lines = added.get(path) ?? [];
    const isAdded = (line: number) => {
      const at = lowerBound(lines, line);
      return at < lines.length && lines[at] === line;
    };
    let best: number | null = isAdded(carrier.line) ? carrier.line : null;
    const text = headView.lines;
    if (!headView.python || text === null) return best;
    const take = (line: number) => {
      if (best === null || line < best) best = line;
    };
    // CORE-53: the added statement that takes a Python def or class out of collection.
    if (carrier.removedAt !== undefined && target === UNCONDITIONAL && isAdded(carrier.removedAt)) {
      take(carrier.removedAt);
    }
    // The decorators directly above the block: blank and comment lines and deeper continuation lines are passed over.
    const indent = indentOf(text[carrier.line - 1] ?? "");
    for (let k = carrier.line - 1; k >= 1; k--) {
      const line = text[k - 1] ?? "";
      const trimmed = line.trimStart();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const own = indentOf(line);
      if (own > indent) continue;
      if (own < indent || !trimmed.startsWith("@")) break;
      if (!isAdded(k)) continue;
      const parsed = readPython(path, line);
      if (parsed !== null && parsed.kind === "decorator" && fits(parsed, target)) take(k);
    }
    // The added lines inside the block: a skip call in a test or hook, a `pytestmark` line in a class.
    for (
      let i = lowerBound(lines, carrier.line + 1);
      i < lines.length && (lines[i] as number) <= carrier.endLine;
      i++
    ) {
      const k = lines[i] as number;
      const parsed = readPython(path, text[k - 1] ?? "");
      if (parsed === null) continue;
      if (carrier.kind === "describe" ? parsed.kind === "mark" && fits(parsed, target) : parsed.kind === "call")
        take(k);
    }
    return best;
  };
  const carrierSites = new Map<TestBlock, number | null>();
  const moduleMarks = new Map<string, number | null>();
  const moduleMark = (headView: FileView, path: string, target: SkipState): number | null => {
    const key = `${target}:${path}`;
    const known = moduleMarks.get(key);
    if (known !== undefined) return known;
    let found: number | null = null;
    for (const k of headView.lines === null ? [] : (added.get(path) ?? [])) {
      const line = (headView.lines as readonly string[])[k - 1] ?? "";
      if (!line.startsWith("pytestmark")) continue;
      const parsed = readPython(path, line);
      if (parsed !== null && parsed.kind === "mark" && fits(parsed, target)) {
        found = k;
        break;
      }
    }
    moduleMarks.set(key, found);
    return found;
  };
  const siteOf = (headView: FileView, path: string, test: TestBlock, target: SkipState): number => {
    const chain: TestBlock[] = [test];
    for (let at = innermost(headView, test); at !== -1; at = headView.parent[at] as number) {
      chain.push(headView.groups[at] as TestBlock);
    }
    for (const carrier of chain) {
      if (ownState(carrier, headView) !== target) continue;
      let line = carrierSites.get(carrier);
      if (line === undefined) {
        line = carrierSite(headView, path, carrier, target);
        carrierSites.set(carrier, line);
      }
      if (line !== null) return line;
    }
    const mark = headView.python ? moduleMark(headView, path, target) : null;
    return mark ?? test.line;
  };

  const findings: Ti03Finding[] = [];
  // CORE-356: a file whose base the index refused or the sources dropped as `missing` has no base test to pair with, so
  // each of its head tests is judged as a pair whose base had no skip.
  for (const file of input.touched.headOnly ?? []) {
    const headView = view("head", file.headPath);
    for (const test of file.head) {
      if (test.moduleSkip !== undefined)
        findings.push({ path: file.headPath, line: test.moduleSkip, category: "module" });
      const now = effective(headView, test);
      if (now === NONE) continue;
      const category: Ti03Category = now === UNCONDITIONAL ? "existing" : "conditional";
      findings.push({ path: file.headPath, line: siteOf(headView, file.headPath, test, now), category });
    }
  }
  /** The test and the groups around it in a view, innermost first. */
  const chainOf = (fileView: FileView, test: TestBlock): TestBlock[] => {
    const chain: TestBlock[] = [test];
    for (let at = innermost(fileView, test); at !== -1; at = fileView.parent[at] as number) {
      chain.push(fileView.groups[at] as TestBlock);
    }
    return chain;
  };
  /** How many `if` statements and `while` loops sit around a test, its groups' included (`TestBlock.guardDepth`). */
  const guardsAround = (chain: readonly TestBlock[]): number =>
    chain.reduce((sum, block) => sum + (block.guardDepth ?? 0), 0);
  /** The head tests of judged pairs this pass reported. */
  const reportedPairs = new Set<TestBlock>();
  for (const pair of [...input.match.pairs, ...input.match.moved, ...input.match.replaced]) {
    // CORE-53: a Python module-level skip the head test gained is a warn finding at the skip's line, in every mode.
    if (pair.head.moduleSkip !== undefined && pair.base.moduleSkip === undefined) {
      findings.push({ path: pair.headPath, line: pair.head.moduleSkip, category: "module" });
    }
    const headView = view("head", pair.headPath);
    const now = effective(headView, pair.head);
    if (now === NONE) continue;
    const baseView = view("base", pair.basePath);
    const was = effective(baseView, pair.base);
    let category: Ti03Category | null = null;
    if (now === UNCONDITIONAL && was !== UNCONDITIONAL) category = "existing";
    else if (now === CONDITIONAL && was === NONE) category = "conditional";
    // CORE-1291, third review of #447: an `if` or `while` added around a test already under one is a guard it gains.
    else if (
      now === CONDITIONAL &&
      was === CONDITIONAL &&
      guardsAround(chainOf(headView, pair.head)) > guardsAround(chainOf(baseView, pair.base))
    ) {
      category = "conditional";
    }
    if (category === null) continue;
    reportedPairs.add(pair.head);
    findings.push({ path: pair.headPath, line: siteOf(headView, pair.headPath, pair.head, now), category });
  }

  // The unconditional skip call at the top of a JS/TS test body (`TestBlock.bodySkip`), on an added line. It leaves
  // `switchOffState` alone: the index flags a body skip only where nothing but plain statements come before it.
  const isAddedLine = (path: string, line: number): boolean => {
    const lines = added.get(path) ?? [];
    const at = lowerBound(lines, line);
    return at < lines.length && lines[at] === line;
  };
  /** The token text (`tokenText`) of a line range of one side of a file, or null without text. */
  const rangeTexts = new Map<string, string | null>();
  const rangeText = (side: "base" | "head", path: string, [from, to]: readonly [number, number]): string | null => {
    const key = `${side}\0${path}\0${from}\0${to}`;
    let text = rangeTexts.get(key);
    if (text === undefined) {
      const lines = view(side, path).lines;
      text = lines === null ? null : tokenText(lines.slice(from - 1, to).join("\n"));
      rangeTexts.set(key, text);
    }
    return text;
  };
  /** The blocks of each base file the pass has: its tests, its groups and the base tests of the judged pairs. */
  const baseBlocks = new Map<string, TestBlock[]>();
  const addBase = (path: string, blocks: readonly TestBlock[]) => {
    const list = baseBlocks.get(path) ?? [];
    list.push(...blocks);
    baseBlocks.set(path, list);
  };
  for (const file of input.touched.pairs) addBase(file.basePath, [...file.base, ...(file.baseGroups ?? [])]);
  for (const [path, list] of input.movedGroups ?? []) addBase(path, list);
  for (const pair of [...input.match.pairs, ...input.match.moved, ...input.match.replaced]) {
    addBase(pair.basePath, [pair.base]);
  }
  /** The token texts of every edit range of every filter of a base file, each filter read once. */
  const baseFilterTexts = new Map<string, ReadonlySet<string>>();
  const knownFilters = (path: string | undefined): ReadonlySet<string> => {
    if (path === undefined) return new Set();
    let known = baseFilterTexts.get(path);
    if (known === undefined) {
      const texts = new Set<string>();
      const seen = new Set<TestFilter>();
      for (const block of baseBlocks.get(path) ?? []) {
        for (const filter of block.filters ?? []) {
          if (seen.has(filter)) continue;
          seen.add(filter);
          for (const range of filter.ranges) {
            const text = rangeText("base", path, range);
            if (text !== null) texts.add(text);
          }
        }
      }
      known = texts;
      baseFilterTexts.set(path, known);
    }
    return known;
  };
  /**
   * The site of a filter the change added or edited around a head test, innermost first: a filter's line when it is
   * added in an edited range, else the lowest added line of its edited ranges (`TestFilter.ranges`: a predicate line of
   * a multi-line `.filter(` call, a same-file predicate the filter names). A range counts as edited when it holds an
   * added line and its token text (`tokenText`) matches no filter range of the base file, so a comment, a layout change
   * or a re-indent gives nothing (CORE-1291, third review of #447); without base text every added range counts.
   */
  const addedFilter = (path: string, basePath: string | undefined, chain: readonly TestBlock[]): number | null => {
    const known = knownFilters(basePath);
    const addedHere = added.get(path) ?? [];
    for (const block of chain) {
      const filters = block.filters ?? [];
      for (let k = filters.length - 1; k >= 0; k--) {
        const filter = filters[k] as TestFilter;
        let best: number | null = null;
        let lineEdited = false;
        for (const range of filter.ranges) {
          const at = addedHere[lowerBound(addedHere, range[0])];
          if (at === undefined || at > range[1]) continue;
          const text = rangeText("head", path, range);
          if (text !== null && known.has(text)) continue;
          if (range[0] <= filter.line && filter.line <= range[1] && isAddedLine(path, filter.line)) lineEdited = true;
          if (best === null || at < best) best = at;
        }
        if (lineEdited) return filter.line;
        if (best !== null) return best;
      }
    }
    return null;
  };
  /** The token texts of the filters around a test (each filter's first range), or a key of its own without text. */
  const filterKeys = (side: "base" | "head", path: string, chain: readonly TestBlock[]): string[] => {
    const keys: string[] = [];
    for (const block of chain) {
      for (const filter of block.filters ?? []) {
        const range = filter.ranges[0];
        const text = range === undefined ? null : rangeText(side, path, range);
        keys.push(text ?? `\0${side}:${filter.line}`);
      }
    }
    return keys;
  };
  const judgedHeads = new Set<TestBlock>();
  for (const pair of [...input.match.pairs, ...input.match.moved, ...input.match.replaced]) {
    judgedHeads.add(pair.head);
    const line = pair.head.bodySkip;
    if (line === undefined || pair.base.bodySkip !== undefined || !isAddedLine(pair.headPath, line)) continue;
    if (effective(view("head", pair.headPath), pair.head) === UNCONDITIONAL) continue;
    if (effective(view("base", pair.basePath), pair.base) === UNCONDITIONAL) continue;
    findings.push({ path: pair.headPath, line, category: "body-existing" });
  }
  const touchedFiles: Array<{ headPath: string; basePath?: string; head: readonly TestBlock[] }> = [
    ...input.touched.pairs,
    ...input.touched.added,
  ];
  for (const file of touchedFiles) {
    const headView = view("head", file.headPath);
    for (const test of file.head) {
      const line = test.bodySkip;
      if (line !== undefined && !judgedHeads.has(test) && isAddedLine(file.headPath, line)) {
        findings.push({ path: file.headPath, line, category: "body-adds" });
      }
      // CORE-1291: a test added in a loop or table call over a filtered table whose filter the change added or edited,
      // as an added `skipIf` marker is read. A new test in a filtered loop the change left alone gives nothing, as a new
      // test in an existing `describe.skipIf` block does (second review of #447).
      if (judgedHeads.has(test) || effective(headView, test) === UNCONDITIONAL) continue;
      const site = addedFilter(file.headPath, file.basePath, chainOf(headView, test));
      if (site !== null) findings.push({ path: file.headPath, line: site, category: "conditional" });
    }
  }
  // CORE-1291: a judged pair whose test the change put in a loop or table call over a filtered table, or whose filter
  // it changed, is a conditional skip: at an added filter line, or an added line that edits a filter, around the head
  // test; else, when a filter around the head test is none of those around the base test (a test moved into a filtered
  // loop that was already there, or from one filtered loop into another), at the head test's line, or the innermost
  // carrier's line when only that is added. A side that is skipped unconditionally gives nothing, and so does a pair the pass
  // above already reported; a test that was conditionally skipped is still reported, so a filter emptied around a
  // `skipIf` test is not hidden by that `skipIf`. A filtered loop is not a guard (`TestBlock.filteredLoops`), so one
  // that was already at the merge base and that the change leaves alone gives nothing and does not hide an `if` the
  // test gains.
  for (const pair of [...input.match.pairs, ...input.match.moved, ...input.match.replaced]) {
    const headView = view("head", pair.headPath);
    const baseView = view("base", pair.basePath);
    const now = effective(headView, pair.head);
    const was = effective(baseView, pair.base);
    if (now === UNCONDITIONAL || was === UNCONDITIONAL || reportedPairs.has(pair.head)) continue;
    const chain = chainOf(headView, pair.head);
    let line = addedFilter(pair.headPath, pair.basePath, chain);
    const baseKeys = new Set(filterKeys("base", pair.basePath, chainOf(baseView, pair.base)));
    if (line === null && filterKeys("head", pair.headPath, chain).some((key) => !baseKeys.has(key))) {
      // The test's line, or its innermost carrier's when only that is added; when git kept the test's lines as context
      // and moved the loops' braces around them instead, still the test's line, as `siteOf` falls back to it.
      const carrier = chain.find((block) => block.filteredLoops !== undefined);
      line =
        !isAddedLine(pair.headPath, pair.head.line) && carrier !== undefined && isAddedLine(pair.headPath, carrier.line)
          ? carrier.line
          : pair.head.line;
    }
    if (line !== null) findings.push({ path: pair.headPath, line, category: "conditional" });
  }
  return findings;
}
