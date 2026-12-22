import { beforeAll, describe, expect, it } from "vitest";
import { acceptTestIntegrity } from "../src/acceptLabel.js";
import { resolveInputs } from "../src/inputs.js";
import { type JunitResults, parseJunitSources } from "../src/junit/results.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument, PolicySeverity } from "../src/policy/types.js";
import type { ReportSpecScope, ReportSpecTestResults } from "../src/report.js";
import { policyReadsContract } from "../src/spec/policy.js";
import type { ContractApproval, TaskContract, TaskContractInput } from "../src/spec/types.js";
import { contractInput, contractOf, input, junitFile, junitText, type Source } from "./sc02.js";
import { codesOf, LISTS, sc03, scoped, specPolicy, textOf } from "./sc03.js";
import { expectValidReport } from "./schema.js";
import { check, type TextCheckInput } from "./text-coverage.js";

// CORE-476: the org policy's `spec.signals.SC03`, and a reviewer's approval, which lets a `block` bind the description's
// contract for SC02 and SC03 alike. An approval can only make the check stricter; the last test here holds it to that.

const STANDS: ContractApproval = { state: "stands", by: "Reviewer-1" };
const CHANGED: ContractApproval = { state: "unusable", reason: "changed" };
const LIMITED =
  "The org policy sets SC03 to block, which applies only to a contract from pharn.dev or one a reviewer approved, so this is a warning.";
const FAILS = "The org policy sets SC03 to block, so this fails the check.";
const named = (name: string) => `test/auth.test.ts::${name}`;
/** The run's JUnit results: all of them read, and with one file that could not be. */
const READ = parseJunitSources({ files: [junitFile("outcomes")] });
const PARTLY_READ = parseJunitSources({ files: [junitFile("outcomes"), junitText("<broken", "b.xml")] });

/** The report of a run of check(), validated against the schema. */
function checked(extra: Partial<TextCheckInput>) {
  const report = check(input(extra));
  expectValidReport(report);
  return report;
}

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
  const all = /^TASK_CONTRACT_/;
  const run = (
    approval?: ContractApproval,
    {
      test = "fails",
      junit,
      lists = LISTS,
      policy = specPolicy({ SC02: "block" }),
    }: { test?: string; junit?: JunitResults; lists?: Partial<typeof LISTS>; policy?: ResolvedPolicy } = {},
  ) =>
    sc03("inside", {
      contract: { ...scoped(lists), criteria: contractOf({ AC1: [named(test)] }).criteria },
      ...(approval === undefined ? {} : { approval }),
      policy,
      extra: { junit },
    });

  it("a test that is not proven is an error once the contract is approved", () => {
    expect(codesOf(run(), all)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(codesOf(run(STANDS), all)).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(run(STANDS).spec?.approval).toEqual(STANDS);
  });

  it("a named test that failed is a warning, and fails the check once the contract is approved", () => {
    const own = run(undefined, { junit: READ });
    expect(codesOf(own, all)).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
    expect(own.spec?.testResults).toEqual({ checked: true, passed: 0, notPassed: 1, limitedBySource: true });
    expect(own.spec?.signals).toMatchObject([{ id: "SC02", severity: "warn", result: "failed" }]);
    expect(own.verdict).toBe("warn");
    const approved = run(STANDS, { junit: READ });
    expect(codesOf(approved, all)).toEqual([["error", "TASK_CONTRACT_SC02"]]);
    expect(approved.spec?.testResults).toEqual({ checked: true, passed: 0, notPassed: 1 });
    expect(approved.spec?.signals).toMatchObject([
      { id: "SC02", severity: "block", test: named("fails"), result: "failed" },
    ]);
    expect(approved.verdict).toBe("fail");
  });

  it("results that were not all read are a note, and fail the check once the contract is approved", () => {
    const own = run(undefined, { test: "passes", junit: PARTLY_READ });
    expect(codesOf(own, all)).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(own.verdict).not.toBe("fail");
    const approved = run(STANDS, { test: "passes", junit: PARTLY_READ });
    expect(codesOf(approved, all)).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(approved.spec?.testResults).toEqual({ checked: true, passed: 1, notPassed: 0, incomplete: true });
    expect(approved.verdict).toBe("fail");
    expect(codesOf(run(STANDS, { test: "passes", junit: READ }), all)).toEqual([]);
  });

  it("a contract without path lists is bound for its tests, and its paths stay a note", () => {
    const policy = specPolicy({ SC02: "block", SC03: "block" });
    const approved = run(STANDS, { junit: READ, lists: {}, policy });
    expect(codesOf(approved, all)).toEqual([
      ["error", "TASK_CONTRACT_SC02"],
      ["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"],
    ]);
    expect(approved.spec?.scope).toEqual({ checked: false, reason: "no-scope" });
    expect(approved.verdict).toBe("fail");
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
    return checked({ taskContract, ...(policy === undefined ? {} : { policy }) });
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
    const run = (policy: ResolvedPolicy) => codesOf(checked({ policy }), /^TASK_CONTRACT_/);
    const tests = ["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"];
    const paths = ["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"];
    expect(run(specPolicy({ SC02: "block", SC03: "block" }, "file"))).toEqual([tests, paths]);
    expect(run(specPolicy({ SC03: "warn" }))).toEqual([paths]);
    expect(run(specPolicy({ SC02: "warn", SC03: "off" }))).toEqual([tests]);
  });
});

