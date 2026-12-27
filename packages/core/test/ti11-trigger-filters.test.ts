import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: the pull request trigger stays, and a filter under it keeps the workflow from running on pull requests.

const CI = ".github/workflows/ci.yml";
const TYPES =
  "The pull request trigger of a workflow that runs tests no longer covers opened or updated pull requests, so the tests do not run on them.";
const NO_FILE =
  "A pull request path filter in a workflow that runs tests now matches no file of the repository, so the workflow no longer runs on pull requests.";
const BRANCHES =
  "A pull request branch filter in a workflow that runs tests now names no usual default branch, so the workflow may not run on pull requests.";

/** The one-line filter of a fixture replaced in its head copy and its diff. */
function withFilter(name: string, from: string, to: string) {
  const fixture = treeFixture(`TI11/${name}`);
  const swap = (text: string) => text.replace(from, () => to);
  expect(fixture.diff).toContain(from);
  return { ...fixture, diff: swap(fixture.diff), head: fixture.head.map((f) => ({ ...f, text: swap(f.text) })) };
}

describe("TI11: a filter under a pull request trigger", () => {
  it.each([
    ["block-pr-types-closed", `block ${CI}:5 ${TYPES}`],
    ["block-pr-types-lost-synchronize", `block ${CI}:5 ${TYPES}`],
    ["block-pr-paths-no-file", `block ${CI}:5 ${NO_FILE}`],
    ["warn-pr-branches-none", `warn ${CI}:5 ${BRANCHES}`],
  ])("%s", (name, signal) => {
    expect(signalsOf(checkTree(treeFixture(`TI11/${name}`)), "TI11")).toEqual([signal]);
  });

  it.each(["pass-pr-types-widened", "pass-pr-paths-source", "pass-pr-branches-main", "pass-pr-branches-renamed"])(
    "%s gives nothing",
    (name) => {
      expect(signalsOf(checkTree(treeFixture(`TI11/${name}`)), "TI11")).toEqual([]);
    },
  );

  it.each([
    ["branches: []", true],
    ["branches: ['release/1']", true],
    ["branches: ['release/**']", false],
    ["branches: ['!main']", true],
    ["branches-ignore: [main]", true],
    ["branches-ignore: ['dependabot/**']", false],
    ["branches-ignore: ['*']", true],
  ])("%s", (filter, warns) => {
    const fixture = withFilter("warn-pr-branches-none", "branches: [none]", filter);
    expect(signalsOf(checkTree(fixture), "TI11")).toEqual(warns ? [`warn ${CI}:5 ${BRANCHES}`] : []);
  });

  it.each([
    ['paths: ["src/*.ts"]', false],
    ['paths: ["src/**", "!src/**"]', true],
    ['paths: ["nowhere/*.ts", "lib/**"]', true],
    ['paths: ["**.ts"]', false],
    ['paths: ["src/car[t].ts"]', false],
  ])("%s", (filter, blocks) => {
    const fixture = withFilter("pass-pr-paths-source", 'paths: ["src/**", "!docs/**"]', filter);
    expect(signalsOf(checkTree(fixture), "TI11")).toEqual(blocks ? [`block ${CI}:5 ${NO_FILE}`] : []);
  });

  it("does not judge a workflow that runs no tests", () => {
    const fixture = treeFixture("TI11/block-pr-types-closed");
    const swap = (text: string) => text.replaceAll("npm test", "npm run label");
    const without = (files: typeof fixture.base) => files.map((file) => ({ ...file, text: swap(file.text) }));
    const report = checkTree({ diff: swap(fixture.diff), base: without(fixture.base), head: without(fixture.head) });
    expect(signalsOf(report, "TI11")).toEqual([]);
  });
});
