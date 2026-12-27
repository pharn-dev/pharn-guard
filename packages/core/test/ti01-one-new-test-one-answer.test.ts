import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: a new test that already stands for a renamed test of its own file must not also stand for the only test of a
// deleted test file, or one new test clears two removed ones.

describe("TI01: a new test answers for one removed test", () => {
  it("blocks the deleted file when its only counterpart already answers a rename", () => {
    const report = checkTree(treeFixture("TI01/block-new-test-answers-rename"));
    expect(signalsOf(report, "TI02")).toEqual([]);
    expect(signalsOf(report, "TI01")).toEqual([expect.stringMatching(/^block test\/checkout\.test\.ts:/)]);
  });

  it("keeps the deleted file at info when the change adds a new test for each removed one", () => {
    const report = checkTree(treeFixture("TI01/info-new-tests-answer-both"));
    expect(signalsOf(report, "TI02")).toEqual([]);
    expect(signalsOf(report, "TI01")).toEqual([
      expect.stringMatching(/^info test\/checkout\.test\.ts:.*is found again/),
    ]);
  });
});
