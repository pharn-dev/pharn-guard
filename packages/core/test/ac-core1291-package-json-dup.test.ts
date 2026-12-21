import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { readPackageScripts } from "../src/signals/packageScripts.js";
import { expectValidReport } from "./schema.js";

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
    const base = '{\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n';
    const head = '{\n  "scripts": {\n    "test": "exit 0",\n    "test": "vitest run"\n  }\n}\n';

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
    const base = '{\n  "scripts": {\n    "pretest": "pnpm lint",\n    "test": "vitest run --coverage"\n  }\n}\n';
    const head = [
      "{",
      '  "scripts": {',
      '    "test": "exit 0"',
      "  },",
      '  "scripts": {',
      '    "pretest": "pnpm lint",',
      '    "test": "vitest run --coverage"',
      "  }",
      "}",
      "",
    ].join("\n");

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
    const base = '{\n  "scripts": {\n    "pretest": "pnpm lint",\n    "test": "vitest run"\n  }\n}\n';
    const head = [
      "{",
      '  "scripts": {',
      '    "pretest": "pnpm lint",',
      '    "test": "vitest run"',
      "  },",
      '  "scripts": {',
      '    "test": "vitest run"',
      "  }",
      "}",
      "",
    ].join("\n");

    const ti10 = (runPackageJsonCheck(base, head).testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10).toHaveLength(1);
    expect(ti10[0]?.severity).toBe("block");
    expect(ti10[0]?.line).toBe(3);
    expect(ti10[0]?.detail).toContain("before or after the tests was removed");
  });

  it("gives no TI10 signal when a package.json that already held two scripts objects only bumps its version", () => {
    const at = (version: string) =>
      [
        "{",
        `  "version": "${version}",`,
        '  "scripts": {',
        '    "test": "vitest run"',
        "  },",
        '  "scripts": {',
        '    "pretest": "pnpm lint",',
        '    "test": "vitest run"',
        "  }",
        "}",
        "",
      ].join("\n");

    const report = runPackageJsonCheck(at("1.0.0"), at("1.0.1"));
    expect((report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10")).toEqual([]);
    expect(report.verdict).not.toBe("fail");
  });

  it("reports TI10 block when a weak first copy at base is kept and the strong last copy is removed", () => {
    const base = '{\n  "scripts": {\n    "test": "exit 0",\n    "test": "vitest run"\n  }\n}\n';
    const head = '{\n  "scripts": {\n    "test": "exit 0"\n  }\n}\n';

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(
      ti10.some((s) => s.severity === "block" && s.line === 3 && s.detail.includes("successful exit status")),
    ).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("reports TI10 block when the first scripts object weakens test and a second scripts key is null", () => {
    const base = '{\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n';
    const head = '{\n  "scripts": {\n    "test": "exit 0"\n  },\n  "scripts": null\n}\n';

    const report = runPackageJsonCheck(base, head);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10.some((s) => s.severity === "block" && s.line === 3)).toBe(true);
    expect(report.verdict).toBe("fail");
  });

  it("does not false-positive when base already held the same repeated test key unchanged", () => {
    const base = '{\n  "version": "1.0.0",\n  "scripts": {\n    "test": "exit 0",\n    "test": "vitest run"\n  }\n}\n';
    const head = '{\n  "version": "1.0.1",\n  "scripts": {\n    "test": "exit 0",\n    "test": "vitest run"\n  }\n}\n';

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
