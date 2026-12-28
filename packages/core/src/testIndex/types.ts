/**
 * The longest test file text (in UTF-16 code units) the test index parses; longer text is refused as `too-large`, and so is
 * a text the parser needs far more work for than its length accounts for (`ParserWorkExceeded`).
 */
export const MAX_TEST_INDEX_CHARS = 524_288;
/** The most syntax errors the test index tolerates; more are refused as `syntax-error-heavy`. */
export const MAX_TEST_INDEX_SYNTAX_ERRORS = 10;
/** The deepest syntax tree node the test index walks; deeper is refused as `too-deep`. */
export const MAX_TEST_INDEX_DEPTH = 1000;
/** The longest block name, and the longest path entry, in UTF-16 code units. */
export const MAX_TEST_NAME_CHARS = 500;
/** The longest `body`, in UTF-16 code units. The `bodyHash` covers the full, uncut body. */
export const MAX_TEST_BODY_CHARS = 4000;

/** The kind of a test block: a group, a test or a setup/teardown hook. */
export type TestBlockKind = "describe" | "test" | "hook";

/** A modifier a block carries, listed in this order. */
export type TestModifier = "skip" | "only" | "todo" | "fails" | "concurrent" | "each" | "skipIf" | "runIf";

/** The order modifiers are listed in. */
export const TEST_MODIFIER_ORDER: readonly TestModifier[] = [
  "skip",
  "only",
  "todo",
  "fails",
  "concurrent",
  "each",
  "skipIf",
  "runIf",
];

/** One assertion chain inside a block, written from its root with `.name` per property and `()` per call. */
export interface TestAssertion {
  chain: string;
  line: number;
  /** The chain is the operand of an `await`. */
  awaited: boolean;
  /** The chain sits in the `try` block of a try statement that has a `catch` clause. */
  inTryCatch: boolean;
  /** A `return` statement in the same function ends before the chain starts. */
  afterEarlyReturn: boolean;
  /**
   * Present, and `true`, only when the chain sits in the then-branch of an `if` whose condition is a literal falsy value
   * (JS/TS: `false`, `null`, `undefined`, `0`, an empty string, `!true`, `!1`; Python: `None`, `False`, the int `0`, an
   * empty string), between that `if` and the owning test's callback. Absent otherwise.
   */
  underFalseIf?: true;
}

/** An `expect.assertions(n)` or `expect.hasAssertions()` call. It is not an assertion. */
export interface TestAssertionGuard {
  kind: "assertions" | "hasAssertions";
  /** The numeric literal argument of `expect.assertions`, else `null`. */
  count: number | null;
  line: number;
}

/** One `describe`, `it`, `test` or hook call of a test file. */
/**
 * A filtered table around a JS/TS block (CORE-1291): `line` is where TI03 reports it (the `filter` name, the
 * conditional, the empty literal or the condition of a loop that never runs), and `ranges` are the lines (first and
 * last, 1-based, inclusive) of the parts whose edit changes what it keeps: the `.filter(...)` call, a conditional's
 * condition, a branch that is not an array literal with rows and each spread of one that is, and the declarations of
 * the same-file predicates it names, directly or through each other. `texts` holds each part's tokens (`tokenText`),
 * at the same index, so TI03 tells an edit of the part from an edit elsewhere on its lines.
 */
export interface TestFilter {
  line: number;
  ranges: ReadonlyArray<readonly [number, number]>;
  texts: readonly string[];
}

