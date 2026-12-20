import { check, pythonTestIndexFromRun, pythonTestSourceFiles, type TestSources } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { indexPythonTests } from "../src/pythonIndex.js";

function pyDiff(path: string, base: string, head: string): string {
  const oldLines = base.split("\n");
  const newLines = head.split("\n");
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

async function runPythonCheck(base: string, head: string, mode: "block" | "warn" = "block") {
  const path = "tests/test_calc.py";
  const testSources: TestSources = {
    base: { files: [{ path, text: base }], dropped: [] },
    head: { files: [{ path, text: head }], dropped: [] },
  };
  const run = await indexPythonTests(pythonTestSourceFiles(testSources));
  expect(run.available, run.available ? "python available" : `${run.reason}: ${run.detail}`).toBe(true);
  const pythonTestIndex = pythonTestIndexFromRun(testSources, run);
  return check({
    version: "0.17.0",
    coverage: { files: [] },
    diff: { text: pyDiff(path, base, head) },
    threshold: null,
    repoFiles: [path, "calc.py"],
    testIntegrityMode: { input: mode },
    testSources,
    pythonTestIndex,
  });
}

describe("CORE-1245: Python AST self-comparison in TI17", () => {
  it.each([
    ["pytest assert f(x) == f(x)", "def test_sub():\n    assert sub(3, 2) == sub(3, 2)"],
    ["pytest assert is on an attribute", "def test_sub():\n    assert cfg.value is cfg.value"],
    ["pytest assert is on a subscript", "def test_sub():\n    assert items[0] is items[0]"],
    ["unittest assertIs on a name", "def test_sub(self):\n    self.assertIs(result, result)"],
    [
      "pytest with parens and comments",
      "def test_sub():\n    assert (sub((3), (2))) == (\n        # expected\n        sub(3, 2)\n    )",
    ],
    ["pytest outer parens", "def test_sub():\n    assert (sub(3, 2) == sub(3, 2))"],
    ["pytest.approx", "import pytest\ndef test_sub():\n    assert sub(3, 2) == pytest.approx(sub(3, 2))"],
    ["unittest assertEqual", "def test_sub(self):\n    self.assertEqual(sub(3, 2), sub(3, 2))"],
    ["unittest keyword args", "def test_sub(self):\n    self.assertEqual(first=sub(3, 2), second=sub(3, 2))"],
    ["unittest assertListEqual", "def test_sub(self):\n    self.assertListEqual(build(x), build(x))"],
  ])("blocks %s", async (_name, head) => {
    const base = "def test_sub():\n    assert sub(3, 2) == 1";
    const report = await runPythonCheck(base, head, "block");
    expect(report.verdict).toBe("fail");
    expect(report.testIntegrity.signals.filter((s) => s.id === "TI17")).toMatchObject([
      { id: "TI17", severity: "block", path: "tests/test_calc.py" },
    ]);
  });

  it.each([
    ["honest oracle", "def test_fast():\n    assert fast(x) == reference(x)"],
    ["different args", "def test_sub():\n    assert sub(3, 2) == sub(2, 1)"],
    ["int vs bool", "def test_sub():\n    assert f(1) == f(True)"],
    ["1-tuple vs value", "def test_sub():\n    assert (x,) == x"],
    ["negated !=", "def test_sub():\n    assert sub(3, 2) != sub(3, 2)"],
    ["negated is not", "def test_sub():\n    assert sub(3, 2) is not sub(3, 2)"],
    ["walrus operator", "def test_sub():\n    assert (v := next(it)) == (v := next(it))"],
    ["bare scalar literal (left to TI06)", "def test_sub():\n    assert 1 == 1"],
    ["singleton identity test (assert is on a call)", "def test_sub():\n    assert get_config() is get_config()"],
    ["identity on a call (assertIs)", "def test_sub(self):\n    self.assertIs(make(), make())"],
    ["identity on an operator (assert is)", "def test_sub():\n    assert a + 0 is a + 0"],
    ["identity on a list literal (assert is)", "def test_sub():\n    assert [a] is [a]"],
  ])("does not emit TI17 for %s", async (_name, head) => {
    const base = "def test_sub():\n    assert sub(3, 2) == 1";
    const report = await runPythonCheck(base, head, "block");
    expect(report.testIntegrity.signals.filter((s) => s.id === "TI17")).toEqual([]);
  });

  it("does not flag a pre-existing Python self-comparison that was only reformatted", async () => {
    const base = "def test_sub():\n    assert sub(3, 2) == sub(3, 2)";
    const head = "def test_sub():\n    assert (\n        sub(3, 2)\n        == sub(3, 2)\n    )";
    const report = await runPythonCheck(base, head, "block");
    expect(report.testIntegrity.signals.filter((s) => s.id === "TI17")).toEqual([]);
  });
});
