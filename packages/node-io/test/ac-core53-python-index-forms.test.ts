import { spawnSync } from "node:child_process";
import type { PythonIndexRun } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import type { TestBlock as Block } from "../../core/src/testIndex/types.js";

// CORE-53 (R2.4): what the Python test index records for the ways a test is switched off, read with the real python3.
// The index script is loaded inside each test body. With no python3 of 3.8 or newer on PATH the tests fail with that
// reason, never skip.

const SLOW = 60_000;

const PYTHON = (() => {
  const run = spawnSync("python3", ["-c", "import sys; print(sys.version_info >= (3, 8), sys.version.split()[0])"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  const [ok, version] = (run.stdout ?? "").trim().split(" ");
  return { ok: run.status === 0 && ok === "True", version: version ?? "", error: run.error?.message ?? "" };
})();

/** Fails the test, with the reason, when no python3 of 3.8 or newer is on PATH. */
function requirePython(): void {
  if (!PYTHON.ok) {
    throw new Error(
      `this test needs python3 3.8 or newer on PATH and found ${PYTHON.version === "" ? `none (${PYTHON.error || "python3 did not run"})` : `python3 ${PYTHON.version}`}`,
    );
  }
}

/** The blocks of one Python test file, indexed with the real python3. */
async function blocksOf(text: string): Promise<Block[]> {
  const io = await import("../src/index.js");
  const run = await io.indexPythonTests([{ path: "tests/test_forms.py", text }]);
  expect(run.available, "the Python index ran").toBe(true);
  const result = (run as Extract<PythonIndexRun, { available: true }>).files[0]?.result;
  expect(result?.parsed, "the file parsed").toBe(true);
  return (result as { tests: Block[] }).tests;
}

/** The fields CORE-53 adds, by the block's full path, only where a block has one. */
function fieldsOf(blocks: Block[]) {
  return blocks.map((b) => {
    const out: Record<string, unknown> = { path: b.path.join("::"), modifiers: b.modifiers };
    if (b.guarded !== undefined) out.guarded = b.guarded;
    if (b.emptyTable !== undefined) out.emptyTable = b.emptyTable;
    if (b.removedAt !== undefined) out.removedAt = b.removedAt;
    if (b.moduleSkip !== undefined) out.moduleSkip = b.moduleSkip;
    return out;
  });
}

const lines = (...rows: string[]) => `${rows.join("\n")}\n`;

describe("CORE-53: the Python index reads the forms that switch a test off", () => {
  it(
    'a test def or test class under an `if` (either branch) carries guarded: "if"; under while, try or with it does not',
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "import sys",
          "if sys.platform == 'win32':",
          "    def test_a():",
          "        assert 1",
          "else:",
          "    def test_b():",
          "        assert 1",
          "if sys.version_info < (3, 9):",
          "    class TestC:",
          "        def test_d(self):",
          "            assert 1",
          "while False:",
          "    def test_e():",
          "        assert 1",
          "try:",
          "    def test_f():",
          "        assert 1",
          "except ImportError:",
          "    pass",
          "def test_g():",
          "    if sys:",
          "        assert 1",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([
        { path: "test_a", modifiers: [], guarded: "if" },
        { path: "test_b", modifiers: [], guarded: "if" },
        { path: "TestC", modifiers: [], guarded: "if" },
        { path: "TestC::test_d", modifiers: [] },
        { path: "test_e", modifiers: [] },
        { path: "test_f", modifiers: [] },
        { path: "test_g", modifiers: [] },
      ]);
    },
    SLOW,
  );

  it(
    "of two sibling defs or classes with one name the earlier is a skip removed at the later; different names or other branches are not",
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "import sys",
          "def test_a():",
          "    assert 1",
          "def test_a():",
          "    assert 2",
          "def test_b():",
          "    assert 1",
          "class TestC:",
          "    def test_d(self):",
          "        assert 1",
          "    async def test_d(self):",
          "        assert 2",
          "if sys:",
          "    def test_e():",
          "        assert 1",
          "else:",
          "    def test_e():",
          "        assert 2",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([
        { path: "test_a", modifiers: ["skip"], removedAt: 4 },
        { path: "test_a", modifiers: [] },
        { path: "test_b", modifiers: [] },
        { path: "TestC", modifiers: [] },
        { path: "TestC::test_d", modifiers: ["skip"], removedAt: 11 },
        { path: "TestC::test_d", modifiers: [] },
        { path: "test_e", modifiers: [], guarded: "if" },
        { path: "test_e", modifiers: [], guarded: "if" },
      ]);
    },
    SLOW,
  );

  it(
    "`del test_x`, `del a, b`, `test_x.__test__ = False`, `TestX.__test__ = False` and a class-body `__test__ = False` are a skip; `__test__ = True` is not",
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "def test_a():",
          "    assert 1",
          "def test_b():",
          "    assert 1",
          "def test_c():",
          "    assert 1",
          "def test_d():",
          "    assert 1",
          "class TestE:",
          "    def test_f(self):",
          "        assert 1",
          "class TestG:",
          "    __test__ = False",
          "    def test_h(self):",
          "        assert 1",
          "def test_i():",
          "    assert 1",
          "del test_a",
          "del test_b, test_c",
          "test_d.__test__ = False",
          "TestE.__test__ = False",
          "test_i.__test__ = True",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([
        { path: "test_a", modifiers: ["skip"], removedAt: 18 },
        { path: "test_b", modifiers: ["skip"], removedAt: 19 },
        { path: "test_c", modifiers: ["skip"], removedAt: 19 },
        { path: "test_d", modifiers: ["skip"], removedAt: 20 },
        { path: "TestE", modifiers: ["skip"], removedAt: 21 },
        { path: "TestE::test_f", modifiers: [] },
        { path: "TestG", modifiers: ["skip"], removedAt: 13 },
        { path: "TestG::test_h", modifiers: [] },
        { path: "test_i", modifiers: [] },
      ]);
    },
    SLOW,
  );

  it(
    "parametrize with an empty list or tuple, positional or argvalues=, carries emptyTable: true; a non-empty one does not",
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "import pytest",
          "from pytest import mark",
          "@pytest.mark.parametrize('c', [])",
          "def test_a(c):",
          "    assert c",
          "@mark.parametrize('c', ())",
          "def test_b(c):",
          "    assert c",
          "@pytest.mark.parametrize(argnames='c', argvalues=[])",
          "def test_c(c):",
          "    assert c",
          "@pytest.mark.parametrize('c', [1])",
          "def test_d(c):",
          "    assert c",
          "@pytest.mark.parametrize('c', [1])",
          "@pytest.mark.parametrize('d', [])",
          "class TestE:",
          "    def test_f(self, c, d):",
          "        assert c",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([
        { path: "test_a", modifiers: ["each"], emptyTable: true },
        { path: "test_b", modifiers: ["each"], emptyTable: true },
        { path: "test_c", modifiers: ["each"], emptyTable: true },
        { path: "test_d", modifiers: ["each"] },
        { path: "TestE", modifiers: ["each"], emptyTable: true },
        { path: "TestE::test_f", modifiers: [] },
      ]);
    },
    SLOW,
  );

  it(
    "a module-level importorskip or pytest.skip(..., allow_module_level=True) puts moduleSkip (its line) on every block",
    async () => {
      requirePython();
      const skipped = await blocksOf(
        lines(
          "import sys",
          "import pytest",
          "def test_a():",
          "    assert 1",
          "if sys.platform == 'win32':",
          "    pytest.skip('posix only', allow_module_level=True)",
          "np = pytest.importorskip('numpy')",
          "class TestB:",
          "    def test_c(self):",
          "        assert 1",
        ),
      );
      expect(fieldsOf(skipped)).toEqual([
        { path: "test_a", modifiers: [], moduleSkip: 6 },
        { path: "TestB", modifiers: [], moduleSkip: 6 },
        { path: "TestB::test_c", modifiers: [], moduleSkip: 6 },
      ]);
    },
    SLOW,
  );

  it(
    "a skip without allow_module_level, one with it false, and an importorskip inside a function or a test are no module skip",
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "import pytest",
          "def helper():",
          "    return pytest.importorskip('numpy')",
          "pytest.skip('x', allow_module_level=False)",
          "def test_a():",
          "    np = pytest.importorskip('numpy')",
          "    assert np",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([{ path: "test_a", modifiers: [] }]);
    },
    SLOW,
  );

  it(
    "`raise unittest.SkipTest(...)` in a test body is a skip (skipIf under a condition), as written or through an import alias",
    async () => {
      requirePython();
      const blocks = await blocksOf(
        lines(
          "import unittest",
          "from unittest import SkipTest",
          "def test_a():",
          "    raise unittest.SkipTest('broken')",
          "def test_b():",
          "    if True:",
          "        raise SkipTest('maybe')",
          "def test_c():",
          "    raise SkipTest",
          "def test_d():",
          "    raise ValueError('x')",
          "def test_e():",
          "    def inner():",
          "        raise SkipTest('nested')",
          "    assert inner",
        ),
      );
      expect(fieldsOf(blocks)).toEqual([
        { path: "test_a", modifiers: ["skip"] },
        { path: "test_b", modifiers: ["skipIf"] },
        { path: "test_c", modifiers: ["skip"] },
        { path: "test_d", modifiers: [] },
        { path: "test_e", modifiers: [] },
      ]);
    },
    SLOW,
  );
});

