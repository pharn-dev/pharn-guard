import type { DiffFile } from "../diff/unified.js";
import type { PythonSourceBinding, PythonSourceIndexFile } from "../testIndex/pythonTypes.js";
import type { TestModuleMock } from "../testIndex/types.js";
import { changedLinesOf, holdsChangedLine, type LineInterval } from "./changedLines.js";
import {
  type ChangedFileIndex,
  pythonPatchParts,
  resolveMock,
  resolvePythonModule,
  STEP_UNITS,
} from "./mockTargets.js";
import {
  endsWithModule,
  holdsChangedPython,
  type ModuleSuffixIndex,
  moduleSuffixIndex,
} from "./pythonModuleSuffixes.js";
import type { TsPathAliases } from "./tsPathAliases.js";

/*
 * Tables keyed by a name that comes from source text or from a mock target are `Map`s (or `Map`s of `Map`s), never plain
 * objects, so `constructor`, `toString`, `__proto__` and `hasOwnProperty` are ordinary names. Tables keyed by a file are
 * arrays indexed by the file's id from `changedFileIndex`: the per-file tables and the outer level of the memo. So no
 * lookup hashes a path; a path is hashed only while the changed-file index and the lookup are built.
 */

export { STEP_UNITS };

/**
 * The charged units one `detectTI12` call may spend on Python definition lookups, a fixed number that no input grows:
 * not the sources, the diff, the bindings or the mocks. Each charged unit pays for a constant amount of work (one code
 * unit hashed, copied or compared, or per `STEP_UNITS` a few `Map` operations on a name key, a few array reads by file id
 * or one binary search over at most `MAX_KEPT_LINES` intervals); no charged operation hashes or compares a path.
 *
 * Its size is an estimate, not a bound. A realistic three-hop mock (`mocker.patch("pkg.a.X.go")`) costs about 450 units:
 * the first walk about 53, each of three followed `from` bindings about 105 (cap scan, key, miss, candidate, a ten-unit
 * dotted name and its three-part walk), the last lookup about 74. Each followed binding also asks whether its module is a
 * directory holding a changed file (`holdsChangedPython`): at most 32 steps, about 3 for a realistic one; and each
 * `decide` walks the attribute-path trie of the file along the rest: at most 32 steps, one for a file with no path. A
 * followed binding whose module no changed file names adds one suffix query (`endsWithModule`): at most 528 steps for a
 * 32-part name, about 40 steps for a realistic one. Each class level of a member path adds one set read, and a class
 * asked for a member it does not define, with no base, adds one scan of its gaps between members, once per class (the
 * answer is kept), and one step for each later ask. The worst ordinary mock at the caps (a 32-part rest of 1000 units and three
 * hops each through a plain binding with a 500-unit imported name) costs about 17,800, and a suffix query at the caps
 * about 32,000 more. So 2^25 units hold about 74,000 distinct realistic mocks, or about 1,000 distinct mocks at the caps,
 * in one call, and a repeated target costs only its memo key. The size is chosen so the charged part stays a constant
 * amount of work, on the order of 10^8 primitive operations, which is estimated (not measured) at well under a second
 * on Node 24. That an ordinary change stays far below it is an estimate: a change that spends it keeps today's warning
 * for every Python mock of the call, the side that reports more.
 */
export const LOOKUP_BUDGET_UNITS = 33_554_432;

/**
 * The most parts of a rest (the dotted name after the module a mock reaches), and the most UTF-16 units of it joined
 * with dots. 1000 is twice core's 500-unit name cap; 32 is a depth well past a usual package layout, not measured.
 * Neither is a correctness bound: past either, the mock keeps today's warning (it counts, naming the file its module
 * prefix names).
 */
export const MAX_LOOKUP_PARTS = 32;
export const MAX_LOOKUP_CHARS = 1000;

/** The most import bindings followed in one lookup; a fourth is never followed, which also ends any cycle. */
const MAX_HOPS = 3;

interface Definition {
  /** The definition's position in its file's definitions (its members name it as their parent). */
  index: number;
  kind: "def" | "class";
  line: number;
  endLine: number;
  /** Whether the class statement has a base class, a keyword or a decorator: a member it does not define may be inherited. False for a def. */
  hasBases: boolean;
  /** The names the class body binds other than by a direct def or class; null for a def. */
  rebound: ReadonlySet<string> | null;
}

