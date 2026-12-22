import { describe, expect, it } from "vitest";
import { acceptTestIntegrity } from "../src/acceptLabel.js";
import { resolveInputs } from "../src/inputs.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { validatePolicyResponse } from "../src/policy/response.js";
import type { PolicyDocument, PolicySeverity } from "../src/policy/types.js";
import { validatePolicy } from "../src/policy/validate.js";
import { policyReadsContract } from "../src/spec/policy.js";
import { buildUploadBundle } from "../src/upload/bundle.js";
import { input, junitFile, policyOf, type Source, sc02, specCodes, specText } from "./sc02.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-475 (SC02): the org policy's `spec.signals.SC02`. `block` binds only a contract from pharn.dev, and there a run that
// cannot tell fails; a policy file, which the pull request carries, can only raise the level. Since CORE-476 a reviewer's
// approval binds a description's contract too (spec-sc03-policy.test.ts); no run here has one.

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
  "The org policy sets SC02 to block, which applies only to a contract from pharn.dev or one a reviewer approved, so this is a warning.";

describe("the level of SC02", () => {
  it.each<[PolicySeverity | undefined, Source, string, string]>([
    [undefined, "app", "warn", "warn"],
    ["warn", "app", "warn", "warn"],
    ["info", "app", "info", "pass"],
    ["block", "app", "error", "fail"],
    ["block", "description", "warn", "warn"],
    ["block", "file", "warn", "warn"],
    ["info", "description", "info", "pass"],
  ])("an app policy with %s and a contract from %s gives %s", (severity, source, level, verdict) => {
    const report = under(policyOf(severity), source);
    expect(specCodes(report)).toEqual([[level, "TASK_CONTRACT_SC02"]]);
    expect(report.spec?.signals[0]?.severity).toBe(level === "error" ? "block" : level);
    expect(report.verdict).toBe(verdict);
    const limited = severity === "block" && source !== "app";
    expect(report.spec?.testResults?.limitedBySource).toBe(limited ? true : undefined);
    expect(specText(report).endsWith(LIMITED)).toBe(limited);
  });

  it("off checks nothing and says so in the report", () => {
    const report = under(policyOf("off"), "app");
    expect(report.spec?.testResults).toEqual({ checked: false, reason: "policy-off" });
    expect(report.spec?.signals).toEqual([]);
    expect(specCodes(report)).toEqual([]);
  });

  it("block passes when every test passed", () => {
    const report = under(policyOf("block"), "app", PASSES);
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).not.toBe("fail");
  });
});

