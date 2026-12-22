import { describe, expect, it } from "vitest";
import { junitTestId } from "../src/junit/testId.js";
import { found, junitFile, junitText, policyOf, sc02, specCodes, specText } from "./sc02.js";
import { validateReport } from "./schema.js";
import type { check } from "./text-coverage.js";

// CORE-475 (SC02): every test a criterion of the task contract names is in the run's JUnit results and passed. The level
// under an org policy is spec-sc02-policy.test.ts, the comment spec-sc02-render.test.ts.

const id = (name: string) => `test/auth.test.ts::${name}`;
const outcomes = [junitFile("outcomes")];
const suite = (cases: string) => `<testsuites><testsuite name="s">${cases}</testsuite></testsuites>`;

describe("the result of a named test", () => {
  it("every criterion passed: no finding, no message, and the verdict stays", () => {
    const report = sc02({ AC1: [id("passes")], AC2: [id("passes too"), id("passes")] }, outcomes);
    expect(report.spec).toEqual({
      source: "description",
      taskId: "T-1",
      app: "unknown",
      counts: { criteria: 2, tests: 2, allowedPaths: 1, protectedPaths: 0 },
      testResults: { checked: true, passed: 2, notPassed: 0 },
      scope: { checked: true, paths: 1, outside: 0, protected: 0 },
      signals: [],
    });
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).toBe("pass");
  });

  it.each([
    ["failed", "fails", "failed"],
    ["errored", "errors", "failed"],
    ["skipped", "is skipped", "skipped"],
    ["missing from the results", "was renamed", "missing"],
    ["passed once and failed once under one id", "runs twice", "failed"],
  ])("one test %s", (_name, test, result) => {
    const report = sc02({ AC1: [id("passes")], AC2: [id(test)] }, outcomes);
    expect(report.spec?.signals).toEqual([
      {
        id: "SC02",
        severity: "warn",
        criterion: "AC2",
        test: id(test),
        result,
        fix: { kind: "add-test", hint: expect.stringContaining("run and pass in this job") },
      },
    ]);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: 1, notPassed: 1 });
    expect(specCodes(report)).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
    expect(specText(report)).toBe(
      `1 of 2 tests the task contract's criteria name did not run or did not pass: 1 ${result}.`,
    );
    expect(report.verdict).toBe("warn");
  });

  it("a quarantined test proves nothing, whether it failed or passed", () => {
    const quarantine = [id("passes"), id("fails"), id("not here"), "another::test"];
    const criteria = { AC1: [id("passes"), id("fails")], AC2: [id("not here"), id("passes too")] };
    const report = sc02(criteria, outcomes, { extra: { quarantine } });
    expect(found(report)).toEqual([
      `AC1 ${id("passes")} quarantined`,
      `AC1 ${id("fails")} quarantined`,
      `AC2 ${id("not here")} missing`,
    ]);
    expect(specText(report)).toContain("3 of 4 tests");
    expect(specText(report)).toContain(": 1 missing, 2 quarantined.");
  });

  it("applies the same quarantine list as the Flaky section: none under flaky.quarantine: false", () => {
    const report = sc02({ AC1: [id("passes"), id("fails")] }, outcomes, {
      extra: {
        quarantine: [id("passes"), id("fails")],
        policy: policyOf(undefined, "app", { flaky: { quarantine: false } }),
      },
    });
    expect(found(report)).toEqual([`AC1 ${id("fails")} failed`]);
    expect(report.flaky?.quarantinedFailures).toBe(0);
  });

  it("names a test once for each criterion, and counts it once", () => {
    const report = sc02({ AC1: [id("fails")], AC2: [id("fails"), id("passes")] }, outcomes);
    expect(found(report)).toEqual([`AC1 ${id("fails")} failed`, `AC2 ${id("fails")} failed`]);
    expect(report.spec?.testResults).toMatchObject({ passed: 1, notPassed: 1 });
  });

  it("compares ids exactly, a cut one too", () => {
    const name = "n".repeat(600);
    const cut = junitTestId({ classname: "c", file: "", suite: "", name });
    expect(cut).toHaveLength(500);
    const file = junitText(suite(`<testcase classname="c" name="${name}"/><testcase classname="c" name="Case"/>`));
    expect(found(sc02({ AC1: [cut] }, [file]))).toEqual([]);
    expect(found(sc02({ AC1: ["c::case"] }, [file]))).toEqual(["AC1 c::case missing"]);
  });
});