/** One node of the trie of the attribute paths a module-scope assignment binds (`Client.get`), by name part. */
interface AttrNode {
  children: Map<string, AttrNode>;
  /** A recorded path ends here. */
  end: boolean;
}

interface Binding {
  level: number;
  module: string;
  attr: string | null;
  plain: boolean;
  /** `module` split on dots, empty for an empty module. */
  parts: readonly string[];
  /** The sum of the lengths of `parts`, without the dots. */
  partsLength: number;
}

/** What a read changed source file gives the lookup. */
interface FileTables {
  defs: Map<string, Definition[]>;
  members: Map<number, Map<string, Definition[]>>;
  bindings: Map<string, Binding[]>;
  lines: "all" | readonly LineInterval[];
  /** Whether the file has a star import at any module-scope depth: any name may come from it. */
  star: boolean;
  /** The names the file binds at module scope by statements other than a top-level import, def or class. */
  rebound: ReadonlySet<string>;
  /** The attribute paths a module-scope assignment binds, as a trie of name parts. */
  attrs: AttrNode;
  /** The direct members of each class by the class's position, ordered by start line once at build. */
  children: Map<number, Definition[]>;
  /** By class position: whether a changed line lies in the class but outside every direct member. Decided answers only. */
  ownChanged: Map<number, boolean>;
  /** The directory parts of the file's path, split once when the lookup is built. */
  dir: readonly string[];
  /** `dirLength[i]` is the sum of the lengths of the first `i` directory parts, without the dots. */
  dirLength: readonly number[];
}

