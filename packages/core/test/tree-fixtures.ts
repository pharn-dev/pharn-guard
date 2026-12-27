import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "../src/report.js";
import type { TestSourceFile } from "../src/testSources.js";
import { FIXTURES } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// A fixture of two trees: `base/` and `head/` hold each file as `<path>.txt`, `change.diff` is git's diff of the two.

export interface TreeFixture {
  diff: string;
  base: TestSourceFile[];
  head: TestSourceFile[];
}

function readSide(dir: string): TestSourceFile[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }));
}

/** The fixture at `fixtures/test-integrity/<name>`. */
export function treeFixture(name: string): TreeFixture {
  const root = `${FIXTURES}test-integrity/${name}`;
  return {
    diff: readFileSync(`${root}/change.diff`, "utf8"),
    base: readSide(`${root}/base`),
    head: readSide(`${root}/head`),
  };
}

/** `check()` over a tree fixture with full coverage, so only the test-integrity signals can fail it. */
export function checkTree(fixture: TreeFixture, mode: "block" | "warn" = "block", copies = true): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: "SF:src/cart.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { text: fixture.diff },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: 80,
    repoFiles: [...new Set([...fixture.head.map((file) => file.path), "src/cart.ts"])].sort(),
    ...(copies
      ? { testSources: { base: { files: fixture.base, dropped: [] }, head: { files: fixture.head, dropped: [] } } }
      : {}),
    testIntegrityMode: { input: mode },
  });
  expectValidReport(report);
  return report;
}

/** The signals of one id, as `severity path:line detail` lines. */
export function signalsOf(report: Report, id: string): string[] {
  return report.testIntegrity.signals
    .filter((signal) => signal.id === id)
    .map((signal) => `${signal.severity} ${signal.path}:${signal.line ?? "-"} ${signal.detail}`);
}

/** A tree fixture of one modified file, its whole text in one hunk, beside files that do not change. */
export function modifiedFile(
  path: string,
  before: string,
  after: string,
  unchanged: readonly TestSourceFile[] = [],
): TreeFixture {
  const [removed, added] = [before.split("\n"), after.split("\n")];
  const diff = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    "",
  ].join("\n");
  return { diff, base: [{ path, text: before }, ...unchanged], head: [{ path, text: after }, ...unchanged] };
}
