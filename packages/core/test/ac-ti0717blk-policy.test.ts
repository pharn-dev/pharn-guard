import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/index.js";
import type { ResolveInputsResult } from "../src/inputs.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import type { TestSourceFile as SourceFile } from "../src/testSources.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// ti07-ti17-block-default, AC-5, AC-6 and AC-7. resolveInputs(), applyPolicy() and check() are loaded inside the test
// bodies. The cases are AC-1's (TI07 warn-tobe-number with its base and head test sources) and AC-2's warn-self-tobe
// (TI17, diff only), each with a coverage file that covers the source so diff coverage passes and the signal under test
// is the only finding that can decide the verdict.

const REPO_ROOT = "/home/runner/work/demo/demo";
const TI07_CASE = `${FIXTURES}test-integrity/TI07/warn-tobe-number/`;
const PASSING_LCOV = "SF:src/cart.ts\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n";
const TEXT = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

type Case = { id: "TI07" | "TI17"; input: Pick<CheckInput, "diff" | "repoFiles" | "testSources"> };

const byPath = (a: SourceFile, b: SourceFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function sideFiles(dir: string): SourceFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }))
    .sort(byPath);
}

function ti07Case(): Case {
  const base = sideFiles(`${TI07_CASE}base`);
  const head = sideFiles(`${TI07_CASE}head`);
  return {
    id: "TI07",
    input: {
      diff: { text: readFileSync(`${TI07_CASE}change.diff`, "utf8") },
      repoFiles: [...new Set([...head.map((f) => f.path), "src/cart.ts"])].sort(),
      testSources: { base: { files: base, dropped: [] }, head: { files: head, dropped: [] } },
    },
  };
}

function ti17Case(): Case {
  return {
    id: "TI17",
    input: {
      diff: { text: fixture("test-integrity/TI17/warn-self-tobe.diff") },
      repoFiles: ["src/cart.test.ts", "src/cart.ts"],
    },
  };
}

// The signal ids are keys of a record, so the casts say it is a policy document.
const file = (signals: Record<string, string>): ResolvedPolicy => ({
  source: "file",
  path: ".pharn/policy.json",
  document: { version: 1, test_integrity: { signals } } as PolicyDocument,
});

/** check() on a case with the input mode block and no policy. */
async function runNoPolicy(c: Case): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: PASSING_LCOV, format: "lcov" },
    ...c.input,
    repoRoot: REPO_ROOT,
    threshold: 80,
    testIntegrityMode: { input: "block" },
  });
  expectValidReport(report);
  return report;
}

/** check() on a case with the input mode block and the policy applied through resolveInputs() and applyPolicy(). */
async function runWithPolicy(c: Case, policy: ResolvedPolicy): Promise<Report> {
  const { resolveInputs } = await import("../src/inputs.js");
  const { applyPolicy } = await import("../src/policy/apply.js");
  const { check } = await import("./text-coverage.js");
  const raw = { coverageFile: "coverage/lcov.info", testIntegrity: "block" };
  const resolved = resolveInputs({}, raw, TEXT);
  expect(resolved.ok).toBe(true);
  const application = applyPolicy(
    { resolved: (resolved as Extract<ResolveInputsResult, { ok: true }>).inputs },
    policy,
  );
  const report = check({
    version: "0.1.0",
    coverage: { text: PASSING_LCOV, format: "lcov" },
    ...c.input,
    repoRoot: REPO_ROOT,
    threshold: 80,
    ...(application.inputs.testIntegrityMode === undefined
      ? {}
      : { testIntegrityMode: application.inputs.testIntegrityMode }),
    policy,
    policyIgnored: application.ignored,
    signalOverrides: application.signalOverrides,
  });
  expectValidReport(report);
  return report;
}

const severities = (report: Report, id: string) =>
  report.testIntegrity.signals.filter((s) => String(s.id) === id).map((s) => s.severity);
const messages = (report: Report, id: string) =>
  report.messages.filter((m) => String(m.code) === `TEST_INTEGRITY_${id}`);

describe("TI07 and TI17 at block under a policy and a looser config", () => {
  it("AC-5: in mode block, with no policy TI07 and TI17 are block; a policy file setting them to warn or off changes neither", async () => {
    for (const c of [ti07Case(), ti17Case()]) {
      const none = await runNoPolicy(c);
      expect(severities(none, c.id), `${c.id} no policy: severity`).toEqual(["block"]);

      for (const value of ["warn", "off"]) {
        const report = await runWithPolicy(c, file({ TI07: value, TI17: value }));
        expect(severities(report, c.id), `${c.id} file ${value}: severity`).toEqual(["block"]);
        expect(
          messages(report, c.id).map((m) => m.level),
          `${c.id} file ${value}: message level`,
        ).toEqual(["error"]);
        expect(report.verdict, `${c.id} file ${value}: verdict`).toBe("fail");
      }
    }
  });

  it("AC-6: in mode block a policy file setting TI07 to warn leaves the TI07 finding at block and the policy-ignored message names test_integrity.signals.TI07 as looser", async () => {
    const report = await runWithPolicy(ti07Case(), file({ TI07: "warn" }));
    expect(severities(report, "TI07"), "file warn: TI07 stays block").toEqual(["block"]);
    const ignored = report.messages.filter((m) => String(m.code) === "POLICY_OVERRIDE_IGNORED");
    expect(ignored, "file warn: one POLICY_OVERRIDE_IGNORED").toHaveLength(1);
    expect(ignored[0]?.text, "names the TI07 key").toContain("test_integrity.signals.TI07");
    expect(ignored[0]?.text, "says it is looser").toContain("looser");
  });

  it("AC-7: with the input block and .pharn/ci.yml test_integrity.mode warn, the mode in force is block and the TI07 finding is block", async () => {
    const { check } = await import("./text-coverage.js");
    const report = check({
      version: "0.1.0",
      coverage: { text: PASSING_LCOV, format: "lcov" },
      ...ti07Case().input,
      repoRoot: REPO_ROOT,
      threshold: 80,
      testIntegrityMode: { input: "block", config: "warn" },
    });
    expectValidReport(report);
    expect(report.testIntegrity.mode, "the mode in force").toBe("block");
    expect(severities(report, "TI07"), "TI07 severity").toEqual(["block"]);
  });
});