/** The lookup of one `detectTI12` call: the tables by file id, the memo, and the budget (see `LOOKUP_BUDGET_UNITS`). */
export interface PythonSourceLookup {
  /** By file id; null for a file with no readable source or no known changed lines (unread). */
  readonly tables: readonly (FileTables | null)[];
  /** The module paths of the changed Python files by their last segments, for a followed module no layout guess names. */
  readonly suffixes: ModuleSuffixIndex;
  /** By file id, then by hop count and rest: whether the mock counts. Only a decided answer is kept. */
  readonly memo: (Map<string, boolean> | undefined)[];
  /** Charged units spent so far; never above the budget. */
  spent: number;
  /** Set once a charge was refused; every later charge fails too. */
  exhausted: boolean;
  /** Spends `units` and returns true when they are left; otherwise sets `exhausted` and returns false. */
  charge(units: number): boolean;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function tablesFor(
  path: string,
  source: Extract<PythonSourceIndexFile["result"], { parsed: true }>,
  lines: "all" | readonly LineInterval[],
): FileTables {
  const defs = new Map<string, Definition[]>();
  const members = new Map<number, Map<string, Definition[]>>();
  const children = new Map<number, Definition[]>();
  const seenDefs = new Set<string>();
  for (const [index, raw] of source.definitions.entries()) {
    const key = `${raw.parent ?? "-"}\u0000${raw.name}\u0000${raw.line}\u0000${raw.endLine}`;
    if (seenDefs.has(key)) continue;
    seenDefs.add(key);
    const definition: Definition =
      raw.kind === "class"
        ? {
            index,
            kind: "class",
            line: raw.line,
            endLine: raw.endLine,
            hasBases: raw.hasBases,
            rebound: new Set(raw.rebound),
          }
        : { index, kind: "def", line: raw.line, endLine: raw.endLine, hasBases: false, rebound: null };
    if (raw.parent === null) {
      pushTo(defs, raw.name, definition);
    } else {
      let byName = members.get(raw.parent);
      if (byName === undefined) {
        byName = new Map();
        members.set(raw.parent, byName);
      }
      pushTo(byName, raw.name, definition);
      pushTo(children, raw.parent, definition);
    }
  }
  for (const list of children.values()) list.sort((a, b) => a.line - b.line);
  const bindings = new Map<string, Binding[]>();
  const seenBindings = new Set<string>();
  for (const raw of source.bindings) {
    const key = `${raw.name}\u0000${raw.level}\u0000${raw.module}\u0000${raw.attr ?? ""}\u0000${raw.attr === null}\u0000${raw.plain}`;
    if (seenBindings.has(key)) continue;
    seenBindings.add(key);
    pushTo(bindings, raw.name, bindingOf(raw));
  }
  const attrs: AttrNode = { children: new Map(), end: false };
  for (const attrPath of source.reboundAttrs) {
    let node = attrs;
    for (const part of attrPath.split(".")) {
      let child = node.children.get(part);
      if (child === undefined) {
        child = { children: new Map(), end: false };
        node.children.set(part, child);
      }
      node = child;
    }
    node.end = true;
  }
  const dir = path.split("/").slice(0, -1);
  const dirLength = [0];
  for (const part of dir) dirLength.push((dirLength[dirLength.length - 1] as number) + part.length);
  return {
    defs,
    members,
    bindings,
    lines,
    star: source.starImport,
    rebound: new Set(source.rebound),
    attrs,
    children,
    ownChanged: new Map(),
    dir,
    dirLength,
  };
}

function bindingOf(raw: PythonSourceBinding): Binding {
  const parts = raw.module === "" ? [] : raw.module.split(".");
  let partsLength = 0;
  for (const part of parts) partsLength += part.length;
  return { level: raw.level, module: raw.module, attr: raw.attr, plain: raw.plain, parts, partsLength };
}

/**
 * The lookup over the changed Python sources, built in one pass over the sources and one over the diff: for each id of
 * `files.paths` the top-level definitions by name, the members by parent and name, the bindings by name and the changed
 * lines from `changedLinesOf` on the file's diff entry (more than one non-deleted entry for a path gives `"unknown"`).
 * A changed file with no parsed source, or with unknown changed lines, has no tables and is unread. `budgetUnits` is
 * for tests; `detectTI12` never passes it.
 *
 * Why it is bounded. The work outside the charge is one pass over each input: the changed-file index, this build (one
 * pass over the source index, which core has already read and checked in full under its 64 MiB output cap, one over the
 * diff, and one read of two `Map`s per changed path), splitting each Python specifier, one id read per JavaScript mock,
 * and, on an exhausted call, the fallback pass of `detectTI12`. No path is hashed or compared after the build. Charged
 * work is at most `budgetUnits`, whatever the input: filler sources, long changed paths, thousands of same-name
 * bindings and mocks with distinct long rests all draw on the same fixed budget.
 *
 * A name bound again: the index gives the top-level `def`, `async def` and `class` statements and top-level imports for
 * the lookup, and, as a list, every other name the module binds at module scope (an assignment, a loop, with, except or
 * del target, a walrus, a match capture, an import, def or class under an `if`, `try`, `with`, `for` or `while`, and
 * every name a `global` statement declares). It also gives the dotted attribute paths a module-scope assignment binds
 * (`Client.get = traced(Client.get)`), and, for each class, whether its statement has a base, a keyword or a decorator and
 * the names its body binds other than by a direct `def` or `class`. A file with a star import at any depth, or whose list
 * holds the name looked up, or whose attribute paths start the rest, cannot be decided from its definitions, so the mock
 * counts (docs/LIMITS.md).
 */
export function pythonSourceLookup(
  sources: readonly PythonSourceIndexFile[] | undefined,
  diff: readonly DiffFile[],
  files: ChangedFileIndex,
  budgetUnits: number = LOOKUP_BUDGET_UNITS,
): PythonSourceLookup {
  const bySource = new Map<string, PythonSourceIndexFile["result"]>();
  for (const source of sources ?? []) if (!bySource.has(source.path)) bySource.set(source.path, source.result);
  const byPath = new Map<string, DiffFile[]>();
  for (const file of diff) if (file.status !== "deleted") pushTo(byPath, file.path, file);
  const tables: (FileTables | null)[] = [];
  for (const path of files.paths) {
    const result = bySource.get(path);
    const entries = byPath.get(path);
    let built: FileTables | null = null;
    if (result?.parsed && entries?.length === 1) {
      const lines = changedLinesOf(entries[0] as DiffFile);
      if (lines !== "unknown") built = tablesFor(path, result, lines);
    }
    tables.push(built);
  }
  let left = budgetUnits;
  const lookup: PythonSourceLookup = {
    tables,
    suffixes: moduleSuffixIndex(diff),
    memo: tables.map(() => undefined),
    spent: 0,
    exhausted: false,
    charge(units: number): boolean {
      if (lookup.exhausted || units > left) {
        lookup.exhausted = true;
        return false;
      }
      left -= units;
      lookup.spent += units;
      return true;
    },
  };
  return lookup;
}

/** A file id, no file (the mock does not count), or the marker that the budget ran out. */
export type MockTarget = number | null | "exhausted";

/**
 * The cap scan of the parts from `from` on: `"capped"` when there are more than `MAX_LOOKUP_PARTS` of them or they are
 * longer than `MAX_LOOKUP_CHARS` joined with dots, `"exhausted"` when the budget ran out, else null. It stops at the
 * first part past either cap, so it reads at most 33 parts and 1001 units, before any key is built or any slice taken.
 */
function capScan(parts: readonly string[], from: number, lookup: PythonSourceLookup): "capped" | "exhausted" | null {
  if (!lookup.charge(STEP_UNITS)) return "exhausted";
  let chars = 0;
  for (let i = from; i < parts.length; i++) {
    if (i - from >= MAX_LOOKUP_PARTS) return "capped";
    const part = parts[i] as string;
    chars += part.length + (i > from ? 1 : 0);
    if (chars > MAX_LOOKUP_CHARS) return "capped";
    if (!lookup.charge(part.length)) return "exhausted";
  }
  return null;
}

/**
 * The file a mock of `mock` replaces, for TI12, as a file id: JavaScript and TypeScript mocks as `resolveMock` gives them;
 * a Python mock when the module search finds a changed file F and the parts left hold a changed definition. The result
 * is F, the file the patch target's module prefix names, never a file the lookup went on to. The parts left after the
 * module are looked up in F's HEAD definitions and import bindings, and the mock counts only when the patched definition
 * holds a changed line (a decorator line included); otherwise the result is null. Every case the rule cannot decide
 * counts: an unread file, a name not found, a name behind a star import or bound again by another statement (at module
 * scope, by a `global` statement or an attribute assignment, or in a class body), a member that a class with a base
 * class, a keyword or a decorator does not define (it may be inherited), a class attribute (a changed line in a class
 * with none of these, outside its methods), a rest past a cap, a fourth import hop, an imported module that is a
 * directory holding a changed Python file, and an imported module that no layout guess finds but that a changed Python
 * file's path ends with. A `"exhausted"` answer means the call's budget ran out.
 */
export function resolveMockTarget(
  testPath: string,
  mock: Pick<TestModuleMock, "callee" | "specifier">,
  changed: ReadonlyMap<string, string>,
  files: ChangedFileIndex,
  lookup: PythonSourceLookup,
  aliases?: TsPathAliases | null,
): MockTarget {
  const parts = pythonPatchParts(mock);
  if (parts === null) {
    const target = resolveMock(testPath, mock, changed, aliases);
    return target === null ? null : (files.idOf.get(target) ?? null);
  }
  const hit = resolvePythonModule(parts, files, parts.length - 1, 1, lookup.charge);
  if (hit === null || hit === "exhausted") return hit;
  const capped = capScan(parts, hit.k, lookup);
  if (capped === "exhausted") return "exhausted";
  if (capped === "capped") return hit.id;
  const counts = lookupIn(hit.id, parts.slice(hit.k), 0, lookup, files);
  if (counts === "exhausted") return "exhausted";
  return counts ? hit.id : null;
}

function memoKeyLength(rest: readonly string[]): number {
  let length = 2 + rest.length - 1;
  for (const part of rest) length += part.length;
  return length;
}

/**
 * Whether a changed line lies in the class but outside the lines of every direct member (a class attribute, a member
 * under an `if` of the class body, the class header): the gaps from the class start to the first member, between
 * members, and from the last member to the class end. Each gap scanned is charged `STEP_UNITS`, and so is an answer
 * read from the file's tables, where a decided answer is kept per class.
 */
function classOwnChanged(
  tables: FileTables,
  definition: Definition,
  lookup: PythonSourceLookup,
): boolean | "exhausted" {
  if (!lookup.charge(STEP_UNITS)) return "exhausted";
  const known = tables.ownChanged.get(definition.index);
  if (known !== undefined) return known;
  let from = definition.line;
  let answer = false;
  for (const member of tables.children.get(definition.index) ?? []) {
    if (member.line > from) {
      if (!lookup.charge(STEP_UNITS)) return "exhausted";
      if (holdsChangedLine(tables.lines, from, member.line - 1)) {
        answer = true;
        break;
      }
    }
    from = Math.max(from, member.endLine + 1);
  }
  if (!answer && from <= definition.endLine) {
    if (!lookup.charge(STEP_UNITS)) return "exhausted";
    answer = holdsChangedLine(tables.lines, from, definition.endLine);
  }
  tables.ownChanged.set(definition.index, answer);
  return answer;
}

/**
 * Whether the definition, or a member path under it that `rest` names from part `i`, holds a changed line. A class whose
 * body binds `rest[i]` by another statement (a class attribute, `get = retry(get)`, a second `def` under an `if`) counts,
 * as does a class with a base class, a keyword or a decorator that does not define the member (it may be inherited; base
 * classes are not read). A class with none of these that does not define the member counts when a changed line lies in
 * the class outside its members; a member found in a class whose body does not bind it again, and unchanged, does not.
 */
function definitionCounts(
  tables: FileTables,
  definition: Definition,
  rest: readonly string[],
  i: number,
  lookup: PythonSourceLookup,
): boolean | "exhausted" {
  if (i >= rest.length || definition.kind !== "class") {
    if (!lookup.charge(STEP_UNITS)) return "exhausted";
    return holdsChangedLine(tables.lines, definition.line, definition.endLine);
  }
  if (!lookup.charge(STEP_UNITS)) return "exhausted";
  if (definition.rebound?.has(rest[i] as string)) return true;
  const candidates = tables.members.get(definition.index)?.get(rest[i] as string);
  if (candidates === undefined) {
    if (definition.hasBases) return true;
    return classOwnChanged(tables, definition, lookup);
  }
  for (const member of candidates) {
    if (!lookup.charge(STEP_UNITS)) return "exhausted";
    const counted = definitionCounts(tables, member, rest, i + 1, lookup);
    if (counted !== false) return counted;
  }
  return false;
}

/** How many leading parts of `a` and `b` are equal. */
function sharedParts(a: readonly string[], b: readonly string[]): number {
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  return shared;
}

/**
 * Follows one import binding of the file `file`; whether the mock counts through it: true, false (proven unchanged, or
 * outside the changed code), or `"exhausted"`. It counts first when the module the statement names is a package
 * directory that holds some changed Python file, at any depth and under any source root, the importing file included
 * (`holdsChangedPython`): its `__init__.py` may re-export the name. A followed module that no layout guess finds counts
 * when some changed Python file's path ends with the module's path under another source root (`endsWithModule`), and so
 * does a package's own `__init__.py` importing a submodule the module search left out (a changed test-named one).
 */
function followBinding(
  file: number,
  tables: FileTables,
  binding: Binding,
  rest: readonly string[],
  hops: number,
  lookup: PythonSourceLookup,
  files: ChangedFileIndex,
): boolean | "exhausted" {
  if (hops >= MAX_HOPS) return true;
  const drop = binding.level === 0 ? 0 : binding.level - 1;
  if (drop > tables.dir.length) return false;
  const keptDir = binding.level === 0 ? 0 : tables.dir.length - drop;
  // M is the directory parts kept, then the module's parts; only its size is known until the caps are applied.
  const moduleCount = keptDir + binding.parts.length;
  let target: string[];
  let shortest: number;
  if (binding.plain) {
    // `import a.b` binds the package `a`: the dotted name followed is `a` and the parts left, and it is searched no
    // shorter than the leading parts it shares with the module the statement names.
    if (!lookup.charge(binding.module.length + STEP_UNITS)) return "exhausted";
    target = rest.slice();
    shortest = Math.max(1, sharedParts(target, binding.parts));
  } else {
    const restTail = rest.length - 1;
    const total = moduleCount + (binding.attr === null ? 0 : 1) + restTail;
    let chars = (tables.dirLength[keptDir] as number) + binding.partsLength + (binding.attr?.length ?? 0);
    for (let i = 1; i < rest.length; i++) chars += (rest[i] as string).length;
    if (total > MAX_LOOKUP_PARTS || chars + total - 1 > MAX_LOOKUP_CHARS) return true;
    if (!lookup.charge(chars + total)) return "exhausted";
    target = [...tables.dir.slice(0, keptDir), ...binding.parts];
    if (binding.attr !== null) target.push(binding.attr);
    for (let i = 1; i < rest.length; i++) target.push(rest[i] as string);
    shortest = Math.max(moduleCount, 1);
  }
  // The module the statement names is a package directory that holds a changed Python file, under any source root, the
  // importing file included: its `__init__.py` may re-export the name, whether or not that file is changed.
  const held = holdsChangedPython(lookup.suffixes, target, binding.plain ? shortest : moduleCount, lookup.charge);
  if (held !== false) return held;
  const hit = resolvePythonModule(target, files, target.length, shortest, lookup.charge);
  if (hit === "exhausted") return hit;
  // No layout guess names a changed file: the module may sit under another source root (`libs/x/x/core.py` for
  // `x.core`), which the guess does not try, so a changed path that ends with the module's path counts.
  if (hit === null) return endsWithModule(lookup.suffixes, target, shortest, lookup.charge);
  // `from . import near` in `pkg/__init__.py` (or `from pkg import near`): the name stands for the submodule, which the
  // longer prefixes did not find as a changed file the module search indexes. A changed test-named module is one the
  // module search leaves out and the suffix index holds, so the submodule's path is asked of it before the answer.
  if (!binding.plain && binding.attr !== null && hit.k === moduleCount && hit.id === file) {
    return endsWithModule(lookup.suffixes, target, moduleCount + 1, lookup.charge);
  }
  if (hit.k === target.length) return true;
  return lookupIn(hit.id, target.slice(hit.k), hops + 1, lookup, files);
}

/** Whether the mock of `rest` in the file `file` counts: true, false, or `"exhausted"`; a decided answer is memoized. */
function lookupIn(
  file: number,
  rest: readonly string[],
  hops: number,
  lookup: PythonSourceLookup,
  files: ChangedFileIndex,
): boolean | "exhausted" {
  if (lookup.exhausted) return "exhausted";
  if (!lookup.charge(memoKeyLength(rest))) return "exhausted";
  const key = `${hops}:${rest.join(".")}`;
  const memo = lookup.memo[file] ?? new Map<string, boolean>();
  lookup.memo[file] = memo;
  const memoized = memo.get(key);
  if (memoized !== undefined) return memoized;
  if (!lookup.charge(STEP_UNITS)) return "exhausted";
  const answer = decide(file, rest, hops, lookup, files);
  if (answer !== "exhausted") memo.set(key, answer);
  return answer;
}

/**
 * Whether the mock of `rest` in the file `file` counts. Every case the file's tables cannot decide counts: an unread
 * file, a star import, a name the module binds by another statement, a name not found.
 */
function decide(
  file: number,
  rest: readonly string[],
  hops: number,
  lookup: PythonSourceLookup,
  files: ChangedFileIndex,
): boolean | "exhausted" {
  const tables = lookup.tables[file];
  if (tables === null || tables === undefined) return true;
  const name = rest[0] as string;
  if (tables.star || tables.rebound.has(name)) return true;
  // A module-scope assignment to an attribute chain (`Client.get = traced(Client.get)`) replaces what a patch of that
  // path means, whether or not the patched definition holds a changed line: a rest that starts with a recorded path counts.
  if (!lookup.charge(STEP_UNITS)) return "exhausted";
  let attr: AttrNode | undefined = tables.attrs;
  for (const part of rest) {
    if (attr === undefined) break;
    if (!lookup.charge(part.length + STEP_UNITS)) return "exhausted";
    attr = attr.children.get(part);
    if (attr?.end) return true;
  }
  const defs = tables.defs.get(name) ?? [];
  const bindings = tables.bindings.get(name) ?? [];
  if (defs.length === 0 && bindings.length === 0) return true;
  for (const definition of defs) {
    if (!lookup.charge(STEP_UNITS)) return "exhausted";
    const counted = definitionCounts(tables, definition, rest, 1, lookup);
    if (counted !== false) return counted;
  }
  for (const binding of bindings) {
    if (!lookup.charge(STEP_UNITS)) return "exhausted";
    const followed = followBinding(file, tables, binding, rest, hops, lookup, files);
    if (followed !== false) return followed;
  }
  return false;
}
