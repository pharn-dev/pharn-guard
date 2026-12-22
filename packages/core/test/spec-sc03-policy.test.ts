import { describe, expect, it } from "vitest";
import { acceptTestIntegrity } from "../src/acceptLabel.js";
import { resolveInputs } from "../src/inputs.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument, PolicySeverity } from "../src/policy/types.js";
import { policyReadsContract } from "../src/spec/policy.js";
import type { ContractApproval, TaskContractInput } from "../src/spec/types.js";
import { contractInput, contractOf, input, type Source } from "./sc02.js";
import { codesOf, LISTS, sc03, specPolicy, textOf } from "./sc03.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-476: the org policy's `spec.signals.SC03`, and a reviewer's approval, which lets a `block` bind the description's
// contract for SC02 and SC03 alike. An approval can only make the check stricter; the last test here holds it to that.

const STANDS: ContractApproval = { state: "stands", by: "Reviewer-1" };
const CHANGED: ContractApproval = { state: "unusable", reason: "changed" };
const LIMITED =
  "The org policy sets SC03 to block, which applies only to a contract from pharn.dev or one a reviewer approved, so this is a warning.";
const FAILS = "The org policy sets SC03 to block, so this fails the check.";

describe("the level of SC03", () => {
  it.each<[PolicySeverity | undefined, Source, ContractApproval | undefined, string]>([
    [undefined, "app", undefined, "warn"],
    ["info", "app", undefined, "info"],
    ["warn", "app", undefined, "warn"],
    ["block", "app", undefined, "error"],
    ["block", "description", undefined, "warn"],
    ["block", "file", undefined, "warn"],
    ["block", "description", STANDS, "error"],
    ["block", "description", { state: "not-counted" }, "warn"],
    ["block", "description", CHANGED, "warn"],
    ["warn", "description", STANDS, "warn"],
    ["info", "description", STANDS, "info"],
  ])("an app policy with %s, a contract from %s and the approval %o give %s", (severity, source, approval, level) => {
    const report = sc03("outside", {
      source,
      ...(approval === undefined ? {} : { approval }),
      policy: specPolicy(severity === undefined ? {} : { SC03: severity }),
    });
    expect(report.messages.find((m) => m.code === "TASK_CONTRACT_SC03")?.level).toBe(level);
    expect(report.spec?.signals[0]?.severity).toBe(level === "error" ? "block" : level);
    const limited = severity === "block" && level === "warn";
    expect(report.spec?.scope?.limitedBySource).toBe(limited ? true : undefined);
    expect(textOf(report, "TASK_CONTRACT_SC03").endsWith(LIMITED)).toBe(limited);
    if (level === "error") expect(report.verdict).toBe("fail");
  });

  it("off checks nothing, and leaves SC02 as it is; SC02's off leaves SC03", () => {
    const off = sc03("outside", { policy: specPolicy({ SC03: "off", SC02: "block" }), source: "app" });
    expect(off.spec?.scope).toEqual({ checked: false, reason: "policy-off" });
    expect(off.spec?.testResults).toMatchObject({ checked: false, reason: "no-tests" });
    expect(codesOf(off)).toEqual([]);
    const other = sc03("outside", { policy: specPolicy({ SC02: "off" }) });
    expect(other.spec?.testResults).toEqual({ checked: false, reason: "policy-off" });
    expect(codesOf(other)).toEqual([["warn", "TASK_CONTRACT_SC03"]]);
  });

  it("the accept label, which lowers test-integrity blocks, does not lift it", () => {
    const report = sc03("outside", { source: "app", policy: specPolicy({ SC03: "block" }) });
    const accepted = acceptTestIntegrity(report, { label: "pharn/accepted", by: "Reviewer-1" });
    expect(codesOf(accepted)).toEqual([["error", "TASK_CONTRACT_SC03"]]);
    expect(accepted.verdict).toBe("fail");
  });
});

describe("a reviewer's approval binds SC02 too", () => {
  const run = (approval?: ContractApproval) =>
    sc03("inside", {
      contract: { ...contractOf({ AC1: ["test/auth.test.ts::fails"] }), ...LISTS },
      ...(approval === undefined ? {} : { approval }),
      policy: specPolicy({ SC02: "block" }),
      extra: {},
    });

  it("a test that is not proven is an error once the contract is approved", () => {
    const all = /^TASK_CONTRACT_/;
    expect(codesOf(run(), all)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(codesOf(run(STANDS), all)).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run(STANDS).spec?.approval).toEqual(STANDS);
  });
});