// What could a pull request author do with a forged, hidden or stale approval? Only make their own check harder to pass.
describe("an approval never lowers anything", () => {
  const failing = { ...contractOf({ AC1: [named("passes"), named("fails")] }), ...LISTS };
  const passing = contractOf({ AC1: [named("passes")] });
  // A contract, the run's JUnit results and what SC02 and SC03 make of them: a row like another one would test nothing.
  // The changed path is outside the lists of `failing` and inside those of `passing`; the last contract names no test and
  // has no path lists.
  const rows: Array<[TaskContract, JunitResults | undefined, ReportSpecTestResults, Partial<ReportSpecScope>]> = [
    [failing, undefined, { checked: false, reason: "no-junit" }, { outside: 1 }],
    [failing, READ, { checked: true, passed: 1, notPassed: 1 }, { outside: 1 }],
    [failing, PARTLY_READ, { checked: true, passed: 1, notPassed: 1, incomplete: true }, { outside: 1 }],
    [passing, undefined, { checked: false, reason: "no-junit" }, { outside: 0 }],
    [passing, READ, { checked: true, passed: 1, notPassed: 0 }, { outside: 0 }],
    [passing, PARTLY_READ, { checked: true, passed: 1, notPassed: 0, incomplete: true }, { outside: 0 }],
    [scoped({}), undefined, { checked: false, reason: "no-tests" }, { checked: false, reason: "no-scope" }],
  ];
  const inputs: Array<{ taskContract: TaskContractInput; junit?: JunitResults | undefined }> = [
    ...(["app", "description", "file"] as const).flatMap((source) =>
      rows.map(([contract, junit]) => ({ taskContract: contractInput(contract, source), junit })),
    ),
    { taskContract: { source: "none", reason: "no-block" } },
    { taskContract: { source: "none", reason: "description-unreadable" } },
    { taskContract: { source: "none", reason: "unusable", from: "description", problem: { reason: "nested" } } },
    { taskContract: { source: "none", reason: "reference-only", taskId: "T-1", app: "not-asked" } },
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
  const runs = inputs.flatMap((entry) =>
    policies.flatMap((policy) => diffs.map((diff) => ({ ...entry, policy, diff }))),
  );
  type Run = (typeof runs)[number];

  const RANK = { pass: 0, info: 0, warn: 1, error: 2, fail: 2, block: 2 };
  /** All an approval could lower, as ranks: the verdict, every message of a code and every finding of a signal. */
  function ranksOf(run: Run, approval?: ContractApproval): Map<string, number[]> {
    const taskContract = approval === undefined ? run.taskContract : { ...run.taskContract, approval };
    const report = checked({ ...run, taskContract });
    const ranks = new Map<string, number[]>([
      ["verdict", [RANK[report.verdict]]],
      ["SC02", []],
      ["SC03", []],
    ]);
    const add = (name: string, rank: number) => ranks.set(name, [...(ranks.get(name) ?? []), rank]);
    for (const { code, level } of report.messages) add(code, RANK[level]);
    for (const signal of report.spec?.signals ?? []) add(signal.id, RANK[signal.severity]);
    return ranks;
  }

  // Each run without an approval, made once for all of them.
  let cells: Array<{ run: Run; before: Map<string, number[]> }> = [];
  beforeAll(() => {
    cells = runs.map((run) => ({ run, before: ranksOf(run) }));
  }, 60_000);

  it("the runs reach every outcome of SC02 and every code of a contract, so no axis is empty", () => {
    for (const [contract, junit, tests, scope] of rows) {
      const { spec } = checked({ taskContract: contractInput(contract, "description"), junit });
      expect(spec?.testResults).toEqual(tests);
      expect(spec?.scope).toMatchObject(scope);
    }
    const codes = new Set(cells.flatMap(({ before }) => [...before.keys()].filter((name) => /^TASK_/.test(name))));
    expect([...codes].sort()).toEqual([
      "TASK_CONTRACT_SC02",
      "TASK_CONTRACT_SC03",
      "TASK_CONTRACT_SCOPE_NOT_CHECKED",
      "TASK_CONTRACT_TESTS_NOT_CHECKED",
      "TASK_CONTRACT_UNAVAILABLE",
      "TASK_CONTRACT_UNUSABLE",
    ]);
  });

  const everywhere = (code: string) => ["app", "description", "file", "none"].map((source) => `${source} ${code}`);
  // What each approval raises or adds, and for which contract. Only one that stands raises a level, and only the
  // description's; the others add their own message.
  it.each<[ContractApproval, string[]]>([
    [
      STANDS,
      [
        "description SC02",
        "description SC03",
        "description TASK_CONTRACT_SC02",
        "description TASK_CONTRACT_SC03",
        "description TASK_CONTRACT_SCOPE_NOT_CHECKED",
        "description TASK_CONTRACT_TESTS_NOT_CHECKED",
      ],
    ],
    [{ state: "not-counted" }, everywhere("TASK_CONTRACT_APPROVAL_IGNORED")],
    [CHANGED, everywhere("TASK_CONTRACT_APPROVAL_UNUSABLE")],
    [{ state: "unusable", reason: "no-contract" }, everywhere("TASK_CONTRACT_APPROVAL_UNUSABLE")],
    [{ state: "unusable", reason: "unreadable" }, everywhere("TASK_CONTRACT_APPROVAL_UNUSABLE")],
  ])("%o", { timeout: 60_000 }, (approval, raises) => {
    const lowered: string[] = [];
    const raised = new Set<string>();
    for (const { run, before } of cells) {
      const after = ranksOf(run, approval);
      const { source } = run.taskContract;
      // As many as before too: an approval takes nothing away and finds nothing new.
      for (const [name, ranks] of before) {
        const now = after.get(name) ?? [];
        if (now.length !== ranks.length || ranks.some((rank, i) => (now[i] ?? -1) < rank)) {
          lowered.push(`${source} ${name} under ${JSON.stringify(run.policy)}`);
        }
      }
      for (const [name, ranks] of after) {
        const higher = ranks.some((rank, i) => rank > (before.get(name)?.[i] ?? -1));
        if (name !== "verdict" && higher) raised.add(`${source} ${name}`);
      }
    }
    expect(lowered).toEqual([]);
    expect([...raised].sort()).toEqual(raises);
  });
});
