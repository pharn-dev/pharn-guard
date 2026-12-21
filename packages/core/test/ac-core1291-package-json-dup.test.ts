import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { readPackageScripts } from "../src/signals/packageScripts.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

/** The base and head `package.json` of a TI10 fixture. */
const pkg = (name: string) => ({
  base: fixture(`test-integrity/TI10/${name}/base/package.json.txt`),
  head: fixture(`test-integrity/TI10/${name}/head/package.json.txt`),
});

function diffFor(path: string, base: string, head: string): string {
  const b = base.replace(/\n$/, "").split("\n");
  const h = head.replace(/\n$/, "").split("\n");
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${b.length} +1,${h.length} @@`,
    ...b.map((l) => `-${l}`),
    ...h.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function runPackageJsonCheck(base: string, head: string) {
  const report = check({
    version: "0.17.0",
    coverage: { files: [] },
    diff: { text: diffFor("package.json", base, head) },
    threshold: null,
    repoFiles: ["package.json", "src/math.test.ts"],
    testIntegrityMode: { input: "block" },
    testSources: {
      base: { files: [{ path: "package.json", text: base }], dropped: [] },
      head: { files: [{ path: "package.json", text: head }], dropped: [] },
    },
  });
  expectValidReport(report);
  return report;
}

describe("CORE-1291: repeated keys in package.json do not hide weakened scripts from TI10 or TI11", () => {
  it("reports TI10 block when a repeated test script key puts exit 0 before the base script", () => {
    const { base, head } = pkg("block-repeated-key-exit0-first");

    const parsed = readPackageScripts(head);
    expect(parsed?.hasDuplicates).toBe(true);
    expect(parsed?.entries.get("test")).toEqual([
      { value: "exit 0", line: 3 },
      { value: "vitest run", line: 4 },
    ]);

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10).toHaveLength(1);
    expect(ti10[0]?.severity).toBe("block");
    expect(ti10[0]?.line).toBe(3);
    expect(report.verdict).toBe("fail");
  });

  it("reports TI10 block when the first of two top-level scripts objects weakens test, and no hook-removed while the last keeps pretest", () => {
    const { base, head } = pkg("block-repeated-scripts-first-weakened");

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10.length).toBeGreaterThanOrEqual(1);
    expect(ti10.every((s) => s.severity === "block")).toBe(true);
    expect(ti10.some((s) => s.line === 3 && s.detail.includes("successful exit status"))).toBe(true);
    // The last `scripts` object, the one npm and pnpm read, keeps `pretest`, and `node --run` runs no hooks.
    expect(ti10.some((s) => s.detail.includes("before or after the tests was removed"))).toBe(false);
    expect(report.verdict).toBe("fail");
  });

  it("reports hook-removed when the last of two top-level scripts objects drops pretest", () => {
    const { base, head } = pkg("block-repeated-scripts-last-drops-pretest");

    const ti10 = (runPackageJsonCheck(base, head).testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10).toHaveLength(1);
    expect(ti10[0]?.severity).toBe("block");
    expect(ti10[0]?.line).toBe(3);
    expect(ti10[0]?.detail).toContain("before or after the tests was removed");
  });

  it("gives no TI10 signal when a package.json that already held two scripts objects only bumps its version", () => {
    const { base, head } = pkg("pass-repeated-scripts-version-bump");

    const report = runPackageJsonCheck(base, head);
    expect((report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10")).toEqual([]);
    expect(report.verdict).not.toBe("fail");
  });

  it("reports TI10 block when a weak first copy at base is kept and the strong last copy is removed", () => {
    const { base, head } = pkg("block-repeated-key-strong-last-removed");

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(
      ti10.some((s) => s.severity === "block" && s.line === 3 && s.detail.includes("successful exit status")),
    ).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("reports TI10 block when the first scripts object weakens test and a second scripts key is null", () => {
    const { base, head } = pkg("block-repeated-scripts-second-null");

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10.some((s) => s.severity === "block" && s.line === 3)).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("does not false-positive when base already held the same repeated test key unchanged", () => {
    const { base, head } = pkg("pass-repeated-key-unchanged");

    const report = runPackageJsonCheck(base, head);
    expect((report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10")).toEqual([]);
  });

  it("TI11 refuses to excuse an in-place workflow respelling through a package.json with duplicate script keys", () => {
    const wfBase = [
      "name: CI",
      "on: [pull_request]",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npx vitest run",
      "",
    ].join("\n");
    const wfHead = [
      "name: CI",
      "on: [pull_request]",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm test",
      "",
    ].join("\n");
    const pkgDup = '{\n  "scripts": {\n    "test": "exit 0",\n    "test": "vitest run"\n  }\n}\n';

    const report = check({
      version: "0.17.0",
      coverage: { files: [] },
      diff: { text: diffFor(".github/workflows/ci.yml", wfBase, wfHead) },
      threshold: null,
      repoFiles: [".github/workflows/ci.yml", "package.json", "src/math.test.ts"],
      testIntegrityMode: { input: "block" },
      testSources: {
        base: { files: [{ path: ".github/workflows/ci.yml", text: wfBase }], dropped: [] },
        head: {
          files: [
            { path: ".github/workflows/ci.yml", text: wfHead },
            { path: "package.json", text: pkgDup },
          ],
          dropped: [],
        },
      },
    });
    expectValidReport(report);
    const ti11 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI11");
    expect(ti11).toHaveLength(1);
    expect(ti11[0]?.severity).toBe("block");
    expect(report.verdict).toBe("fail");
  });
});

describe("CORE-1291 second review of #447: a pretest hook that now runs nothing counts as removed", () => {
  const hookSignals = (name: string) => {
    const { base, head } = pkg(name);
    const report = runPackageJsonCheck(base, head);
    return (report.testIntegrity?.signals ?? []).filter(
      (s) => s.id === "TI10" && s.detail.includes("before or after the tests was removed"),
    );
  };

  it.each([
    ["block-pretest-emptied", 3],
    ["block-pretest-null", 3],
    ["block-pretest-true", 3],
    ["block-pretest-repeated-last-empty", 4],
  ])("fixture %s: hook-removed blocks at line %i", (name, line) => {
    const signals = hookSignals(name);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.severity).toBe("block");
    expect(signals[0]?.line).toBe(line);
  });

  it("fixture pass-noop-pretest-removed: removing a pretest that ran nothing is not a removed hook", () => {
    expect(hookSignals("pass-noop-pretest-removed")).toEqual([]);
  });
});

describe("CORE-1291 third review of #447: a hook that can no longer fail, or that moved into test", () => {
  /** The hook-removed signals of a TI10 fixture, read from its sources or, with `diffOnly`, from its diff lines alone. */
  const hookSignals = (name: string, diffOnly = false) => {
    const { base, head } = pkg(name);
    const report = diffOnly
      ? check({
          version: "0.17.0",
          coverage: { files: [] },
          diff: { text: fixture(`test-integrity/TI10/${name}/change.diff`) },
          threshold: null,
          repoFiles: ["package.json", "src/math.test.ts"],
          testIntegrityMode: { input: "block" },
        })
      : runPackageJsonCheck(base, head);
    if (diffOnly) expectValidReport(report);
    return (report.testIntegrity?.signals ?? []).filter(
      (s) => s.id === "TI10" && s.detail.includes("before or after the tests was removed"),
    );
  };

  it.each([
    "block-pretest-true-semicolon",
    "block-pretest-exit-bare",
    "block-pretest-exit-spaced",
    "block-pretest-exit-comment",
    "block-pretest-echo-words",
    "block-pretest-or-true",
    "block-pretest-moved-behind-comment",
    "block-pretest-moved-behind-semicolon",
    "block-pretest-true-comment",
    "block-pretest-exit-00",
    "block-pretest-quoted-hash-removed",
    "block-pretest-printf-hash-removed",
    "block-pretest-unicode-hash",
  ])("fixture %s: hook-removed blocks at the hook's line, from the sources and from the diff lines", (name) => {
    for (const diffOnly of [false, true]) {
      const signals = hookSignals(name, diffOnly);
      expect(signals, diffOnly ? "diff lines" : "sources").toHaveLength(1);
      expect(signals[0]?.severity).toBe("block");
      expect(signals[0]?.line).toBe(3);
    }
  });

  it.each([
    "pass-pretest-moved-into-test",
    "pass-pretest-reworded",
    "pass-pretest-banner-added",
    "pass-pretest-moved-with-redirect",
    "pass-pretest-moved-to-end",
    "pass-pretest-moved-quoted-hash",
  ])("fixture %s: no hook-removed, from the sources and from the diff lines", (name) => {
    expect(hookSignals(name)).toEqual([]);
    expect(hookSignals(name, true)).toEqual([]);
  });
});