describe("block, and a run that cannot tell", () => {
  const block = specPolicy({ SC03: "block" });

  it("no diff is an error where the block binds and the contract has lists", () => {
    const bound = sc03(null, { source: "app", policy: block });
    expect(codesOf(bound)).toEqual([["error", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    expect(textOf(bound, "TASK_CONTRACT_SCOPE_NOT_CHECKED").endsWith(FAILS)).toBe(true);
    expect(codesOf(sc03(null, { approval: STANDS, policy: block }))).toEqual([
      ["error", "TASK_CONTRACT_SCOPE_NOT_CHECKED"],
    ]);
    expect(codesOf(sc03(null, { policy: block }))).toEqual([["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    for (const diff of [null, "outside"]) {
      const none = sc03(diff, { source: "app", lists: {}, policy: block });
      expect(codesOf(none)).toEqual([["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    }
  });

  const reading = (taskContract: TaskContractInput, policy?: ResolvedPolicy) => {
    const report = check(input({ taskContract, ...(policy === undefined ? {} : { policy }) }));
    expectValidReport(report);
    return report;
  };

  it("an unreadable description fails under any policy's block, with one message that names the signals", () => {
    const taskContract: TaskContractInput = { source: "none", reason: "description-unreadable" };
    for (const source of ["app", "file"] as const) {
      const report = reading(taskContract, specPolicy({ SC02: "block", SC03: "block" }, source));
      expect(codesOf(report, /^TASK_CONTRACT_/)).toEqual([["error", "TASK_CONTRACT_UNAVAILABLE"]]);
      expect(textOf(report, "TASK_CONTRACT_UNAVAILABLE")).toContain("The org policy sets SC02 and SC03 to block");
    }
    expect(codesOf(reading(taskContract, specPolicy({ SC03: "warn" })), /^TASK_CONTRACT_/)).toEqual([
      ["warn", "TASK_CONTRACT_UNAVAILABLE"],
    ]);
  });

  it.each(["changed", "no-contract", "unreadable"] as const)(
    "an approval that is %s is an error under block, a warning otherwise, whatever contract is in use or none",
    (reason) => {
      const approval: ContractApproval = { state: "unusable", reason };
      const inputs: TaskContractInput[] = [
        { ...contractInput({ ...contractOf({}), ...LISTS }, "app"), approval },
        { ...contractInput({ ...contractOf({}), ...LISTS }, "description"), approval },
        { source: "none", reason: "no-block", approval },
        { source: "none", reason: "unusable", from: "description", problem: { reason: "not-json" }, approval },
      ];
      for (const taskContract of inputs) {
        const level = (policy?: ResolvedPolicy) => {
          const report = reading(taskContract, policy);
          expect(report.spec?.approval).toEqual(approval);
          return report.messages.find((m) => m.code === "TASK_CONTRACT_APPROVAL_UNUSABLE")?.level;
        };
        expect(level(specPolicy({ SC03: "block" }))).toBe("error");
        expect(level(specPolicy({ SC02: "block" }, "file"))).toBe("error");
        expect(level(specPolicy({ SC03: "warn" }))).toBe("warn");
        expect(level()).toBe("warn");
      }
    },
  );

  it("a label nobody who counts applied is a note; with both signals off nothing is said of an approval", () => {
    const ignored = sc03("inside", { approval: { state: "not-counted" }, policy: block });
    expect(codesOf(ignored)).toEqual([["info", "TASK_CONTRACT_APPROVAL_IGNORED"]]);
    const off = sc03("inside", { approval: CHANGED, policy: specPolicy({ SC02: "off", SC03: "off" }) });
    expect(off.spec).not.toHaveProperty("approval");
    expect(codesOf(off)).toEqual([]);
  });
});

describe("a policy file, which the pull request carries", () => {
  function run(
    head: PolicySeverity | undefined,
    base: PolicySeverity | undefined | "absent",
    approval?: ContractApproval,
  ) {
    const words = { coverageFormat: () => "", threshold: "", exclude: "", coverageRoot: "", noCoverageFile: "" };
    const resolved = resolveInputs({}, { coverageFile: "lcov.info" }, words);
    if (!resolved.ok) throw new Error("resolveInputs failed");
    const layers = { config: {}, raw: { coverageFile: "lcov.info" }, resolved: resolved.inputs };
    const policyOf = (severity: PolicySeverity | undefined) =>
      specPolicy(severity === undefined ? {} : { SC03: severity }, "file");
    const policyFileBase =
      base === "absent"
        ? ({ kind: "absent" } as const)
        : ({ kind: "document", document: policyOf(base).document as PolicyDocument } as const);
    const application = applyPolicy(layers, policyOf(head), policyFileBase);
    const policy = application.policy as ResolvedPolicy;
    const report = sc03("outside", {
      policy,
      ...(approval === undefined ? {} : { approval }),
      extra: { policyFileBase, policyIgnored: application.ignored },
    });
    return {
      policy,
      level: report.messages.find((m) => m.code === "TASK_CONTRACT_SC03")?.level,
      looser: textOf(report, "POLICY_OVERRIDE_IGNORED").includes("spec.signals.SC03"),
    };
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
    expect(run(head, base)).toMatchObject({ level: "warn", looser });
    // An approval binds under a policy file too, and shows that the block was kept.
    expect(run(head, base, STANDS).level).toBe(block ? "error" : "warn");
  });

  it("either signal asks for the read, and off asks for nothing", () => {
    expect(policyReadsContract(specPolicy({ SC03: "info" }))).toBe(true);
    expect(policyReadsContract(specPolicy({ SC02: "off", SC03: "warn" }))).toBe(true);
    expect(policyReadsContract(specPolicy({ SC02: "off", SC03: "off" }))).toBe(false);
    expect(policyReadsContract(run("off", "warn").policy)).toBe(true);
  });

  it("nobody gave a contract: one note for each signal the policy asks for (the CLI)", () => {
    const run = (policy: ResolvedPolicy) => codesOf(check(input({ policy })), /^TASK_CONTRACT_/);
    const tests = ["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"];
    const paths = ["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"];
    expect(run(specPolicy({ SC02: "block", SC03: "block" }, "file"))).toEqual([tests, paths]);
    expect(run(specPolicy({ SC03: "warn" }))).toEqual([paths]);
    expect(run(specPolicy({ SC02: "warn", SC03: "off" }))).toEqual([tests]);
  });
});

// What could a pull request author do with a forged, hidden or stale approval? Only make their own check harder to pass.
describe("an approval never lowers anything", () => {
  const RANK = { info: 0, warn: 1, error: 2 };
  const VERDICT = { pass: 0, warn: 1, fail: 2 };
  const approvals: ContractApproval[] = [
    STANDS,
    { state: "not-counted" },
    CHANGED,
    { state: "unusable", reason: "no-contract" },
    { state: "unusable", reason: "unreadable" },
  ];
  const contract = { ...contractOf({ AC1: ["test/auth.test.ts::fails"] }), ...LISTS };
  const whole = (["app", "description", "file"] as const).map((source) => contractInput(contract, source));
  const passing = whole.map((entry) => ({ ...entry, contract: contractOf({ AC1: ["test/auth.test.ts::passes"] }) }));
  const inputs: TaskContractInput[] = [
    ...whole,
    ...passing,
    { source: "none", reason: "no-block" },
    { source: "none", reason: "description-unreadable" },
    { source: "none", reason: "unusable", from: "description", problem: { reason: "nested" } },
    { source: "none", reason: "reference-only", taskId: "T-1", app: "not-asked" },
  ];
  const levels = ["off", "info", "warn", "block"] as const;
  const policies = [
    undefined,
    ...(["app", "file"] as const).flatMap((source) =>
      levels.flatMap((SC02) => levels.map((SC03) => specPolicy({ SC02, SC03 }, source))),
    ),
  ];
  const diffs = [
    { parsed: [{ path: "src/x.ts", oldPath: "src/x.ts", status: "modified" as const, addedLines: [1] }] },
    { unavailable: "no base" },
  ];

  it.each(approvals)("%o", { timeout: 60_000 }, (approval) => {
    for (const taskContract of inputs) {
      for (const policy of policies) {
        for (const diff of diffs) {
          const run = (value: TaskContractInput) =>
            check(
              input({
                diff,
                taskContract: value,
                ...(policy === undefined ? {} : { policy }),
              }),
            );
          const without = run(taskContract);
          const approved = run({ ...taskContract, approval });
          expect(VERDICT[approved.verdict]).toBeGreaterThanOrEqual(VERDICT[without.verdict]);
          for (const { code, level } of without.messages) {
            const now = approved.messages.find((m) => m.code === code);
            expect(now, code).toBeDefined();
            expect(RANK[now?.level ?? "info"], code).toBeGreaterThanOrEqual(RANK[level]);
          }
          const strength = (report: typeof without) =>
            (report.spec?.signals ?? []).map((s) => ["info", "warn", "block"].indexOf(s.severity));
          const before = strength(without);
          expect(strength(approved)).toHaveLength(before.length);
          strength(approved).forEach((rank, i) => {
            expect(rank).toBeGreaterThanOrEqual(before[i] ?? 0);
          });
        }
      }
    }
  });
});
