import { describe, expect, it } from "vitest";
import { acceptTestIntegrity } from "../src/acceptLabel.js";
import { resolveInputs } from "../src/inputs.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument, PolicySeverity } from "../src/policy/types.js";
import { validatePolicy } from "../src/policy/validate.js";
import { policyReadsContract } from "../src/spec/policy.js";
import { input, junitFile, policyOf, type Source, sc02, specCodes, specText } from "./sc02.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-475 (SC02): the org policy's `spec.signals.SC02`. `block` binds only a contract a reviewer approved
// (CORE-476), and there a run that cannot tell fails; the pull request carries the policy file, so it can only raise the
// level.

const FAILS = { AC1: ["test/auth.test.ts::fails"] };
const PASSES = { AC1: ["test/auth.test.ts::passes"] };
const outcomes = [junitFile("outcomes")];
const under = (
  policy: ResolvedPolicy,
  source: Source,
  criteria = FAILS,
  files: typeof outcomes | undefined = outcomes,
) => sc02(criteria, files, { source, extra: { policy } });
const LIMITED =
  "The org policy sets SC02 to block, which applies only to a contract a reviewer approved, so this is a warning.";

describe("the level of SC02", () => {
  it.each<[PolicySeverity | undefined, Source, string, string]>([
    [undefined, "approved", "warn", "warn"],
    ["warn", "approved", "warn", "warn"],
    ["info", "approved", "warn", "warn"],
    ["off", "approved", "warn", "warn"],
    ["block", "approved", "error", "fail"],
    ["block", "description", "warn", "warn"],
    ["block", "file", "warn", "warn"],
    ["info", "description", "warn", "warn"],
  ])("a policy with %s and a contract from %s gives %s", (severity, source, level, verdict) => {
    const report = under(policyOf(severity), source);
    expect(specCodes(report)).toEqual([[level, "TASK_CONTRACT_SC02"]]);
    expect(report.spec?.signals[0]?.severity).toBe(level === "error" ? "block" : level);
    expect(report.verdict).toBe(verdict);
    const limited = severity === "block" && source !== "approved";
    expect(report.spec?.testResults?.limitedBySource).toBe(limited ? true : undefined);
    expect(specText(report).endsWith(LIMITED)).toBe(limited);
  });

  it("block passes when every test passed", () => {
    const report = under(policyOf("block"), "approved", PASSES);
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).not.toBe("fail");
  });
});