export interface TestBlock {
  kind: TestBlockKind;
  name: string;
  /** The name is not a plain string: a template with substitutions, an `.each` or `.for` name, or any other expression. */
  nameDynamic: boolean;
  /** The names of the enclosing blocks, outermost first, then this block's own name. */
  path: string[];
  line: number;
  endLine: number;
  modifiers: TestModifier[];
  /** The callback body with comments out and whitespace collapsed, cut to 4000 code units. */
  body: string;
  /** 32-bit FNV-1a of the full normalized body, as 8 lowercase hex digits. */
  bodyHash: string;
  assertionCount: number;
  assertions: TestAssertion[];
  guards: TestAssertionGuard[];
  /**
   * Present when something between the block and its owner can keep it from being declared: an `if` statement or a
   * `while` loop (`"if"`), or a function that is not a test callback and that nothing in the file calls by name
   * (`"uncalled-function"`). A loop, a `describe` callback and a helper the file calls are not guards. Absent otherwise.
   * The Python index sets only `"if"`: a def or class under an `if` of its module or test class.
   */
  guarded?: TestGuard;
  /**
   * JS/TS only (CORE-1291): the 1-based lines of the `.filter(...)` calls or empty or conditional iterables of the loops
   * and table calls over a filtered table between the block and its owner, the block's own `.each`/`.for` table
   * included, outermost first. Kept apart from `guarded`: TI03 reports a filtered table only where one of these lines
   * is added, so a filtered loop that was already at the merge base never hides an `if` added later. Absent when none.
   */
  filteredLoops?: readonly number[];
  /**
   * JS/TS only (CORE-1291): the filters of `filteredLoops`, in the same order, each with the line ranges whose edit
   * changes it (`TestFilter`). Shared between the blocks of one loop, not copied. Absent when `filteredLoops` is.
   */
  filters?: readonly TestFilter[];
  /**
   * JS/TS only: how many `if` statements and `while` loops sit between the block and its owner, when `guarded` is
   * `"if"` (CORE-1291, third review of #447: an `if` added inside an existing one is a guard the test gains).
   */
  guardDepth?: number;
  /**
   * Present, and `true`, when the block's `.each` or `.for` table is an empty array literal: it declares no test. The
   * Python index sets it for a `parametrize` decorator whose argument values are an empty list or tuple literal.
   */
  emptyTable?: true;
  /**
   * Python: the line of a later statement of the same block of statements that takes this def or class out of
   * collection (a def or class of the same name, `del name`, `name.__test__ = False`, or `__test__ = False` in a class
   * body). The block then carries the `skip` modifier.
   */
  removedAt?: number;
  /**
   * Python: what the module or the class does to the collection of this def or class beyond `removedAt` (a `__test__` in
   * another spelling, at module level or from a base class, an `__init__` in a class): `"off"`, or `"maybe"` when the line
   * may not take effect or the tests may run elsewhere. No modifier goes with it, so only TI03 reads it as a skip, and it
   * can add a finding but never hide one.
   */
  uncollected?: "off" | "maybe";
  /** Python: the line that sets `uncollected`. Present with it only. */
  uncollectedAt?: number;
  /**
   * JS/TS test blocks only: the line of an unconditional skip call at the top of the callback body (`ctx.skip()` on the
   * first parameter, or `this.skip()` in a `function` callback). Present only when it holds; the Python index never
   * sets it.
   */
  bodySkip?: number;
  /**
   * JS/TS test blocks only: the line of the `*` of a generator callback (`it("x", function* () { … })`, async or not).
   * Vitest, node:test and mocha call it and drop the iterator it returns, so its body never runs (CORE-1607). Present
   * only when the callback is one.
   */
  generator?: number;
  /** Python: the line of the first module-level `pytest.importorskip(…)` or `pytest.skip(…, allow_module_level=True)`. */
  moduleSkip?: number;
  /**
   * Python index only, on a test: the product of the counted rows of the `parametrize` tables on the test's own def,
   * present only when every such table is a list or tuple literal with no starred element and the product is at least
   * 1. A `pytest.param` row whose `marks=` holds `pytest.mark.skip`, `skipif` or `xfail` is not counted. Clamped to
   * 1,000,000: a product of several tables can grow without bound, while a file within the index's size cap holds far
   * fewer tests, so the clamp never changes a comparison and keeps the value a small integer. TI02's row rule reads it.
   */
  tableRows?: number;
}

/** What sits between a block and its owner and can keep the block from being declared. */
export type TestGuard = "if" | "uncalled-function";

/** The callees of the Python mock calls the Python test index records. */
export const PYTHON_MOCK_CALLEES = [
  "patch",
  "mock.patch",
  "unittest.mock.patch",
  "mocker.patch",
  "patch.object",
  "mock.patch.object",
  "unittest.mock.patch.object",
  "mocker.patch.object",
  "monkeypatch.setattr",
] as const;

/**
 * A `vi.mock`, `vi.doMock`, `jest.mock`, `jest.doMock`, `jest.setMock`, `jest.unstable_mockModule` or `mock.module`
 * call, or one of the Python mock calls (`patch`, `mock.patch`, `unittest.mock.patch`, `mocker.patch`, their `.object`
 * forms and `monkeypatch.setattr`).
 */
export interface TestModuleMock {
  callee:
    | "vi.mock"
    | "vi.doMock"
    | "jest.mock"
    | "jest.doMock"
    | "jest.setMock"
    | "jest.unstable_mockModule"
    | "mock.module"
    | "patch"
    | "mock.patch"
    | "unittest.mock.patch"
    | "mocker.patch"
    | "patch.object"
    | "mock.patch.object"
    | "unittest.mock.patch.object"
    | "mocker.patch.object"
    | "monkeypatch.setattr";
  /**
   * The module specifier when it is a string literal (or a dynamic import or a `resolve` call on `require` of one),
   * else `null`. For the Python forms, the patch target.
   */
  specifier: string | null;
  line: number;
}

/** A parsed test file. Plain data: no `undefined`, class instance or cycle. */
export interface TestIndex {
  parsed: true;
  syntaxErrors: number;
  tests: TestBlock[];
  mocks: TestModuleMock[];
}

/** Why a test file was not indexed. */
export type TestIndexRefusalReason = "syntax-error-heavy" | "syntax-error" | "too-large" | "too-deep" | "parser-threw";

export interface TestIndexRefusal {
  parsed: false;
  reason: TestIndexRefusalReason;
}

export type TestIndexResult = TestIndex | TestIndexRefusal;
