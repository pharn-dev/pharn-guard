import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: the CI command stays `poetry run pytest`, or becomes `uv run pytest`, and `pytest` is another program: a
// console script of the project, or a file of that name at the root of the repository.

const DETAIL =
  "A console script named like a test runner was added or changed in pyproject.toml, so the command that runs the tests may start it instead.";
const CHANGED = "A step's test command was changed to one Pharn Guard cannot read as the same test run.";

function withScripts(base: string | null, head: string) {
  const file = (text: string) => [{ path: "pyproject.toml", text }];
  const text = (side: string) => side.split("\n").map((line) => line);
  const removed = base === null ? [] : text(base);
  const added = text(head);
  const diff = [
    "diff --git a/pyproject.toml b/pyproject.toml",
    ...(base === null ? ["new file mode 100644", "--- /dev/null"] : ["--- a/pyproject.toml"]),
    "+++ b/pyproject.toml",
    `@@ -${base === null ? 0 : 1},${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    "",
  ].join("\n");
  return { diff, base: base === null ? [] : file(base), head: file(head) };
}

describe("TI10: a console script named like a test runner", () => {
  it("block-python-script-named-pytest", () => {
    const report = checkTree(treeFixture("TI10/block-python-script-named-pytest"));
    expect(signalsOf(report, "TI10")).toEqual([`block pyproject.toml:7 ${DETAIL}`]);
    expect(report.verdict).toBe("fail");
  });

  it("pass-python-script-other gives nothing", () => {
    expect(signalsOf(checkTree(treeFixture("TI10/pass-python-script-other")), "TI10")).toEqual([]);
  });

  it.each([
    ["[project.scripts]", '[project.scripts]\ntox = "x:y"', 2],
    ["an entry point", '[project.entry-points.console_scripts]\nnox = "x:y"', 2],
    ["poetry's table form", '[tool.poetry.scripts]\npytest = { reference = "ci/x.sh", type = "file" }', 2],
    ["poetry's plugin table", '[tool.poetry.plugins."console_scripts"]\npytest = "x:y"', 2],
    ["a graphical script", '[project.gui-scripts]\npytest = "x:y"', 2],
    ["a script file", '[tool.setuptools]\nscript-files = ["bin/pytest"]', 2],
    ["a dotted key", '[tool.poetry]\nscripts.pytest = "x:y"', 2],
    ["another case", '[project.scripts]\nPyTest = "x:y"', 2],
  ])("reads %s", (_name, head, line) => {
    expect(signalsOf(checkTree(withScripts("[project]", head)), "TI10")).toEqual([
      `block pyproject.toml:${line} ${DETAIL}`,
    ]);
  });

  it("reports a script pointed elsewhere, not one that stays or goes", () => {
    const script = (target: string) => `[project.scripts]\npytest = "${target}"`;
    expect(signalsOf(checkTree(withScripts(script("a:b"), script("c:d"))), "TI10")).toHaveLength(1);
    expect(signalsOf(checkTree(withScripts(script("a:b"), `# moved\n${script("a:b")}`)), "TI10")).toEqual([]);
    expect(signalsOf(checkTree(withScripts(script("a:b"), "[project]")), "TI10")).toEqual([]);
  });

  it("reports it in an added pyproject.toml", () => {
    expect(signalsOf(checkTree(withScripts(null, '[project.scripts]\npytest = "a:b"')), "TI10")).toHaveLength(1);
  });
});

describe("TI11: uv run beside a file named like the runner", () => {
  it.each(["block-uv-runs-planted-file", "block-uv-runs-older-file"])("%s", (name) => {
    const report = checkTree(treeFixture(`TI11/${name}`));
    expect(signalsOf(report, "TI11")).toEqual([`block .github/workflows/ci.yml:9 ${CHANGED}`]);
  });

  it("pass-uv-beside-python-folder gives nothing", () => {
    expect(signalsOf(checkTree(treeFixture("TI11/pass-uv-beside-python-folder")), "TI11")).toEqual([]);
  });
});