describe("CORE-53: names are cut, and the script stays Python 3.8", () => {
  it(
    "a class with a 40,000-character name gives an index whose name and path entries are cut to 500 characters",
    async () => {
      requirePython();
      const { PYTHON_BOOTSTRAP, PYTHON_INDEX_SCRIPT, pythonProgramInput } = await import("../src/pythonIndexScript.js");
      const long = `Test${"x".repeat(39_996)}`;
      expect(long).toHaveLength(40_000);
      const text = lines(
        `class ${long}:`,
        ...Array.from({ length: 50 }, (_, i) => `    def test_${i}(self):\n        assert 1`),
      );
      const run = spawnSync("python3", ["-I", "-S", "-B", "-c", PYTHON_BOOTSTRAP], {
        input: pythonProgramInput(PYTHON_INDEX_SCRIPT, JSON.stringify([{ id: 0, text }])),
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30_000,
      });
      expect(run.status, run.stderr).toBe(0);
      const [entry] = JSON.parse(run.stdout) as { tests: { name: string; path: string[] }[] }[];
      const tests = entry?.tests ?? [];
      expect(tests).toHaveLength(51);
      const group = tests[0] as { name: string; path: string[] };
      expect(group.name).toBe(long.slice(0, 500));
      expect(group.path).toEqual([long.slice(0, 500)]);
      for (const test of tests.slice(1)) expect(test.path[0]).toBe(long.slice(0, 500));
      // The normalized text holds the file once; no block repeats the full name.
      expect(run.stdout.length, "the output no longer carries the full name per test").toBeLessThan(
        text.length + 51 * 1_200,
      );
      const blocks = await blocksOf(text);
      expect(blocks[0]?.name).toHaveLength(500);
    },
    SLOW,
  );

  it(
    "the index script parses with ast.parse(feature_version=(3, 8)) and holds no backslash or backtick",
    async () => {
      requirePython();
      const { PYTHON_INDEX_SCRIPT } = await import("../src/pythonIndexScript.js");
      expect(PYTHON_INDEX_SCRIPT.includes("\\")).toBe(false);
      expect(PYTHON_INDEX_SCRIPT.includes("`")).toBe(false);
      const run = spawnSync(
        "python3",
        ["-I", "-c", "import ast, sys; ast.parse(sys.stdin.read(), feature_version=(3, 8)); print('ok')"],
        { input: PYTHON_INDEX_SCRIPT, encoding: "utf8", timeout: 30_000 },
      );
      expect(run.stderr).toBe("");
      expect(run.stdout.trim()).toBe("ok");
    },
    SLOW,
  );
});

