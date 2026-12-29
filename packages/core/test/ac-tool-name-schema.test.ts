import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/render/markdown.js";
import type { Report } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport, validateReport, validateReportV1 } from "./schema.js";

// CORE-788, CORE-1223: schema/report.v2.json accepts "pharn-ci", "pharn-gate" and "pharn-guard" in tool.name so reports
// from old and new releases validate; runtime emits "pharn-guard";
// schema/report.v1.json stays frozen at "pharn-ci".

describe("CORE-788, CORE-1223: schemas accept pharn-ci, pharn-gate and pharn-guard in tool.name", () => {
  it("schema/report.v2.json accepts tool.name pharn-guard and legacy pharn-gate and pharn-ci and rejects other values", () => {
    const golden = JSON.parse(fixture("golden/report.json")) as Report;
    expect(golden.tool.name).toBe("pharn-guard");
    expectValidReport(golden);

    for (const name of ["pharn-ci", "pharn-gate"] as const) {
      const legacy: Report = { ...golden, tool: { ...golden.tool, name } };
      expectValidReport(legacy);
      expect(renderMarkdown(legacy)).toContain(legacy.tool.version);
    }

    for (const badName of ["pharn", "pharn-check", "", "PHARN-GATE", "PHARN-GUARD", "Pharn Guard"]) {
      expect(validateReport({ ...golden, tool: { ...golden.tool, name: badName } }), badName).toBe(false);
    }
    expect(validateReport({ ...golden, tool: { ...golden.tool, name: "pharn-guard", extra: 1 } }), "extra key").toBe(
      false,
    );
  });

  it("schema/report.v1.json stays frozen at tool.name pharn-ci", () => {
    const golden = JSON.parse(fixture("golden/report.json")) as Record<string, unknown>;
    const v1Report = {
      schemaVersion: "1",
      tool: { ...(golden.tool as Record<string, unknown>), name: "pharn-ci" },
      verdict: golden.verdict,
      diffCoverage: golden.diffCoverage,
      agentSetup: golden.agentSetup,
      messages: [],
    };
    expect(validateReportV1(v1Report), JSON.stringify(validateReportV1.errors)).toBe(true);
    for (const name of ["pharn-gate", "pharn-guard"]) {
      expect(
        validateReportV1({ ...v1Report, tool: { ...(golden.tool as Record<string, unknown>), name } }),
        `v1 rejects ${name}`,
      ).toBe(false);
    }
  });
});