describe("block, and a run that cannot tell", () => {
  it.each([
    ["no JUnit paths", undefined],
    ["no usable JUnit file", []],
  ])("%s is an error for a contract from pharn.dev, a note for the author's own", (_name, files) => {
    const run = (source: Source) => sc02(PASSES, files, { source, extra: { policy: policyOf("block") } });
    expect(specCodes(run("app"))).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(specText(run("app"))).toContain("The org policy sets SC02 to block, so this fails the check.");
    expect(run("app").verdict).toBe("fail");
    expect(specCodes(run("description"))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });

  it("the accept label, which lowers test-integrity blocks, does not lift it", () => {
    const report = under(policyOf("block"), "app");
    const accepted = acceptTestIntegrity(report, { label: "pharn/accepted", by: "reviewer" });
    expect(specCodes(accepted)).toEqual([["error", "TASK_CONTRACT_SC02"]]);
    expect(accepted.verdict).toBe("fail");
  });

  it("a pass in results that were not all read is no proof: a dropped case may be the failed one", () => {
    const run = (source: Source, criteria = PASSES) =>
      under(policyOf("block"), source, criteria, [...outcomes, { path: "b.xml", text: "<broken" }]);
    expect(specCodes(run("app"))).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run("app").verdict).toBe("fail");
    expect(specCodes(run("description"))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    // A test that failed in the rest is still the finding.
    expect(specCodes(run("app", FAILS))).toEqual([["error", "TASK_CONTRACT_SC02"]]);
  });

  it("a contract of pharn.dev without tests stays a note", () => {
    const report = under(policyOf("block"), "app", { AC1: [] });
    expect(specCodes(report)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });

  // CORE-476: also under a file: policy's block, where a reviewer's approval can bind a contract now.
  it("an unreadable description is an error under a policy's block, whatever kind of policy it is", () => {
    const level = (policy: ResolvedPolicy | undefined) => {
      const report = check(input({ policy, taskContract: { source: "none", reason: "description-unreadable" } }));
      expectValidReport(report);
      return specCodes(report);
    };
    for (const policy of [policyOf("block"), policyOf("block", "file")]) {
      expect(level(policy)).toEqual([["error", "TASK_CONTRACT_UNAVAILABLE"]]);
    }
    for (const policy of [undefined, policyOf("warn"), policyOf("warn", "file")]) {
      expect(level(policy)).toEqual([["warn", "TASK_CONTRACT_UNAVAILABLE"]]);
    }
  });

  it("says that nobody gave a contract when the policy asks for SC02 (the CLI)", () => {
    const run = (policy: ResolvedPolicy) => check(input({ policy }));
    expect(specCodes(run(policyOf("warn", "file")))).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run(policyOf("warn", "file"))).not.toHaveProperty("spec");
    expect(specCodes(run(policyOf("off")))).toEqual([]);
    expect(specCodes(run(policyOf(undefined)))).toEqual([]);
  });
});

describe("the uploaded copy", () => {
  it("keeps the schema when an id looks like a secret and is redacted", () => {
    const key = ["AKIA", "Q7RZ5TNW2VXKJ4LM"].join("");
    const long = `${"t".repeat(440)} token=${"Zx81".repeat(3)} token=${"Yw92".repeat(3)}`;
    const report = sc02({ [key]: [long] }, outcomes);
    const { reportJson } = buildUploadBundle(report, {} as Parameters<typeof buildUploadBundle>[1]);
    expect(reportJson).not.toContain(key);
    expectValidReport(JSON.parse(reportJson));
  });
});

describe("a policy file, which the pull request carries", () => {
  const layers = () => {
    const words = { coverageFormat: () => "", threshold: "", exclude: "", coverageRoot: "", noCoverageFile: "" };
    const resolved = resolveInputs({}, { coverageFile: "lcov.info" }, words);
    if (!resolved.ok) throw new Error("resolveInputs failed");
    return { config: {}, raw: { coverageFile: "lcov.info" }, resolved: resolved.inputs };
  };
  /** A run as the adapters make it: the head copy united with the merge base's, then check(). */
  function run(head: PolicySeverity | undefined, base: PolicySeverity | undefined | "absent") {
    const documentOf = (severity: PolicySeverity | undefined): PolicyDocument =>
      policyOf(severity, "file").document as PolicyDocument;
    const policyFileBase =
      base === "absent" ? ({ kind: "absent" } as const) : ({ kind: "document", document: documentOf(base) } as const);
    const application = applyPolicy(layers(), policyOf(head, "file"), policyFileBase);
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
    // The Action never asks pharn.dev under a file: policy, so its block warns; the report says that it was set.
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
    expect(policyReadsContract({ source: "none", version: null, document: null })).toBe(false);
    expect(policyReadsContract(undefined)).toBe(false);
  });

  it("holds the known signals only, with a severity", () => {
    expect(validatePolicy({ version: 1, spec: { signals: { SC02: "block" } } })).toMatchObject({ ok: true });
    expect(validatePolicy({ version: 1, spec: {} })).toMatchObject({ ok: true });
    for (const spec of [{ signals: { SC02: "error" } }, { signals: { SC04: "warn" } }, { mode: "on" }, "on"]) {
      expect(validatePolicy({ version: 1, spec })).toMatchObject({ ok: false });
    }
  });

  it("a signal this version does not know is skipped in an app policy", () => {
    const answer = validatePolicyResponse({
      version: 4,
      policy: { version: 1, spec: { signals: { SC02: "block", SC04: "block" } } },
      quarantine: [],
      settings: { uploadJunit: true, messageMaxBytes: 2048 },
    });
    expect(JSON.stringify(answer)).toContain("policy.spec.signals.SC04");
    expect(answer).toMatchObject({ ok: true });
  });
});