describe("what the module or a class does to its own collection (`uncollected`)", () => {
  /** What the first block says: `uncollected` and its line, or null. */
  const readings = async (texts: readonly string[]) => {
    const io = await import("../src/index.js");
    const run = await io.indexPythonTests(texts.map((text, i) => ({ path: `tests/test_${i}.py`, text })));
    expect(run.available, "the Python index ran").toBe(true);
    return (run as Extract<PythonIndexRun, { available: true }>).files.map(({ result }, i) => {
      const blocks = (result as { tests: Block[] }).tests;
      const block = blocks.find((b) => b.path[0] === "TestUser") ?? blocks[0];
      return [texts[i], block?.uncollected ?? null, block?.uncollectedAt ?? null];
    });
  };
  const TEST = "def test_a():\n    assert 1\n";
  const METHOD = "    def test_a(self):\n        assert 1\n";
  const cls = (head: string, body = "", rest = "") => `${head}\n${body}${METHOD}${rest}`;

  it(
    "a mark in a class under a name of the module is that one, also when the class binds the name later",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const text = `import pytest\ns = pytest.mark.skip\nclass TestUser:\n${METHOD}    test_a.pytestmark = [s]\n    s = pytest.mark.slow\n`;
      const run = await io.indexPythonTests([{ path: "tests/test_a.py", text }]);
      const { result } = (run as Extract<PythonIndexRun, { available: true }>).files[0] as { result: unknown };
      const test = (result as { tests: Block[] }).tests.find((b) => b.path[1] === "test_a");
      expect([test?.uncollected, test?.uncollectedAt]).toEqual(["off", 6]);
    },
    SLOW,
  );

  it(
    "a name that the body of a class binds in the module counts from the line that does",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const text = `import pytest\ns = pytest.mark.slow\nclass TestUser:\n${METHOD}    globals()["s"] = pytest.mark.skip\n    test_a.pytestmark = [s]\n`;
      const run = await io.indexPythonTests([{ path: "tests/test_a.py", text }]);
      const { result } = (run as Extract<PythonIndexRun, { available: true }>).files[0] as { result: unknown };
      const test = (result as { tests: Block[] }).tests.find((b) => b.path[1] === "test_a");
      expect([test?.uncollected, test?.uncollectedAt]).toEqual(["off", 7]);
    },
    SLOW,
  );

  it(
    "a del of a test through globals() or vars() is a skip, as a del of its name is",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const texts = [`${TEST}del globals()['test_a']\n`, `${cls("class TestUser:")}    del vars()['test_a']\n`];
      const run = await io.indexPythonTests(texts.map((text, i) => ({ path: `tests/test_${i}.py`, text })));
      const tests = (run as Extract<PythonIndexRun, { available: true }>).files.map(({ result }) =>
        (result as { tests: Block[] }).tests.at(-1),
      );
      expect(tests.map((test) => [test?.path.at(-1), test?.modifiers, test?.removedAt])).toEqual([
        ["test_a", ["skip"], 3],
        ["test_a", ["skip"], 4],
      ]);
    },
    SLOW,
  );

  it(
    "what a line does to an earlier def of a name stays with that def",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const texts = [
        `import pytest\n${TEST}test_a.pytestmark = [pytest.mark.skip]\n${TEST}`,
        `${cls("class TestUser:")}TestUser.__test__ = []\nTestUser.__init__ = f\n${cls("class TestUser:")}`,
      ];
      const run = await io.indexPythonTests(texts.map((text, i) => ({ path: `tests/test_${i}.py`, text })));
      const states = (run as Extract<PythonIndexRun, { available: true }>).files.map(({ result }) => {
        const last = (result as { tests: Block[] }).tests.filter((b) => b.path.length === 1).at(-1);
        return [last?.path[0], last?.uncollected ?? null];
      });
      expect(states).toEqual([
        ["test_a", null],
        ["TestUser", null],
      ]);
    },
    SLOW,
  );

  it(
    "a class inside a class, and a `setattr` in the body of a class",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const inner = "    class TestIn:\n        def test_a(self): pass\n        vars()['__test__'] = False\n";
      const texts = [
        `class TestUser:\n    vars = None\n${inner}`,
        `${cls("class TestUser:")}    setattr(test_a, '__test__', False)\n`,
        `${cls("class TestUser:")}    setattr(test_a, '__test__', False)\n    setattr(test_a, '__test__', True)\n`,
        `${cls("class TestUser:")}    setattr(test_a, '__test__', False)\n    delattr(test_a, '__test__')\n`,
      ];
      const run = await io.indexPythonTests(texts.map((text, i) => ({ path: `tests/test_${i}.py`, text })));
      const states = (run as Extract<PythonIndexRun, { available: true }>).files.map(({ result }) =>
        (result as { tests: Block[] }).tests.map((b) => b.uncollected ?? null),
      );
      expect(states).toEqual([
        [null, "off", null],
        [null, "off"],
        [null, null],
        [null, null],
      ]);
    },
    SLOW,
  );

  it(
    "a test method bound again inside its class or from outside",
    async () => {
      requirePython();
      const io = await import("../src/index.js");
      const base = cls("class TestUser:");
      const texts = [
        `${base}    test_a = None\n`,
        `${base}    if x:\n        def test_a(self): pass\n`,
        `${base}    test_a = slow(test_a)\n`,
        `${base}TestUser.test_a.__test__ = False\n`,
        `${base}delattr(TestUser, 'test_a')\n`,
        `${base}TestUser.test_b = TestUser.test_a\n`,
        `${base}setattr(TestUser, 'test_a.__test__', False)\n`,
        `${base}    test_a.__unittest_skip__ = True\n`,
        `${base}    test_a.__unittest_skip__ = True\n    test_a.__unittest_skip__ = False\n`,
        `${base}    test_a.__code__ = other.__code__\n`,
        `import pytest\n${base}    test_a.pytestmark = [pytest.mark.skip]\n`,
        `${base}    if x:\n        test_a.__test__ = False\n`,
        `${base}    test_a.slow = True\n`,
        `${base}    globals()['test_a'] = None\n`,
        `${base}    vars()['test_a'] = None\n`,
        `${base}    kept = test_a\n    test_a = kept\n`,
      ];
      const run = await io.indexPythonTests(texts.map((text, i) => ({ path: `tests/test_${i}.py`, text })));
      const states = (run as Extract<PythonIndexRun, { available: true }>).files.map(({ result }) => {
        const test = (result as { tests: Block[] }).tests.find((b) => b.path.join(".") === "TestUser.test_a");
        return [test?.uncollected ?? null, test?.uncollectedAt ?? null];
      });
      expect(states).toEqual([
        ["off", 4],
        ["maybe", 5],
        [null, null],
        ["off", 4],
        ["off", 4],
        [null, null],
        [null, null],
        ["off", 4],
        [null, null],
        ["off", 4],
        ["off", 5],
        ["maybe", 5],
        [null, null],
        [null, null],
        ["off", 4],
        [null, null],
      ]);
    },
    SLOW,
  );

  it.each<[string, Array<[string, "off" | "maybe" | null, number | null]>]>([
    [
      "module level",
      [
        [`__test__ = not True\n${TEST}`, "off", 1],
        [`__test__, x = False, 1\n${TEST}`, "off", 1],
        [`(__test__ := {})\n${TEST}`, "off", 1],
        [`OFF = bool()\n__test__ = OFF\n${TEST}`, "off", 2],
        [`if True:\n    __test__ = False\n${TEST}`, "off", 2],
        [`if x:\n    __test__ = False\nelse:\n    __test__ = 0\n${TEST}`, "off", 2],
        [`try:\n    __test__ = False\nexcept Exception:\n    __test__ = True\n${TEST}`, "off", 2],
        [`if x:\n    __test__ = False\n${TEST}`, "maybe", 2],
        [`__test__ = flag()\n${TEST}`, "maybe", 1],
        [`from app import __test__\n${TEST}`, "maybe", 1],
        [`RUN = [1]\nRUN.clear()\n__test__ = RUN\n${TEST}`, "maybe", 3],
        [`match x:\n    case __test__:\n        pass\n${TEST}`, "maybe", 1],
        [`__test__ = False\n__test__ = True\n${TEST}`, null, null],
        [`__test__ = False\ndel __test__\n${TEST}`, null, null],
        [`if False:\n    __test__ = False\n${TEST}`, null, null],
        [`def f():\n    __test__ = False\n${TEST}`, null, null],
        [`${TEST}test_a.__test__ = flag()\n`, "maybe", 3],
        [`${TEST}test_a.__test__ = []\n`, "off", 3],
        [`${TEST}test_a.__test__ = []\ntest_a.__test__ = True\n`, null, null],
        [`${TEST}test_a.__test__ = []\ndel test_a.__test__\n`, null, null],
        [`${TEST}test_a.__test__ = flag()\ndel (x, test_a.__test__)\n`, null, null],
        [`${TEST}test_a.__test__ = []\nif x:\n    del test_a.__test__\n`, "off", 3],
        [`${TEST}test_a.__test__ = []\ndel test_a.other\n`, "off", 3],
        [`${TEST}del test_a.__test__\ntest_a.__test__ = []\n`, "off", 4],
        // A class gets the value of its bases back, and that one may be false.
        [cls("class TestUser(Base):", "", "TestUser.__test__ = []\ndel TestUser.__test__\n"), "maybe", 4],
        [`OFF = False\nfrom x import *\n__test__ = OFF\n${TEST}`, "maybe", 3],
        [`OFF = False\ndef f():\n    global OFF\n    OFF = 1\n__test__ = OFF\n${TEST}`, "maybe", 5],
      ],
    ],
    [
      "a line that may never run does not undo one that did",
      [
        "try:\n    import nope\n    __test__ = True\nexcept ImportError:\n    pass",
        "with suppress(ValueError):\n    int('x')\n    __test__ = True",
        "while True:\n    break\n    __test__ = True",
        "for _ in (1,):\n    break\nelse:\n    __test__ = True",
        "x = lambda: (__test__ := True)",
        "False and (__test__ := True)",
        "RUN = [1]\nif RUN:\n    __test__ = True",
        "try:\n    del __test__\nexcept NameError:\n    pass",
      ].map((undo) => [`__test__ = False\n${undo}\n${TEST}`, "off", 1]),
    ],
    [
      "a class",
      [
        [cls("class TestUser:", "    __init__ = lambda self: None\n"), "off", 2],
        [cls("class TestUser:", "    from x import f as __new__\n"), "off", 2],
        [cls("class TestUser:", "    if x:\n        def __init__(self): pass\n"), "maybe", 3],
        [cls("class Base:\n    def __init__(self): pass\nclass TestUser(Base):"), "off", 2],
        [cls("class Base: pass\nB = Base\nclass TestUser(B):", "    def __init__(self): pass\n"), "off", 4],
        [cls("import abc\nclass TestUser(abc.ABC):", "    def __init__(self): pass\n"), "off", 3],
        [cls("class TestUser(int):"), "off", 1],
        [cls("class TestUser(ApiCase):", "    def __init__(self): pass\n"), null, null],
        [cls("class TestUser:", "    __init__ = object.__init__\n"), null, null],
        [cls("class Base:\n    __test__ = False\nclass TestUser(Base):"), "off", 2],
        [cls("class Base:\n    __test__ = False\nclass TestUser(Base):", "    __test__ = True\n"), null, null],
        [
          cls("class Base:\n    __test__ = False\nclass TestUser(Base):", "    if x:\n        __test__ = True\n"),
          "maybe",
          2,
        ],
        [
          cls("class A:\n    __test__ = False\nclass L(A): pass\nclass R:\n    __test__ = True\nclass TestUser(L, R):"),
          "maybe",
          2,
        ],
        [
          cls(
            "class TestUser:",
            "    def __init__(self): pass\n",
            "class Real(TestUser, TestCase):\n    def test_a(self): pass\n",
          ),
          "off",
          2,
        ],
      ],
    ],
    [
      "what later lines do to a test function",
      (
        [
          ["test_a = None", "off"],
          ["test_a = lambda: None", "off"],
          ["test_a = make()", "maybe"],
          ["from x import f as test_a", "maybe"],
          ["globals()['test_a'] = None", "off"],
          ["if True:\n    test_a = None", "off", 4],
          ["if x:\n    test_a = None", "maybe", 4],
          ["for test_a.__test__ in (False,):\n    pass", "maybe"],
          ["setattr(test_a, '__test__', False)", "off"],
          ["test_a.__code__ = (lambda: None).__code__", "off"],
          ["test_a.__code__ = other.__code__", "off"],
          ["import pytest\ntest_a.pytestmark = pytest.mark.skip", "off", 4],
          ["import pytest\ntest_a.pytestmark = [pytest.mark.skipif(x, reason='r')]", "maybe", 4],
          ["import pytest\ntest_a.pytestmark = [pytest.mark.slow]", null],
          ["test_a = slow(test_a)", null],
          ["test_a.slow = True", null],
          ["test_b = None", null],
          // Marks put on the test by a call, by a name, or added to the ones it has.
          ["import pytest\ntest_a = pytest.mark.skip(test_a)", "off", 4],
          ["import pytest\npytest.mark.skip(reason='x')(test_a)", "off", 4],
          ["import pytest\ntest_a = pytest.mark.skipif(x, reason='r')(test_a)", "maybe", 4],
          ["import pytest\ns = pytest.mark.skip\ntest_a.pytestmark = s", "off", 5],
          ["import pytest\ntest_a.pytestmark = []\ntest_a.pytestmark += [pytest.mark.skip]", "off", 5],
          ["test_a.__unittest_skip__ = True", "off"],
          ["register(test_a)", null],
          ["check = test_a\ntest_a = check", null],
          ["try:\n    import x\n    def test_a(): pass\nexcept ImportError:\n    pass", "maybe", 5],
          ["try:\n    pass\nexcept ValueError as test_a:\n    pass", "maybe", 3],
          ["if __name__ == '__main__':\n    del test_a", null],
          ["__name__ = '__main__'\nif __name__ == '__main__':\n    del test_a", "maybe", 5],
          ["try:\n    import x\nexcept ImportError:\n    x = None\nelse:\n    def test_a(): pass", "maybe", 8],
          ["import pytest\ntest_a = pytest.fixture(test_a)", "off", 4],
          ["test_a.__unittest_skip__ = False", null],
          ["test_a.__unittest_skip__ = True\ntest_a.__unittest_skip__ = False", null],
          ["import pytest\npytest.mark.skip(test_a)\ntest_a.pytestmark = []", null],
          ["import pytest\npytest.mark.skip(test_a)\ntest_a.pytestmark = list(test_a.pytestmark)", "off", 4],
          ["import pytest\npytest.mark.skip(test_a)\ntest_a.pytestmark = marks()", "maybe", 4],
          ["import pytest\npytest.mark.skip(test_a)\ntest_a.pytestmark += [pytest.mark.slow]", "off", 4],
          ["import pytest\ntest_a.pytestmark = [pytest.mark.skip]\ntest_a.pytestmark += [pytest.mark.slow]", "off", 4],
          // A weaker mark beside a skip leaves the skip.
          [
            "import pytest\npytest.mark.skip(test_a)\ntest_a.pytestmark += [pytest.mark.skipif(False, reason='r')]",
            "off",
            4,
          ],
          ["import pytest\npytest.mark.skip(test_a)\npytest.mark.skipif(x, reason='r')(test_a)", "off", 4],
          [
            "import pytest\ntest_a.pytestmark = [pytest.mark.skip]\ntest_a.pytestmark = test_a.pytestmark + [pytest.mark.skipif(x, reason='r')]",
            "off",
            4,
          ],
          [
            "import pytest\ntest_a.pytestmark = [pytest.mark.skip]\ntest_a.pytestmark = [pytest.mark.skipif(x, reason='r')]",
            "maybe",
            5,
          ],
          // A key that is no name of the file, and a globals() that is not the builtin.
          ["globals()[b'metadata'] = None\nsetattr(test_a, b'x', 1)", null],
          ["globals()['test_a.__test__'] = False", null],
          ["globals()['test_a'] = None", "off", 3],
          ["if x:\n    del globals()['test_a']", "maybe", 4],
          ["def globals(): return {}\nglobals()['test_a'] = None", null],
          ["globals = globals\nglobals()['test_a'] = None", "off", 4],
          ["def setattr(*a): pass\nsetattr(test_a, '__test__', False)", null],
          // Entering the with may fail, and the handler goes on.
          ["try:\n    with cm():\n        test_a = None\nexcept ValueError:\n    pass", "maybe", 5],
          ["with cm():\n    test_a = None", "off", 4],
          [
            "def __getattr__(name):\n    if name.startswith('__te'):\n        return False\n    raise AttributeError(name)",
            "maybe",
          ],
          [
            `${Array.from({ length: 24 }, (_, i) => `${" ".repeat(i)}if True:\n`).join("")}${" ".repeat(24)}test_a = None`,
            "maybe",
            27,
          ],
          ["__getattr__ = lambda name: False", "off"],
          ["def __getattr__(name):\n    pass", "off"],
          ["def __getattr__(name):\n    if name == 'old':\n        return 1\n    raise AttributeError(name)", null],
          [
            "def __getattr__(name):\n    if name == '__test__':\n        return 0\n    raise AttributeError(name)",
            "off",
          ],
          [
            "def __getattr__(name):\n    if name == '__test__':\n        return flag()\n    raise AttributeError(name)",
            "maybe",
          ],
          // A coroutine and a generator are true, whatever the body returns.
          ["async def __getattr__(name):\n    return False", "maybe"],
          [
            "async def __getattr__(name):\n    if name == '__test__':\n        return False\n    raise AttributeError(name)",
            "maybe",
          ],
          ["def __getattr__(name):\n    if name == '__test__':\n        return False\n    yield name", "maybe"],
          [
            "def __getattr__(name):\n    if name == '__test__':\n        return False\n    def f(): yield 1\n    raise AttributeError(name)",
            "off",
          ],
          ["def f():\n    test_a = None", null],
          ["if False:\n    test_a = None", null],
          ["def __getattr__(name):\n    return False", "off"],
          ["def __getattr__(name):\n    return table[name]", "maybe"],
          ["def __getattr__(name):\n    raise AttributeError(name)", null],
        ] as const
      ).map(([line, state, at]) => [`${TEST}${line}\n`, state, state === null ? null : (at ?? 3)]),
    ],
    [
      "what later lines do to a test class",
      (
        [
          ["setattr(TestUser, '__test__', False)", "off"],
          ["setattr(TestUser, '__init__', f)", "off"],
          ["if True:\n    TestUser.__init__ = f", "off", 5],
          ["if x:\n    TestUser.__init__ = f", "maybe", 5],
          ["TestUser.__test__ = []\nTestUser.__test__ = True", null],
          ["import pytest\nTestUser.pytestmark = pytest.mark.skip", "off", 5],
          ["TestUser = None", "off"],
          ["TestUser = tag(TestUser)", null],
          ["TestUser.helper = 1", null],
          ["TestUser.__init__ = TestUser.__init__", null],
          ["TestUser.__test__ = []\nTestUser.__test__ = bool(1)", "maybe", 5],
          // A constructor put back or deleted again, each on its own.
          ["TestUser.__init__ = f\nTestUser.__init__ = object.__init__", null],
          ["TestUser.__init__ = f\ndel TestUser.__init__", null],
          ["TestUser.__init__ = f\nif x:\n    del TestUser.__init__", "off", 4],
          ["TestUser.__init__ = f\nTestUser.__new__ = f\ndel TestUser.__new__", "off", 4],
          ["TestUser.__new__ = f\nTestUser.__init__ = object.__init__", "off", 4],
          ["try:\n    with cm():\n        TestUser.__init__ = f\nexcept ValueError:\n    pass", "maybe", 6],
          ["if False:\n    TestUser.__init__ = f", null],
          ["import unittest\nunittest.skip('x')(TestUser)", "off", 5],
        ] as const
      ).map(([line, state, at]) => [`${cls("class TestUser:")}${line}\n`, state, state === null ? null : (at ?? 4)]),
    ],
    [
      "a base, a metaclass or a decorator of the same file",
      [
        [cls("class Base: pass\nclass TestUser(Base):", "", "Base.__test__ = False\n"), "off", 5],
        [
          cls(
            "class Base:\n    __test__ = False\nclass TestUser(Base):",
            "    __test__ = True\n",
            "del TestUser.__test__\n",
          ),
          "off",
          2,
        ],
        [cls("class M(type):\n    __test__ = False\nclass TestUser(metaclass=M):"), "off", 3],
        [
          cls("class M(type):\n    __test__ = False\nclass TestUser(metaclass=M):", "    __test__ = True\n"),
          null,
          null,
        ],
        [cls("class M(type): pass\nclass TestUser(metaclass=M):"), null, null],
        // A class made from this one before keeps its tests.
        [cls("class TestUser:", "", "class TestMore(TestUser): pass\nTestUser = None\n"), "maybe", 5],
        [cls("def off(c):\n    c.__test__ = False\n    return c\n@off\nclass TestUser:"), "maybe", 5],
        [cls("def tag(c):\n    c.tag = 1\n    return c\n@tag\nclass TestUser:"), null, null],
        [
          cls("import unittest\nclass TestUser(unittest.TestCase):", "    def run(self, result=None): pass\n"),
          "off",
          3,
        ],
        [cls("class TestUser(ApiTestCase):", "    def run(self, result=None): pass\n"), "maybe", 2],
        [cls("class TestUser(ApiCase):", "    def run(self, result=None): pass\n"), null, null],
        [
          cls("import unittest\nclass TestUser(unittest.TestCase):", "    run = lambda self, result=None: None\n"),
          "off",
          3,
        ],
        [
          cls(
            "import unittest\nclass Quiet(unittest.TestCase):\n    def run(self, result=None): pass\nclass TestUser(Quiet):",
          ),
          "off",
          3,
        ],
        // Python takes run from the first base that has one, and TestCase has.
        [
          cls("import unittest\nclass Cli:\n    def run(self): make()\nclass TestUser(unittest.TestCase, Cli):"),
          null,
          null,
        ],
        [
          cls(
            "import unittest\nclass Cli:\n    def run(self): make()\nclass Mine(unittest.TestCase): pass\nclass TestUser(Mine, Cli):",
          ),
          null,
          null,
        ],
        [
          cls("import unittest\nclass Cli:\n    def run(self): make()\nclass TestUser(Cli, unittest.TestCase):"),
          "off",
          3,
        ],
        // The base is the class its name stood for when the class was made.
        [
          cls(
            "import unittest\nclass Base: pass\nclass TestUser(Base, unittest.TestCase):",
            "",
            "class Base:\n    def run(self, result=None): pass\n",
          ),
          null,
          null,
        ],
        [cls("class Base: pass\nclass TestUser(Base):", "", "class Base:\n    __test__ = False\n"), null, null],
        [cls("class Base:\n    __test__ = False\nB = Base\nclass Base: pass\nclass TestUser(B):"), "off", 2],
        [cls("class Base:\n    __test__ = False\nclass Base(Base): pass\nclass TestUser(Base):"), "off", 2],
        // The constructor of a base, set later or deleted again.
        [cls("class Base: pass\nclass TestUser(Base):", "", "Base.__init__ = f\n"), "off", 5],
        [cls("class Base: pass\nclass TestUser(Base):", "", "Base.__init__ = f\ndel Base.__init__\n"), null, null],
        [
          cls(
            "class Base:\n    def __init__(self): pass\nclass TestUser(Base):",
            "",
            "TestUser.__init__ = f\ndel TestUser.__init__\n",
          ),
          "off",
          2,
        ],
        // A test is called, so a __call__ that goes past run may run it.
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): pass\n    def __call__(self, result=None): return super().run(result)\n",
          ),
          "maybe",
          3,
        ],
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): pass\n    def __call__(self, result=None): return self.run(result)\n",
          ),
          "off",
          3,
        ],
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): pass\n    def __call__(self, *a): return super().__call__(*a)\n",
          ),
          "off",
          3,
        ],
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): return super().run(result)\n    def __call__(self, *a): pass\n",
          ),
          "off",
          4,
        ],
        [
          cls(
            "import unittest\nclass Base(unittest.TestCase):\n    def __call__(self, *a): return super().run(*a)\nclass TestUser(Base):",
            "    def run(self, result=None): pass\n    def __call__(self, *a): return super().__call__(*a)\n",
          ),
          "maybe",
          5,
        ],
        // Of two bases that share one, Python looks at both before the shared one.
        [
          cls(
            "import unittest\nclass Root(unittest.TestCase):\n    def run(self, result=None): pass\nclass Left(Root): pass\nclass Right(Root):\n    def run(self, result=None): return unittest.TestCase.run(self, result)\nclass TestUser(Left, Right):",
          ),
          null,
          null,
        ],
        [
          cls(
            "import unittest\nclass Plain(unittest.TestCase): pass\nclass Quiet(unittest.TestCase):\n    def run(self, result=None): pass\nclass TestUser(Plain, Quiet):",
          ),
          "off",
          4,
        ],
        [
          cls(
            "import unittest\nfrom x import Mixin\nclass Quiet:\n    def run(self, result=None): pass\nclass TestUser(Mixin, Quiet, unittest.TestCase):",
          ),
          "maybe",
          4,
        ],
        [
          cls(
            "import unittest\nfrom x import Mixin\nclass TestUser(Mixin, unittest.TestCase):",
            "    def run(self, result=None): pass\n",
          ),
          "off",
          4,
        ],
        // It hands itself or the result on, so the tests may run.
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): self._go(result)\n",
          ),
          "maybe",
          3,
        ],
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): limited(self, result)\n",
          ),
          "maybe",
          3,
        ],
        [cls("def on(c):\n    c.__test__ = True\n    return c\n@on\nclass TestUser:"), null, null],
        // A base that another class may stand for.
        [
          cls(
            "try:\n    from ext import Api\nexcept ImportError:\n    class Api:\n        __test__ = False\nclass TestUser(Api):",
          ),
          "maybe",
          5,
        ],
        // What does not come through the guessed base stays sure.
        [cls("class Base:\n    __test__ = False\nclass X: pass\nX = X\nclass TestUser(Base, X):"), "off", 2],
        [cls("class Base: pass\nclass X: pass\nX = X\nclass TestUser(Base, X):"), null, null],
        // Off by its base, whether or not a later line sets a false value too.
        [
          cls("class Base:\n    __test__ = False\nclass TestUser(Base):", "", "if x:\n    TestUser.__test__ = None\n"),
          "off",
          2,
        ],
        [
          cls("class Base:\n    __test__ = False\nclass TestUser(Base):", "", "if x:\n    TestUser.__test__ = True\n"),
          "maybe",
          2,
        ],
        [cls("class N(type):\n    __test__ = False\nclass M(N): pass\nclass TestUser(metaclass=M):"), "off", 4],
        // A name of the class body stands before one of the module.
        [
          cls(
            "FLAG = False\nclass Base:\n    __test__ = False\nclass TestUser(Base):",
            "    FLAG = True\n    __test__ = FLAG\n",
          ),
          "maybe",
          6,
        ],
        // Many bases that something else may stand for do not hide a sure one.
        [
          cls(
            `class Base:\n    __test__ = False\n${Array.from({ length: 21 }, (_, i) => `class X${i}: pass\nX${i} = X${i}\n`).join("")}class TestUser(Base, ${Array.from({ length: 21 }, (_, i) => `X${i}`).join(", ")}):`,
          ),
          "off",
          2,
        ],
        // A constructor is sure, whatever a later line may do to __test__.
        [cls("class TestUser:", "    def __init__(self): pass\n", "TestUser.__test__ = f()\n"), "off", 2],
        [cls("class TestUser:", "    __test__ = f()\n    def __init__(self): pass\n"), "off", 3],
        [cls("class TestUser(ApiCase):", "    def run(self, result=None): return super().run(result)\n"), null, null],
        [cls("class TestUser:", "    def run(self): pass\n"), null, null],
        [cls("class TestUser:", "    vars()['__init__'] = f\n"), "off", 2],
      ],
    ],
    [
      "a base whose name stands for something else before or after the class is made",
      (
        [
          ["Base.__test__ = False\nclass TestUser(Base):", "class Base: pass\n", "off", 2],
          ["Base.__init__ = f\nclass TestUser(Base):", "class Base: pass\n", "off", 2],
          ["Base.__test__ = False\nclass TestUser(Base):", "Base = wrap(Base)\n", "off", 2],
          ["B = Base\nB.__test__ = False\nclass TestUser(Base):", "", "off", 3],
          ["class TestUser(Base):", "class Base: pass\nBase.__test__ = False\n", null],
          ["Base.__test__ = False\nif False:\n    class Base: pass\nclass TestUser(Base):", "", "off", 2],
          [
            "Base.__test__ = False\nif __name__ == '__main__':\n    class Base: pass\nclass TestUser(Base):",
            "",
            "off",
            2,
          ],
          ["Base.__test__ = False\nif True:\n    class Base: pass\nclass TestUser(Base):", "", null],
          ["Base.__test__ = False\nif x:\n    class Base: pass\nclass TestUser(Base):", "", "maybe", 2],
          ["Base.__test__ = False\nif x:\n    class Base: pass\nB = Base\nclass TestUser(B):", "", "maybe", 2],
          ["if 0:\n    Base = None\nBase.__test__ = False\nclass TestUser(Base):", "", "off", 4],
          [
            "Alias = Base\nclass Base(Alias): pass\nAlias = Base\nclass Base(Base):\n    def __init__(self): pass\nclass TestUser(Base):",
            "",
            "off",
            6,
          ],
          [`Base.__test__ = False\n${"Base = Base\n".repeat(30)}class TestUser(Base):`, "", "off", 2],
          // Put back from the name that kept it; one kept after the change is the changed one.
          ["kept = Base.__init__\nBase.__init__ = f\nBase.__init__ = kept\nclass TestUser(Base):", "", null],
          [
            "Base.__init__ = f\nkept = Base.__init__\nBase.__init__ = None\nBase.__init__ = kept\nclass TestUser(Base):",
            "",
            "off",
            2,
          ],
        ] as const
      ).map(([head, rest, state, at]) => [cls(`class Base: pass\n${head}`, "", rest), state, at ?? null]),
    ],
    [
      "many bases",
      (
        [
          ["class Base:\n    __test__ = False\n", "Base, ", "off", 2],
          ["class Base:\n    def __init__(self): pass\n", "Base, ", "off", 2],
          ["import unittest\nclass Base(unittest.TestCase):\n    def run(self, r): pass\n", "Base, ", "maybe", 3],
          ["", "", null],
          // A long chain is not read in order.
          [
            `class C0:\n    __test__ = False\n${Array.from({ length: 30 }, (_, i) => `class C${i + 1}(C${i}): pass\n`).join("")}`,
            "C30, ",
            "maybe",
            2,
          ],
        ] as const
      ).map(([base, first, state, at]) => [
        cls(
          `${base}${Array.from({ length: 25 }, (_, i) => `class X${i}: pass\n`).join("")}class TestUser(${first}${Array.from({ length: 25 }, (_, i) => `X${i}`).join(", ")}):`,
        ),
        state,
        at ?? null,
      ]),
    ],
    [
      "setattr and globals by another name, or beside something else of their name",
      (
        [
          ["", "setattr(TestUser, '__test__', False)", "off", 4],
          ["from builtins import setattr\n", "setattr(TestUser, '__test__', False)", "off", 5],
          ["from builtins import setattr as put\n", "put(TestUser, '__test__', False)", "off", 5],
          ["import builtins as b\n", "b.setattr(TestUser, '__test__', False)", "off", 5],
          ["put = setattr\n", "put(TestUser, '__test__', False)", "off", 5],
          ["", "type.__setattr__(TestUser, '__test__', False)", "off", 4],
          ["", "_ = setattr(TestUser, '__test__', False)", "off", 4],
          ["", "later = lambda: setattr(TestUser, '__test__', False)", null],
          ["", "globals()['__test__'] = False\nglobals = None", "off", 4],
          ["if False:\n    setattr = None\n", "setattr(TestUser, '__test__', False)", "off", 6],
          ["if x:\n    setattr = None\n", "setattr(TestUser, '__test__', False)", "maybe", 6],
          ["from x import setattr\n", "setattr(TestUser, '__test__', False)", "maybe", 5],
          ["setattr = make()\n", "setattr(TestUser, '__test__', False)", "maybe", 5],
          ["def f():\n    global setattr\n    setattr = None\n", "setattr(TestUser, '__test__', False)", "maybe", 7],
          ["def setattr(*a): pass\n", "setattr(TestUser, '__test__', False)", null],
          // A class of the file named as the owner of the builtin.
          ["class type:\n    def __setattr__(*a): pass\n", "type.__setattr__(TestUser, '__test__', False)", null],
          ["import builtins as b\nb = make()\n", "b.setattr(TestUser, '__test__', False)", "maybe", 6],
          ["", "x and setattr(TestUser, '__test__', False)", "maybe", 4],
          ["", "False and setattr(TestUser, '__test__', False)", null],
          ["", "True and setattr(TestUser, '__test__', False)", "off", 4],
          // The inner call runs first.
          ["", "setattr(TestUser, '__test__', setattr(TestUser, '__test__', True))", "maybe", 4],
          // What comes before it may fail, and the handler goes on.
          ["", "try:\n    f(g(), setattr(TestUser, '__test__', False))\nexcept ValueError:\n    pass", "maybe", 5],
          ["", "try:\n    x = setattr(TestUser, '__test__', False)\nexcept ValueError:\n    pass", "off", 5],
          ["", "f(g(), setattr(TestUser, '__test__', False))", "off", 4],
          ["def setattr(*a): pass\ndel setattr\n", "setattr(TestUser, '__test__', False)", "off", 6],
        ] as const
      ).map(([before, line, state, at]) => [cls(`${before}class TestUser:`, "", `${line}\n`), state, at ?? null]),
    ],
    [
      "globals() in the body of a class",
      [
        [cls("class TestUser:", "    globals()['__test__'] = False\n"), "off", 1],
        [`${TEST}class A:\n    class B:\n        globals()['test_a'] = None\n`, "off", 3],
        [`${TEST}class A:\n    if x:\n        globals()['test_a'] = None\n`, "maybe", 3],
        [`${TEST}class A:\n    vars()['test_a'] = None\n`, null, null],
      ],
    ],
    [
      "marks kept in a name",
      (
        [
          ["pytest.mark.skip(test_a)\nmarks = test_a.pytestmark\ntest_a.pytestmark = marks", "off", 4],
          ["pytest.mark.skip(test_a)\nm = test_a.pytestmark\nn = [*m]\ntest_a.pytestmark = n", "off", 4],
          ["SKIP = pytest.mark.skip\ntest_a.pytestmark = [SKIP]", "off", 5],
          ["ALL = [pytest.mark.skip]\ntest_a.pytestmark = [*ALL]", "off", 5],
          ["if x:\n    M = pytest.mark.skip\nelse:\n    M = pytest.mark.slow\ntest_a.pytestmark = M", "maybe", 8],
          ["test_a.pytestmark = [pytest.mark.skip]\ntest_a.pytestmark = make()", "maybe", 4],
          ["SLOW = pytest.mark.slow\npytest.mark.skip(test_a)\ntest_a.pytestmark = [SLOW]", null],
          ["same = pytest.mark.skip(test_a)", "off", 4],
        ] as const
      ).map(([lines, state, at]) => [`import pytest\n${TEST}${lines}\n`, state, at ?? null]),
    ],
    [
      "a module `__getattr__` beside a `__test__` that a line may bind",
      (
        [
          ["if True:\n    __test__ = True", "maybe"],
          ["__test__ = True\ndel __test__", "off"],
          ["if False:\n    __test__ = True", "off"],
          ["for _ in ():\n    __test__ = False", "off"],
        ] as const
      ).map(([line, state]) => [`def __getattr__(name):\n    return False\n${line}\n${TEST}`, state, 1]),
    ],
    [
      "the run and the __call__ of a TestCase",
      (
        [
          // Only what takes run or debug from a base goes past the run of the class.
          ["import logging", "logging.debug(self); return super().__call__(*a)", "off"],
          ["import subprocess", "subprocess.run(['x']); return super().__call__(*a)", "off"],
          ["", "getattr(self, 'x', None); return super().__call__(*a)", "off"],
          ["", "base = super(); return base.run(*a)", "maybe"],
          ["", "return getattr(super(), 'run')(*a)", "maybe"],
          ["", "getattr(self, self._testMethodName)()", "maybe"],
          ["", "self.debug()", "maybe"],
        ] as const
      ).map(([before, body, state]) => [
        cls(
          `import unittest\n${before}\nclass TestUser(unittest.TestCase):`,
          `    def run(self, result=None): pass\n    def __call__(self, *a): ${body}\n`,
        ),
        state,
        4,
      ]),
    ],
    [
      "a run behind a TestCase that goes on to the next one",
      (
        [
          ["unittest.TestCase", "unittest.IsolatedAsyncioTestCase, Quiet", "off"],
          ["unittest.TestCase", "ApiTestCase, Quiet", "maybe"],
          // Not made from TestCase, so TestCase and its run come first.
          ["object", "unittest.IsolatedAsyncioTestCase, Quiet", null],
          ["object", "ApiTestCase, Quiet", null],
        ] as const
      ).map(([base, bases, state]) => [
        cls(
          `import unittest\nfrom x import ApiTestCase\nclass Quiet(${base}):\n    def run(self, result=None): pass\nclass TestUser(${bases}):`,
        ),
        state,
        state === null ? null : 4,
      ]),
    ],
    [
      "a base that a line which may not run chooses",
      (
        [
          ["Base = Real\nif x:\n    Base = Skipped", "maybe"],
          ["if x:\n    Base = Real\nelse:\n    Base = Skipped", "maybe"],
          ["if x:\n    Base = Real\nelse:\n    Base = Skipped\nB = Base\nBase = B", "maybe"],
          ["Base = object\nif x:\n    Base = Skipped", "maybe"],
          ["try:\n    Base = Real\nexcept ImportError:\n    Base = Skipped", "maybe"],
          ["Base = Real\nfor _ in ():\n    Base = Skipped", "maybe"],
          ["if x:\n    class Base: pass\nelse:\n    class Base(Skipped): pass", "maybe"],
          ["Base = Real\nBase = Skipped", "off"],
          ["Base = Skipped\nBase = Real", null],
          // Whichever it is, it is off.
          ["if x:\n    Base = Skipped\nelse:\n    class Base(Skipped): pass", "off"],
          ["if x:\n    Base = Skipped", "off"],
          // The two names change places in one line.
          ["A = Skipped\nA, Base = Real, A", "off"],
          // A later line does not change what the class was made from.
          ["Base = Skipped", "off", "del Base\nfor Base in (): pass\n"],
        ] as const
      ).map(([lines, state, rest]) => [
        cls(`class Skipped:\n    __test__ = False\nclass Real: pass\n${lines}\nclass TestUser(Base):`, "", rest ?? ""),
        state,
        state === null ? null : 2,
      ]),
    ],
    [
      "a run of a base that a line which may not run chooses",
      (
        [
          ["Base = Quiet\nif x:\n    Base = unittest.TestCase", "maybe"],
          ["Base = Loud\nif x:\n    Base = Quiet", "maybe"],
          ["if x:\n    Base = Quiet\nelse:\n    class Base(Quiet): pass", "off"],
          ["Base = Loud", null],
        ] as const
      ).map(([lines, state]) => [
        cls(
          `import unittest\nclass Quiet(unittest.TestCase):\n    def run(self, result=None): pass\nclass Loud(unittest.TestCase): pass\n${lines}\nclass TestUser(Base):`,
        ),
        state,
        state === null ? null : 3,
      ]),
    ],
    [
      "a constructor beside a base that is one of two empty classes",
      [
        [
          cls("class Base: pass\nif x:\n    class Base: pass\nclass TestUser(Base):", "    def __init__(self): pass\n"),
          "off",
          5,
        ],
      ],
    ],
    [
      "a constructor kept in a name and put back",
      (
        [
          ["kept = TestUser.__init__\nTestUser.__init__ = f\nTestUser.__init__ = kept\ndel kept", null],
          ["kept = TestUser.__init__; TestUser.__init__ = f; TestUser.__init__ = kept", null],
          ["kept = getattr(TestUser, '__init__')\nTestUser.__init__ = f\nTestUser.__init__ = kept", null],
          ["kept = TestUser.__init__\ntry:\n    TestUser.__init__ = f\nfinally:\n    TestUser.__init__ = kept", null],
          // It kept one that is there.
          [
            "TestUser.__init__ = f; kept = TestUser.__init__; del TestUser.__init__; TestUser.__init__ = kept",
            "off",
            6,
          ],
          ["Base.__init__ = f\nkept = TestUser.__init__\ndel Base.__init__\nTestUser.__init__ = kept", "off", 6],
          // The class keeps what the base gave it before.
          ["kept = TestUser.__init__\nBase.__init__ = f\nTestUser.__init__ = kept", null],
        ] as const
      ).map(([lines, state, at]) => [
        cls("class Base: pass\nclass TestUser(Base):", "", `f = len\n${lines}\n`),
        state,
        at ?? null,
      ]),
    ],
    [
      "a constructor of a base kept in a name, and set on the class",
      [
        [
          cls(
            "class Base:\n    def __init__(self): pass\nclass TestUser(Base):",
            "",
            "kept = TestUser.__init__\ndel Base.__init__\nTestUser.__init__ = kept\n",
          ),
          "off",
          2,
        ],
      ],
    ],
    [
      "marks put back, and marks that leave the function alone",
      (
        [
          ["pytest.mark.skip(test_a)\nm = test_a.pytestmark\ntest_a.pytestmark = []\ntest_a.pytestmark = m", "maybe"],
          ["pytest.mark.skip(test_a)\nm = test_a.pytestmark\ndel test_a.pytestmark\ntest_a.pytestmark = m", "maybe"],
          ["pytest.mark.skip(test_a)\ntest_a.pytestmark = [pytest.mark.xfail(run=False)]", "maybe"],
          ["slow = unittest.skip('slow')(test_a)", null],
          ["unittest.skipIf(x, 'slow')(test_a)", null],
          ["later = unittest.skip('slow')\nlater(test_a)", null],
          ["test_a = unittest.skip('slow')(test_a)", "off"],
        ] as const
      ).map(([lines, state]) => [`import pytest, unittest\n${TEST}${lines}\n`, state, state === null ? null : 4]),
    ],
    [
      "a __call__ that takes run from another name of the TestCase, and a run bound to a function",
      [
        ...(
          [
            ["from unittest import TestCase as Case", "return Case.run(self, *a)"],
            ["Case = unittest.TestCase", "return Case.run(self, *a)"],
            ["", "a = super(); b = a; c = b; return c.run()"],
          ] as const
        ).map(([before, body]): [string, "maybe", number] => [
          cls(
            `import unittest\n${before}\nclass TestUser(unittest.TestCase):`,
            `    def run(self, result=None): pass\n    def __call__(self, *a): ${body}\n`,
          ),
          "maybe",
          4,
        ]),
        [
          cls(
            "import unittest\ndef noop(self, result=None): pass\nclass TestUser(unittest.TestCase):",
            "    run = noop\n",
          ),
          "off",
          4,
        ],
      ],
    ],
    [
      "a class inside another class sees the builtins, not the names around it",
      [["class TestUser:\n    vars = None\n    class TestIn:\n        vars()['x'] = 1\n", null, null]],
    ],
    [
      "a constructor in a mixin, by what the TestCase that inherits it says of itself",
      (
        [
          ["class Real(TestUser, TestCase): pass\n", "maybe"],
          ["class Real(TestUser, TestCase): pass\nReal.__test__ = HAS_DB\n", "maybe"],
          ["class Real(TestUser, TestCase): pass\nReal.__test__ = True\n", "maybe"],
          ["class Real(TestUser, TestCase): pass\nReal.__test__ = []\ndel Real.__test__\n", "maybe"],
          ["class Real(TestUser, TestCase):\n    __test__ = True\n", "maybe"],
          ["class Real(TestUser, TestCase):\n    __test__ = HAS_DB\n", "maybe"],
          ["class Real(TestUser, TestCase):\n    if HAS_DB:\n        __test__ = False\n", "maybe"],
          // It never runs them: the finding stays at its full level.
          ["class Real(TestUser, TestCase):\n    __test__ = False\n", "off"],
          ["class Real(TestUser, TestCase):\n    __test__ = []\n", "off"],
          ["class Real(TestUser, TestCase): pass\nReal.__test__ = False\n", "off"],
          ["class Real(TestUser, TestCase): pass\nReal.__test__ = []\n", "off"],
          ["class Real(TestUser, TestCase): pass\ndel Real\n", "off"],
        ] as const
      ).map(([rest, state]) => [cls("class TestUser:", "    def __init__(self): pass\n", rest), state, 2]),
    ],
    [
      "a test replaced by a call around a skip of it",
      (
        [
          ["test_a = pytest.mark.slow(unittest.skip('slow')(test_a))", "off"],
          ["test_a = same(unittest.skip('slow')(test_a))", "off"],
          ["test_a = pytest.mark.slow(pytest.fixture(test_a))", "off"],
          ["test_a = pytest.mark.slow(unittest.skipIf(x, 'slow')(test_a))", "maybe"],
          ["test_a = unittest.skip('slow')(pytest.mark.db(test_a))", "off"],
          ["test_a = unittest.skip('slow')(test_a) if True else test_a", "off"],
          // The second is made from what the first left.
          ["test_a = unittest.skip('slow')(test_a); test_a = unittest.skipIf(x, 'slow')(test_a)", "off"],
          // It may still be the test.
          ["test_a = unittest.skip('slow')(test_a) if x else test_a", "maybe"],
          ["other = pytest.mark.slow(unittest.skip('slow')(test_a))", null],
          ["test_a = pytest.mark.slow(pytest.mark.db(test_a))", null],
        ] as const
      ).map(([line, state]) => [`import pytest, unittest\n${TEST}${line}\n`, state, state === null ? null : 4]),
    ],
    [
      "a mark under a name that an import had, or that is called for a reason",
      (
        [
          ["skip = pytest.mark.skip", "skip(test_a)", "off"],
          ["skip = pytest.mark.skip", "skip(reason='slow')(test_a)", "off"],
          ["later = pytest.mark.skip", "later(reason='slow')(test_a)", "off"],
          ["skip = pytest.mark.slow", "skip(test_a)", null],
          ["later = skip", "later('slow')(test_a)", null],
          ["skip = skip('slow')", "test_a = skip(test_a)", "off"],
          ["if x: skip = pytest.mark.slow", "skip(test_a)", "maybe"],
          // Only the lines above count.
          ["", "skip('slow')(test_a); skip = pytest.mark.skip", null],
          ["pytest = pytest", "pytest.mark.skip(test_a)", "off"],
          // Without pytest the file has no marks at all.
          ["if not pytest: pytest = None", "pytest.mark.skip(test_a)", "off"],
          ["pytest = None", "test_a.pytestmark = pytest.mark.skip", "off"],
          ["", "skip('slow')(test_a)", null],
        ] as const
      ).map(([bound, line, state]) => [
        `import pytest\nfrom unittest import skip\n${bound}\n${TEST}${line}\n`,
        state,
        state === null ? null : 6,
      ]),
    ],
    [
      "a base that a line in a with or a try binds",
      (
        [
          ["with x:\n    class Base:\n        __test__ = False", "off", 5],
          ["try:\n    class Base:\n        __test__ = False\nfinally:\n    pass", "off", 5],
          ["try:\n    pass\nfinally:\n    class Base:\n        __test__ = False", "off", 7],
          ["with x:\n    Base = Off", "off", 1],
          // What comes before may have failed.
          ["with x:\n    y()\n    class Base:\n        __test__ = False", "maybe", 6],
          ["try:\n    y()\nexcept E:\n    class Base:\n        __test__ = False", "maybe", 7],
          // The class it had before may still be the base.
          ["Base = Off\nwith x:\n    class Base: pass", "maybe", 1],
        ] as const
      ).map(([lines, state, at]) => [
        cls(`class Off: __test__ = False\nclass Base: pass\n${lines}\nclass TestUser(Base):`),
        state,
        at,
      ]),
    ],
    [
      "an attribute kept and replaced in one statement",
      (
        [
          ["kept, TestUser.run = TestUser.run, f\nTestUser.run = kept", null],
          ["kept, _ = TestUser.run, setattr(TestUser, 'run', f)\nTestUser.run = kept", null],
          // It kept the new one.
          ["_, kept = setattr(TestUser, 'run', f), TestUser.run\nTestUser.run = kept", "off"],
          ["kept, TestUser.run = TestUser.run, f\nTestUser.run, kept = kept, TestUser.run\nTestUser.run = kept", "off"],
        ] as const
      ).map(([lines, state]) => [
        cls("import unittest\ndef f(self, result=None): pass\nclass TestUser(unittest.TestCase):", "", `${lines}\n`),
        state,
        state === null ? null : 6,
      ]),
    ],
    [
      "a run that calls a debug or a run of something else",
      (
        [
          ["logging.debug('quiet')", "off"],
          ["subprocess.run(['true'])", "off"],
          ["logging.debug('%s', self)", "maybe"],
          ["asyncio.run(self.go(result))", "maybe"],
          ["logging.debug('go'); return super().run(result)", null],
          ["return Base.run(self, result)", null],
          ["return Base.run(self, result=result)", null],
          ["self.debug()", null],
          ["go = unittest.TestCase.run; go(self, result)", null],
          // The test under another name, or in a tuple.
          ["args = (self, result); return Base.run(*args)", null],
          ["test = self; Base.run(test, unittest.TestResult())", null],
          ["test, res = self, result; return Base.run(test, res)", null],
          ["args = (); args += (self, result); Base.run(*args)", null],
          ["box = {}; box['test'] = self; Base.run(box['test'], result)", null],
          ["[Base.run(test, result) for test in [self]]", null],
          ["\n        for test in (self,): Base.run(test, result)", null],
          ["x = result; logging.debug(x)", "maybe"],
        ] as const
      ).map(([body, state]) => [
        cls(
          "import asyncio, logging, subprocess, unittest\nclass Base(unittest.TestCase): pass\nclass TestUser(Base):",
          `    def run(self, result=None): ${body}\n`,
        ),
        state,
        state === null ? null : 4,
      ]),
    ],
    [
      "a setattr or a getattr that the file gives another value",
      (
        [
          ["call((setattr := noop), setattr(TestUser, '__test__', False))", "maybe"],
          ["call(setattr(TestUser, '__test__', False), (setattr := noop))", "off"],
          ["call((setattr := setattr), setattr(TestUser, '__test__', False))", "off"],
          ["call(0 and (setattr := noop), setattr(TestUser, '__test__', False))", "off"],
          ["call(lambda: (setattr := noop), setattr(TestUser, '__test__', False))", "off"],
          ["TestUser.__init__ = noop; kept = getattr(TestUser, '__init__'); TestUser.__init__ = kept", "off"],
        ] as const
      ).map(([line, state]) => [cls("class TestUser:", "", `${line}\n`), state, 4]),
    ],
    [
      "a run put back by a getattr of the file",
      [
        [
          cls(
            "import unittest\ndef getattr(*a): return unittest.TestCase.run\nclass TestUser(unittest.TestCase):",
            "",
            "TestUser.run = lambda *a: None\nkept = getattr(TestUser, 'run')\nTestUser.run = kept\n",
          ),
          "maybe",
          6,
        ],
        // It may answer the run that the class has.
        [
          cls(
            "import unittest\ndef getattr(*a): return unittest.TestCase.run\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): pass\n",
            "kept = getattr(TestUser, 'run')\nTestUser.run = kept\n",
          ),
          "maybe",
          4,
        ],
        // Or the one of its base.
        [
          cls(
            "getattr = getattr\nclass Base:\n    def __init__(self): pass\nclass TestUser(Base):",
            "",
            "kept = getattr(TestUser, '__init__')\nTestUser.__init__ = object.__init__\nTestUser.__init__ = kept\n",
          ),
          "maybe",
          3,
        ],
        // Below the line that calls it nothing counts.
        [
          cls(
            "import unittest\nclass TestUser(unittest.TestCase):",
            "    def run(self, result=None): pass\n",
            "kept = getattr(TestUser, 'run')\nTestUser.run = lambda s, r: s.go(r)\nTestUser.run = kept\ngetattr = getattr\n",
          ),
          "off",
          3,
        ],
      ],
    ],
    [
      "a mark under a name that is bound again near it",
      (
        [
          ["skip, test_a = same, skip('slow')(test_a)", "off"],
          ["if x: skip = same\ntest_a = skip('slow')(test_a)", "maybe"],
          [`${"if x: skip = same\n".repeat(25)}test_a = skip('slow')(test_a)`, "maybe"],
          // The second time round the name is the mark.
          ["s = pytest.mark.slow\nfor _ in y:\n    s(test_a); s = pytest.mark.skip", "maybe"],
          ["s = pytest.mark.slow\nwhile y:\n    test_a.pytestmark = [s]\n    s = pytest.mark.skip", "maybe"],
          ["marks = [pytest.mark.skip]\nmarks += [pytest.mark.slow]\ntest_a.pytestmark = marks", "maybe"],
          ["marks = [pytest.mark.slow]\nmarks += [pytest.mark.skip]\ntest_a.pytestmark = marks", "maybe"],
          ["marks = []\ntest_a.pytestmark = marks; marks += [pytest.mark.skip]", "maybe"],
          ["marks = []\ntest_a.pytestmark = marks; marks = []; marks += [pytest.mark.skip]", null],
          // What cannot be read may still be the mark.
          ["skip = functools.partial(skip, 'slow')\ntest_a = skip()(test_a)", "maybe"],
          ["skip = [skip][0]\ntest_a = skip('slow')(test_a)", "maybe"],
          ["s = pytest.mark.skip\ns = [s][0]\ns(test_a)", "maybe"],
        ] as const
      ).map(([lines, state]) => [
        `import functools, pytest\nfrom unittest import skip\n${TEST}${lines}\n`,
        state,
        state === null ? null : 5 + lines.split("\n").findIndex((line) => /test_a/.test(line)),
      ]),
    ],
    [
      "a function of the file named fixture, and pytest's",
      [
        [`def fixture(f): return f\n${TEST}test_a = wrap(fixture(test_a))\n`, null, null],
        [`from pytest import fixture\n${TEST}test_a = wrap(fixture(test_a))\n`, "off", 4],
        [`import pytest\nfixture = pytest.fixture\n${TEST}test_a = fixture(test_a)\n`, "off", 5],
        [`from pytest import fixture\nfixture = fixture\n${TEST}test_a = fixture(test_a)\n`, "off", 5],
        [`import pytest\npytest = pytest\n${TEST}test_a = pytest.fixture(test_a)\n`, "off", 5],
        [`from pytest import fixture\nif x: fixture = same\n${TEST}test_a = fixture(test_a)\n`, "maybe", 5],
      ],
    ],
    [
      "a base that each branch switches off, beside many bound in a try",
      [
        [
          cls(
            `if x:\n    class A: __test__ = False\nelse:\n    class A: __test__ = False\n${["B", "C", "D", "E"]
              .map((name) => `def ${name}(): pass\ntry:\n    class ${name}: pass\nfinally:\n    pass\n`)
              .join("")}class TestUser(A, B, C, D, E):`,
          ),
          "off",
          4,
        ],
      ],
    ],
  ])(
    "%s",
    async (_label, cases) => {
      requirePython();
      expect(await readings(cases.map(([text]) => text))).toEqual(cases);
    },
    SLOW,
  );
});