describe("block, and a run that cannot tell", () => {
  it.each([
    ["no JUnit paths", undefined],
    ["no usable JUnit file", []],
  ])("%s is an error for an approved contract, a note for the author's own", (_name, files) => {
    const run = (source: Source) => sc02(PASSES, files, { source, extra: { policy: policyOf("block") } });
    expect(specCodes(run("approved"))).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(specText(run("approved"))).toContain("The org policy sets SC02 to block, so this fails the check.");
    expect(run("approved").verdict).toBe("fail");
    expect(specCodes(run("description"))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });

  it("the accept label, which lowers test-integrity blocks, does not lift it", () => {
    const report = under(policyOf("block"), "approved");
    const accepted = acceptTestIntegrity(report, { label: "pharn/accepted", by: "reviewer" });
    expect(specCodes(accepted)).toEqual([["error", "TASK_CONTRACT_SC02"]]);
    expect(accepted.verdict).toBe("fail");
  });

  it("a pass in results that were not all read is no proof: a dropped case may be the failed one", () => {
    const run = (source: Source, criteria = PASSES) =>
      under(policyOf("block"), source, criteria, [...outcomes, { path: "b.xml", text: "<broken" }]);
    expect(specCodes(run("approved"))).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run("approved").verdict).toBe("fail");
    expect(specCodes(run("description"))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    // A test that failed in the rest is still the finding.
    expect(specCodes(run("approved", FAILS))).toEqual([["error", "TASK_CONTRACT_SC02"]]);
  });

  it("an approved contract without tests stays a note", () => {
    const report = under(policyOf("block"), "approved", { AC1: [] });
    expect(specCodes(report)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });

  it("an unreadable description is an error under a policy's block", () => {
    const level = (policy: ResolvedPolicy | undefined) => {
      const report = check(input({ policy, taskContract: { source: "none", reason: "description-unreadable" } }));
      expectValidReport(report);
      return specCodes(report);
    };
    expect(level(policyOf("block"))).toEqual([["error", "TASK_CONTRACT_UNAVAILABLE"]]);
    for (const policy of [undefined, policyOf("warn")]) {
      expect(level(policy)).toEqual([["warn", "TASK_CONTRACT_UNAVAILABLE"]]);
    }
  });

  it("says that nobody gave a contract when the policy asks for SC02 (the CLI)", () => {
    const run = (policy: ResolvedPolicy) => check(input({ policy }));
    expect(specCodes(run(policyOf("warn")))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run(policyOf("warn"))).not.toHaveProperty("spec");
    expect(specCodes(run(policyOf("off")))).toEqual([]);
    expect(specCodes(run(policyOf(undefined)))).toEqual([]);
  });
});

describe("a policy file, which the pull request carries", () => {
  const layers = () => {
    const words = { coverageFormat: () => "", threshold: "", exclude: "", coverageRoot: "", noCoverageFile: "" };
    const resolved = resolveInputs({}, { coverageFile: "lcov.info" }, words);
    if (!resolved.ok) throw new Error("resolveInputs failed");
    return { resolved: resolved.inputs };
  };
  /** A run as the adapters make it: the head copy united with the merge base's, then check(). */
  function run(head: PolicySeverity | undefined, base: PolicySeverity | undefined | "absent") {
    const documentOf = (severity: PolicySeverity | undefined): PolicyDocument =>
      policyOf(severity).document as PolicyDocument;
    const policyFileBase =
      base === "absent" ? ({ kind: "absent" } as const) : ({ kind: "document", document: documentOf(base) } as const);
    const application = applyPolicy(layers(), policyOf(head), policyFileBase);
    const policy = application.policy as ResolvedPolicy;
    const report = sc02(FAILS, outcomes, { extra: { policy, policyFileBase, policyIgnored: application.ignored } });
    const ignored = report.messages.find((m) => m.code === "POLICY_OVERRIDE_IGNORED")?.text ?? "";
    return { policy, report, looser: ignored.includes("spec.signals.SC02") };
  }

  it.each<[string, PolicySeverity | undefined, PolicySeverity | undefined | "absent", boolean, boolean]>([
    // head, base, named as looser, block kept
    ["a new file cannot switch it off", "off", "absent", true, false],
    ["a new file cannot lower it to info", "info", "absent", true, false],
    ["an edit cannot switch it off", "off", "warn", true, false],
    ["an edit cannot lower a block", "warn", "block", true, true],
    ["a deleted key keeps the base's block", undefined, "block", true, true],
    ["a deleted key equal to the default is not named", undefined, "warn", false, false],
    ["an edit can raise it", "block", "warn", false, true],
  ])("%s", (_name, head, base, looser, block) => {
    const { report, looser: named } = run(head, base);
    expect(specCodes(report)).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
    expect(named).toBe(looser);
    // Nobody approved this contract, so a block warns; the report says that it was set.
    expect(report.spec?.testResults?.limitedBySource).toBe(block ? true : undefined);
  });

  it("cannot stop the read the base's copy asks for", () => {
    expect(policyReadsContract(run("off", "warn").policy)).toBe(true);
    expect(policyReadsContract(run(undefined, "block").policy)).toBe(true);
    expect(policyReadsContract(run(undefined, undefined).policy)).toBe(false);
  });
});

describe("the policy key", () => {
  it("asks for the read with any level but off", () => {
    for (const severity of ["block", "warn", "info"] as const) {
      expect(policyReadsContract(policyOf(severity))).toBe(true);
    }
    expect(policyReadsContract(policyOf("off"))).toBe(false);
    expect(policyReadsContract(policyOf(undefined))).toBe(false);
    expect(policyReadsContract({ source: "none", document: null })).toBe(false);
    expect(policyReadsContract(undefined)).toBe(false);
  });

  it("holds the known signals only, with a severity", () => {
    expect(validatePolicy({ version: 1, spec: { signals: { SC02: "block" } } })).toMatchObject({ ok: true });
    expect(validatePolicy({ version: 1, spec: {} })).toMatchObject({ ok: true });
    for (const spec of [{ signals: { SC02: "error" } }, { signals: { SC04: "warn" } }, { mode: "on" }, "on"]) {
      expect(validatePolicy({ version: 1, spec })).toMatchObject({ ok: false });
    }
  });
});