describe("a JUnit file the repository tracks", () => {
  const run = (repoFiles: string[], extra: object = {}, files = outcomes) =>
    sc02({ AC1: [id("passes")] }, files, { source: "app", extra: { repoFiles, policy: policyOf("block"), ...extra } });

  it("does not count: a pull request cannot bring its results along", () => {
    const report = run(["AGENTS.md", "outcomes.xml"]);
    expect(found(report)).toEqual([`AC1 ${id("passes")} missing`]);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: 0, notPassed: 1, committedFiles: 1 });
    expect(report.verdict).toBe("fail");
    // The Flaky section still shows what the file holds.
    expect(report.flaky?.testCount).toBe(7);
    expect(run(["AGENTS.md", "other/outcomes.xml"]).verdict).not.toBe("fail");
  });

  it("proves no pass, and a failure in it counts: a run may have written over the committed file", () => {
    const passed = `<testcase classname="test/auth.test.ts" name="passes"/>`;
    const failed = `<testcase classname="test/auth.test.ts" name="passes"><failure/></testcase>`;
    const files = (first: string, second: string) => [
      junitText(suite(first), "a.xml"),
      junitText(suite(second), "b.xml"),
    ];
    const none = suite("");
    for (const committed of ["a.xml", "b.xml"]) {
      expect(found(run([committed], {}, files(failed, passed))), committed).toEqual([`AC1 ${id("passes")} failed`]);
      expect(found(run([committed], {}, files(passed, failed))), committed).toEqual([`AC1 ${id("passes")} failed`]);
    }
    expect(found(run(["a.xml"], {}, files(none, passed)))).toEqual([]);
    expect(found(run(["a.xml"], {}, files(passed, none)))).toEqual([`AC1 ${id("passes")} missing`]);
  });

  it("is found from the directory the paths are relative to", () => {
    const where = { repoRoot: "/repo", junitBaseDir: "/repo/sub" };
    expect(found(run(["sub/outcomes.xml"], where))).toHaveLength(1);
    expect(found(run(["outcomes.xml"], where))).toEqual([]);
    expect(found(run(["outcomes.xml"], { repoRoot: "/repo" }))).toHaveLength(1);
  });
});

describe("what was not checked", () => {
  it.each([
    ["no-junit", undefined, "no JUnit paths were given (`junit-paths`, or `--junit` in the CLI)"],
    ["no-results", [], "no JUnit XML file could be used"],
    ["no-results", [junitText("<html/>")], "no JUnit XML file could be used"],
  ] as const)("%s is one info message, never silence", (reason, files, words) => {
    const report = sc02({ AC1: [id("passes")], AC2: [] }, files);
    expect(report.spec?.testResults).toEqual({ checked: false, reason, criteriaWithoutTests: 1 });
    expect(report.spec?.signals).toEqual([]);
    expect(specCodes(report)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(specText(report)).toBe(`The tests of the task contract's criteria were not checked: ${words}.`);
  });

  it("a contract whose criteria name no test, or that has no criteria", () => {
    for (const criteria of [{ AC1: [], AC2: [] }, {}]) {
      const report = sc02(criteria, outcomes);
      expect(report.spec?.testResults).toMatchObject({ checked: false, reason: "no-tests" });
      expect(specCodes(report)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
      expect(report.verdict).toBe("pass");
    }
  });

  it("counts the criteria that name no test beside checked ones", () => {
    const report = sc02({ AC1: [id("passes")], AC2: [], AC3: [] }, outcomes);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: 1, notPassed: 0, criteriaWithoutTests: 2 });
  });

  it("says when results were left out, so a missing test may be in them", () => {
    const report = sc02({ AC1: [id("was renamed")] }, [...outcomes, junitText("<broken", "b.xml")]);
    expect(report.spec?.testResults).toMatchObject({ checked: true, notPassed: 1, incomplete: true });
    expect(found(report)).toEqual([`AC1 ${id("was renamed")} missing`]);
  });
});

