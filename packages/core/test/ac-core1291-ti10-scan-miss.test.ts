import { describe, expect, it, vi } from "vitest";
import { check } from "../src/check.js";
import { expectValidReport } from "./schema.js";

// CORE-1291 (review of #447): TI10 judges the `scripts` that `readJson` read even where the line scan recorded no copy
// of a key. The scan is made to miss every key here through the module boundary, so the fallback is exercised exactly.
vi.mock("../src/signals/packageScripts.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/signals/packageScripts.ts")>();
  return {
    ...real,
    readPackageScripts: (...args: Parameters<typeof real.readPackageScripts>) => {
      const read = real.readPackageScripts(...args);
      if (read === null) return null;
      return { ...read, entries: new Map(), lines: new Map([...read.lines.keys()].map((key) => [key, null])) };
    },
  };
});

describe("CORE-1291: a test script the line scan misses is still judged by TI10", () => {
  it("reports TI10 block, at no line, for a weakened test script the scan did not record", () => {
    const base = '{\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n';
    const head = '{\n  "scripts": {\n    "test": "vitest run || true"\n  }\n}\n';
    const report = check({
      version: "0.17.0",
      coverage: { files: [] },
      diff: {
        text: [
          "diff --git a/package.json b/package.json",
          "--- a/package.json",
          "+++ b/package.json",
          "@@ -3 +3 @@",
          '-    "test": "vitest run"',
          '+    "test": "vitest run || true"',
          "",
        ].join("\n"),
      },
      threshold: null,
      repoFiles: ["package.json", "src/math.test.ts"],
      testIntegrityMode: { input: "block" },
      testSources: {
        base: { files: [{ path: "package.json", text: base }], dropped: [] },
        head: { files: [{ path: "package.json", text: head }], dropped: [] },
      },
    });
    expectValidReport(report);
    const ti10 = (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI10");
    expect(ti10.length).toBeGreaterThanOrEqual(1);
    expect(ti10.every((s) => s.severity === "block")).toBe(true);
    expect(report.verdict).toBe("fail");
  });
});
