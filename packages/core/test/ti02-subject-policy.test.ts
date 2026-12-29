import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SignalOverrides } from "../src/policy/resolved.js";
import type { Report } from "../src/report.js";
import { FIXTURES } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI02's subject-gone finding (CORE-413) goes through the existing severity precedence like every other finding: a
// policy file may only lift it, and mode `warn` caps `block` afterwards.
// The input is the change of AC-1, from fixtures/ti02-subject-gone/info-subject-gone-ts.

const CASE = join(FIXTURES, "ti02-subject-gone", "info-subject-gone-ts");
const text = (path: string) => readFileSync(join(CASE, path), "utf8");
const side = (dir: "base" | "head", path: string) => ({
  files: [{ path, text: text(`${dir}/${path}.txt`) }],
  dropped: [],
});

function run(mode: "block" | "warn", signalOverrides: SignalOverrides): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: "SF:src/math.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { text: text("change.diff") },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: null,
    repoFiles: text("files.txt").trim().split("\n"),
    testSources: { base: side("base", "src/math.test.ts"), head: side("head", "src/math.test.ts") },
    subjectSources: { base: side("base", "src/math.ts"), head: side("head", "src/math.ts") },
    testIntegrityMode: { input: mode },
    signalOverrides,
  });
  expectValidReport(report);
  return report;
}

const ti02 = (report: Report) => report.testIntegrity.signals.filter((s) => s.id === "TI02").map((s) => s.severity);
const level = (report: Report) => report.messages.find((m) => m.code === "TEST_INTEGRITY_TI02")?.level;

describe("TI02 at info under signal overrides", () => {
  it("a raise to block lifts it to block with an error message", () => {
    const report = run("block", { severities: { TI02: "block" } });
    expect(ti02(report)).toEqual(["block"]);
    expect(level(report)).toBe("error");
  });

  it("a raise to warn lifts it to warn", () => {
    const report = run("block", { severities: { TI02: "warn" } });
    expect(ti02(report)).toEqual(["warn"]);
    expect(level(report)).toBe("warn");
  });

  it("a raise to info leaves it at info", () => {
    const report = run("block", { severities: { TI02: "info" } });
    expect(ti02(report)).toEqual(["info"]);
    expect(level(report)).toBe("info");
  });

  it("mode warn caps a raise to block at warn", () => {
    expect(ti02(run("warn", { severities: { TI02: "block" } }))).toEqual(["warn"]);
  });

  it("off leaves it at info", () => {
    const report = run("block", { severities: { TI02: "off" } });
    expect(ti02(report)).toEqual(["info"]);
    expect(level(report)).toBe("info");
  });
});
