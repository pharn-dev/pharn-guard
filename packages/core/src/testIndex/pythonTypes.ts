import type { SelfComparisonRecord } from "./selfComparison.js";
import type { TestIndexRefusalReason, TestIndexResult } from "./types.js";

/** The interpreter run is killed after this many milliseconds. */
export const PYTHON_INDEX_TIMEOUT_MS = 30_000;
/** The most bytes of output one interpreter run may write (64 MiB). */
export const PYTHON_INDEX_MAX_STDOUT_BYTES = 67_108_864;
/** The longest array the interpreter's raw output may hold, at the top level or inside an entry. */
export const MAX_PYTHON_RAW_ARRAY = 524_288;
/**
 * The most names each list of one changed source file may hold (the module's `rebound`, its `reboundAttrs` and the
 * `rebound` of each class); the script's `MAX_REBOUND` is the same number.
 */
export const MAX_PYTHON_REBOUND_NAMES = 65_536;
/** The longest `detail` of an unavailable run, in UTF-16 code units. */
export const MAX_PYTHON_DETAIL_CHARS = 300;

/** Why a Python run gave no index at all. */
export const PYTHON_INDEX_UNAVAILABLE_REASONS = [
  "python-not-found",
  "python-too-old",
  "python-failed",
  "timeout",
  "output-too-large",
  "bad-output",
] as const;
export type PythonIndexUnavailableReason = (typeof PYTHON_INDEX_UNAVAILABLE_REASONS)[number];

/** The path and text of one Python test file. */
export interface PythonSourceFile {
  path: string;
  text: string;
}

/** The index result of one Python test file. */
export interface PythonIndexFile {
  path: string;
  result: TestIndexResult;
  /**
   * The module names of the file's import statements (anywhere in the module), each once, at most `MAX_TEST_IMPORTS`,
   * for the tests-exercise check: `import a.b` gives `a.b`, `from a.b import c` gives `a.b` and `a.b.c`, a relative
   * import keeps its dots (`.c`). Present only for a parsed file that imports something.
   */
  imports?: string[];
  /**
   * The file's top-level import bindings as `[local, target]` pairs (the local name and the dotted name it stands
   * for), in the order the interpreter read them, a later binding of a name replacing an earlier one. Only the
   * module's own `import` and `from ... import` statements count (not inside `if`, `try` or a function), and only a
   * binding into `pytest` or `unittest` whose local name differs from its target (`import pytest` and `from m import *`
   * add nothing). A file with more than `MAX_TEST_IMPORTS` such pairs, or one whose name or target is over 500
   * characters, is refused as `too-large` by the interpreter instead (never cut). TI03 resolves aliased skip spellings
   * with it. Present only for a parsed file with at least one such pair.
   */
  aliases?: [local: string, target: string][];
  /**
   * Self-comparison assertions (`assert E == E`, `self.assertEqual(E, E)`, …) found in the file, in source order;
   * at most `MAX_SELF_COMPARISON_RECORDS`. Present only for a parsed file with at least one. Only TI17 reads it.
   */
  selfComparisons?: SelfComparisonRecord[];
}

/** A run that gave no index: the reason, and a one-line detail of at most 300 characters. */
export interface PythonIndexUnavailable {
  available: false;
  reason: PythonIndexUnavailableReason;
  detail: string;
}

/** One top-level `def`, `async def` or `class` statement of a changed Python source file, or a member of a class. */
export type PythonSourceDefinition = PythonSourceDef | PythonSourceClass;

interface PythonSourceDefinitionBase {
  name: string;
  /** The first line of the definition: the line of its first decorator's at-sign, else the `def` or `class` line. */
  line: number;
  /** The last line of the definition. */
  endLine: number;
  /** The position, in the file's definitions, of the class this one is a member of; null for a top-level one. */
  parent: number | null;
}

/** A `def` or `async def` statement. */
export interface PythonSourceDef extends PythonSourceDefinitionBase {
  kind: "def";
}

/** A `class` statement. */
export interface PythonSourceClass extends PythonSourceDefinitionBase {
  kind: "class";
  /**
   * Whether the `class` statement has a base class, a keyword (a metaclass) or a decorator: a member the body does not
   * define may then be inherited, or the class replaced. Base classes are not read.
   */
  hasBases: boolean;
  /**
   * The names the class body binds by a statement other than a direct `def`, `async def` or `class` (assignments, loop,
   * with, except and del targets, walrus targets, match captures, its direct imports, and every import, def and class
   * under an `if`, `try`, `with`, `for` or `while` of the body), once each.
   */
  rebound: string[];
}

/**
 * One name a top-level `import` or `from ... import` statement of a changed Python source file binds, in source order.
 * `module` is always the full dotted module the statement names, without the leading dots of a relative one (empty
 * only for `from . import n` and its like, where `level` is at least 1): it is kept apart from `name` because a followed
 * binding is resolved no shorter than the module the statement names. `attr` is the imported name of a `from` import and
 * null for an `import`. `plain` is true only for an `import` without `as`, whose bound `name` is the first part of
 * `module`: `import a.b` and `import a.b as a` bind the same name to different objects (the package `a`, the module
 * `a.b`), so the two are told apart.
 */
export interface PythonSourceBinding {
  name: string;
  level: number;
  module: string;
  attr: string | null;
  plain: boolean;
}

/**
 * The index of one changed Python source file: refused (`lone-cr` is a source text holding a carriage return not
 * followed by a line feed, which Python counts as a line end and git does not, so the definition lines could not be
 * matched to the diff), or its top-level definitions with their class members, its top-level bindings, whether it has a
 * star import at module scope (a nested one included: TI12 counts a mock of any name of such a file), and the other
 * names it binds at module scope. `rebound` holds, once each, the names bound by a statement other than a top-level
 * `import`, `from ... import`, `def`, `async def` or `class` (assignments, loop, with, except and del targets, walrus
 * targets, match captures, every import, def and class under an `if`, `try`, `with`, `for` or `while`, and every name a
 * `global` statement declares, in a function or anywhere else); TI12 counts a mock of such a name. `reboundAttrs` holds,
 * once each, the dotted attribute paths (`Client.get`) a module-scope assignment, loop, with or del target binds, whose
 * innermost value is a plain name; TI12 counts a mock whose name starts with one. Both are required: an output without
 * them is a malformed one.
 */
export type PythonSourceIndexResult =
  | { parsed: false; reason: TestIndexRefusalReason | "lone-cr" }
  | {
      parsed: true;
      definitions: PythonSourceDefinition[];
      bindings: PythonSourceBinding[];
      starImport: boolean;
      rebound: string[];
      reboundAttrs: string[];
    };

/** The index result of one changed Python source file. */
export interface PythonSourceIndexFile {
  path: string;
  result: PythonSourceIndexResult;
}

/**
 * The result of indexing the `.py` files of one input: one entry per `.py` test file, in input order. `sources`, only
 * when changed Python source files were sent, holds one entry per such file in the order sent. It is a part of its own,
 * never in `files`, so no message and no signal other than TI12 sees a source.
 */
export type PythonIndexRun =
  | { available: true; files: PythonIndexFile[]; sources?: PythonSourceIndexFile[] }
  | PythonIndexUnavailable;

/** What one interpreter run gave, as node-io's spawn reports it. */
export interface PythonSpawnResult {
  /** The Node error code when the interpreter could not run or was stopped ("ENOENT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", …), else null. */
  errorCode: string | null;
  /** The 30 s timeout killed the interpreter. */
  timedOut: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}
