import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: a test command whose words stay in the step but no longer run (a heredoc, a string, a line after `exit 0`),
// and a Python wrapper with a verbosity option before the runner (`poetry run -q pytest`), which was no test command.

const CHANGED = "A step's test command was changed to one Pharn Guard cannot read as the same test run.";
const CI = ".github/workflows/ci.yml";

describe("TI11: a test command that no longer runs", () => {
  it.each([
    ["block-command-into-heredoc", 9],
    ["block-command-into-string", 11],
    ["block-command-after-exit", 11],
    ["block-command-after-inline-exit", 9],
    ["block-poetry-quiet-removed", 9],
  ])("%s", (name, line) => {
    const report = checkTree(treeFixture(`TI11/${name}`));
    expect(signalsOf(report, "TI11")).toEqual([`block ${CI}:${line} ${CHANGED}`]);
    expect(report.verdict).toBe("fail");
  });

  it.each([
    "pass-heredoc-unchanged",
    "pass-heredoc-became-command",
    "pass-guarded-exit-before-command",
    "pass-poetry-quiet-added",
    "pass-poetry-quiet-to-uv-quiet",
  ])("%s gives nothing", (name) => {
    expect(signalsOf(checkTree(treeFixture(`TI11/${name}`)), "TI11")).toEqual([]);
  });

  it("does not see it in a workflow whose copies are not read (docs/LIMITS.md)", () => {
    const report = checkTree(treeFixture("TI11/block-command-after-exit"), "block", false);
    expect(signalsOf(report, "TI11")).toEqual([]);
  });
});