describe("the rest of the report", () => {
  it("the schema asks for the ids and the result of a finding", () => {
    const report = sc02({ AC1: [id("fails")] }, outcomes);
    const [signal] = report.spec?.signals ?? [];
    for (const key of ["criterion", "test", "result"]) {
      const cut = Object.fromEntries(Object.entries(signal ?? {}).filter(([name]) => name !== key));
      expect(validateReport({ ...report, spec: { ...report.spec, signals: [cut] } })).toBe(false);
    }
  });

  it("changes nothing without a contract", () => {
    const junit = { extra: { taskContract: undefined } };
    const report = sc02({ AC1: [id("fails")] }, outcomes, junit);
    expect(report).not.toHaveProperty("spec");
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).toBe("pass");
  });

  it("keeps the sentence that a failed test never fails the check only while it is true", () => {
    const sentence = "Pharn Guard never fails a check because a test failed; the test step decides.";
    const text = (report: ReturnType<typeof check>) =>
      report.messages.find((m) => m.code === "FLAKY_QUARANTINED_FAILURES")?.text;
    const extra = { quarantine: [id("fails")] };
    expect(text(sc02({ AC1: [id("fails")] }, outcomes, { extra }))).toBe(
      "1 of 3 failed tests are on the org's quarantine list.",
    );
    expect(text(sc02({ AC1: [] }, outcomes, { extra }))).toContain(sentence);
  });

  it("no message names a criterion or a test: the Action logs the text of an error", () => {
    const report = sc02({ SEEDEDCRITERION: ["SEEDEDTEST::x"] }, outcomes, {
      source: "app",
      extra: { policy: policyOf("block") },
    });
    expect(found(report)).toEqual(["SEEDEDCRITERION SEEDEDTEST::x missing"]);
    expect(JSON.stringify(report.messages)).not.toContain("SEEDED");
  });

  it("holds at most 200 findings and counts the rest", () => {
    const criteria = Object.fromEntries(
      Array.from({ length: 50 }, (_, c) => [`AC${c}`, Array.from({ length: 50 }, (_, t) => `t${c}-${t}`)]),
    );
    const report = sc02(criteria, outcomes);
    expect(report.spec?.signals).toHaveLength(200);
    expect(report.spec?.signalsOmitted).toBe(2300);
    expect(report.spec?.testResults).toMatchObject({ passed: 0, notPassed: 2500 });
    expect(specText(report)).toContain("2500 of 2500 tests");
  });

  it("looks 2,500 tests up in 20,000 results in one pass", { timeout: 30_000 }, () => {
    const cases = Array.from({ length: 20_000 }, (_, i) => `<testcase classname="c" name="t${i}"/>`).join("");
    const criteria = Object.fromEntries(
      Array.from({ length: 50 }, (_, c) => [`AC${c}`, Array.from({ length: 50 }, (_, t) => `c::t${(c * 50 + t) * 8}`)]),
    );
    const started = process.cpuUsage().user;
    const report = sc02(criteria, [junitText(suite(cases))]);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: 2500, notPassed: 0 });
    // A lookup per case and test would be 50 million comparisons of strings; the bound is wide for a slow runner.
    expect((process.cpuUsage().user - started) / 1e6).toBeLessThan(15);
  });
});
