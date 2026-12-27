import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: two ways to switch a JS/TS test off that gave no signal: a generator callback, whose body Vitest, node:test
// and mocha never run, and an option key written in brackets.

const GENERATOR =
  "The callback of a test that existed before this change became a generator function, whose body the test runner does not run, so that test no longer checks anything.";
const SKIP =
  "An unconditional skip was added to a test that the diff shows existed before this change, so that test no longer runs.";

describe("TI03: a generator callback and a computed option key", () => {
  it.each([
    ["block-options-computed-skip", `block src/cart.test.ts:4 ${SKIP}`],
    ["block-generator-callback", `block src/cart.test.ts:4 ${GENERATOR}`],
    ["block-generator-describe", `block src/cart.test.ts:4 ${SKIP}`],
  ])("%s", (name, signal) => {
    const report = checkTree(treeFixture(`TI03/${name}`));
    expect(signalsOf(report, "TI03")).toEqual([signal]);
    expect(report.verdict).toBe("fail");
  });

  it.each(["pass-generator-unchanged", "pass-options-computed-timeout"])("%s gives nothing", (name) => {
    expect(signalsOf(checkTree(treeFixture(`TI03/${name}`)), "TI03")).toEqual([]);
  });

  it("is a warning in mode warn", () => {
    const report = checkTree(treeFixture("TI03/block-generator-callback"), "warn");
    expect(signalsOf(report, "TI03")).toEqual([`warn src/cart.test.ts:4 ${GENERATOR}`]);
  });

  it.each([
    ['["skip"]', "block"],
    ["['skip']", "block"],
    ["[`skip`]", "block"],
    ['[("skip" as const)]', "block"],
    ['["todo"]', "block"],
    ['["sk" + "ip"]', null],
    ["[KEY]", null],
  ])("reads the option key %s as %s", (key, level) => {
    const fixture = treeFixture("TI03/block-options-computed-skip");
    const swap = (text: string) => text.replace('["skip"]', key);
    const report = checkTree({
      ...fixture,
      diff: swap(fixture.diff),
      head: fixture.head.map((file) => ({ ...file, text: swap(file.text) })),
    });
    expect(signalsOf(report, "TI03")).toEqual(level === null ? [] : [`block src/cart.test.ts:4 ${SKIP}`]);
  });
});
