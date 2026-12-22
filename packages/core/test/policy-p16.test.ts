import { describe, expect, it } from "vitest";
import { acceptTestIntegrity } from "../src/acceptLabel.js";
import type { PolicyDocument } from "../src/policy/types.js";
import { policyReadsContract } from "../src/spec/policy.js";
import type { TaskContractInput } from "../src/spec/types.js";
import {
  appPolicy,
  contractFrom,
  DECLARED,
  filePolicy,
  LOGIN,
  messagesOf,
  NO_BLOCK,
  PERSON,
  p16,
  p16Finding,
  p16Policy,
  runP16,
  UNUSABLE,
} from "./p16-run.js";
import { expectValidReport } from "./schema.js";

// Policy rule P16 (CORE-477): an agent pull request under a policy that sets it needs a task contract in use. Any
// source meets it, whoever approved it; every other case is one violation that says why, in fixed words.

const BLOCK = p16Policy("block");
const TASK = "MARKED-9041";
const none = (extra: object) => ({ source: "none", ...extra }) as TaskContractInput;

describe("P16: what violates it", () => {
  const CASES: [string, TaskContractInput | null, string][] = [
    ["no block", NO_BLOCK, "its description holds no pharn-task-contract block"],
    ["an unusable block", UNUSABLE, "the block in its description cannot be used"],
    [
      "an unusable file",
      none({ reason: "unusable", from: "file", problem: { reason: "not-found" } }),
      "the file the caller named cannot be used",
    ],
    ...(["unknown", "no-answer"] as const).map((app): [string, TaskContractInput, string] => [
      `only an id, pharn.dev: ${app}`,
      none({ reason: "reference-only", taskId: TASK, app }),
      "its description names only a task id, and pharn.dev gave no contract for it",
    ]),
    [
      "only an id, pharn.dev: not-asked",
      none({ reason: "reference-only", taskId: TASK, app: "not-asked" }),
      "its description names only a task id, and this run could not ask pharn.dev for its contract",
    ],
    [
      "a file with only an id",
      none({ reason: "reference-only", taskId: TASK }),
      "the file names only a task id, and the CLI asks nobody",
    ],
    ["an unreadable description", none({ reason: "description-unreadable" }), "its description could not be read"],
    [
      "an event without a description",
      none({ reason: "no-pull-request" }),
      "this event reads no description; run the check on pull_request",
    ],
    ["a run of the Action that read nothing", null, "this run read no task contract"],
  ];

  it.each(CASES)("%s", (_name, contract, words) => {
    const report = runP16({ policy: appPolicy(BLOCK), contract });
    expect(p16(report)).toEqual([
      {
        id: "P16",
        severity: "block",
        path: null,
        line: null,
        detail: `agent PR has no usable task contract: ${words}`,
      },
    ]);
    expect(messagesOf(report, "POLICY_P16")).toMatchObject([
      {
        level: "error",
        text: `The org policy requires an agent pull request to carry a task contract, and this one has none that can be used: ${words}. It counts as an agent PR by: a bot author.`,
        fix: { kind: "request-review" },
      },
    ]);
    expect(report.verdict).toBe("fail");
    // The Action logs the text of an error: no task id, glob, label or login may be in one.
    const texts = JSON.stringify([p16(report), messagesOf(report, "POLICY_P16")]);
    for (const secret of [TASK, LOGIN, "docs/**", "package.json"]) expect(texts).not.toContain(secret);
  });
});

describe("P16: what meets it", () => {
  it.each(["app", "description", "file"] as const)("a contract in use from the %s", (source) => {
    const report = runP16({ policy: appPolicy(BLOCK), contract: contractFrom(source) });
    expect(p16(report)).toEqual([]);
    expect(messagesOf(report, "POLICY_P16")).toEqual([]);
  });

  it("the description's contract, whatever pharn.dev said and whoever approved it", () => {
    const own = contractFrom("description");
    const approvals = [
      undefined,
      { state: "stands", by: "Reviewer-1" },
      { state: "not-counted" },
      { state: "unusable", reason: "changed" },
    ] as const;
    for (const app of ["unknown", "not-asked", "no-answer"] as const) {
      for (const approval of approvals) {
        const contract = { ...own, app, ...(approval === undefined ? {} : { approval }) } as TaskContractInput;
        expect(p16Finding(runP16({ policy: appPolicy(BLOCK), contract }))).toBeUndefined();
      }
    }
  });
});

describe("P16: whom it judges, and at which level", () => {
  it("not a person's pull request, and no pull request at all", () => {
    for (const facts of [PERSON, { pr: null }]) {
      const report = runP16({ policy: appPolicy(BLOCK), facts, contract: UNUSABLE });
      expect(p16(report)).toEqual([]);
      expect(messagesOf(report, "TASK_CONTRACT_UNUSABLE")).toMatchObject([{ level: "warn" }]);
    }
  });

  it("a pull request whose evidence could not be read counts as an agent's", () => {
    const facts = { pr: { author: { login: "octocat", type: "User" as const }, labels: [], commits: null } };
    expect(p16Finding(runP16({ policy: appPolicy(BLOCK), facts }))?.[0]).toBe("block");
  });

  it("nothing without a key: the report is the one it was, and nobody reads a contract", () => {
    for (const policy of [appPolicy(p16Policy("no-key")), filePolicy(p16Policy("no-key"))]) {
      expect(policyReadsContract(policy)).toBe(false);
      const report = runP16({ policy, contract: null });
      expect(JSON.stringify(report)).not.toMatch(/P16|TASK_CONTRACT|"spec"/);
    }
  });

  it("the accept label does not lift it, nor the error about an unusable block", () => {
    const report = runP16({ policy: appPolicy(BLOCK), contract: UNUSABLE });
    const accepted = acceptTestIntegrity(report, { label: "pharn/accepted", by: "Reviewer-1" });
    expectValidReport(accepted);
    expect(p16Finding(accepted)?.[0]).toBe("block");
    expect(messagesOf(accepted, "TASK_CONTRACT_UNUSABLE")).toMatchObject([{ level: "error" }]);
    expect(accepted.verdict).toBe("fail");
  });

  /** `agents.task_contract`, `policy.rules.P16` and the level that applies. */
  const LEVELS = [
    ["block", undefined, "block"],
    ["warn", undefined, "warn"],
    ["info", undefined, "info"],
    ["off", undefined, null],
    [undefined, "block", "block"],
    [undefined, "warn", "warn"],
    [undefined, "off", null],
    ["warn", "block", "block"],
    ["block", "info", "block"],
    ["off", "info", "info"],
    ["info", "off", "info"],
    ["off", "off", null],
  ] as const;

  it.each(LEVELS)("agents.task_contract %s, policy.rules.P16 %s: %s", (feature, rule, applied) => {
    const document: PolicyDocument = {
      version: 1,
      ...(feature === undefined ? {} : { agents: { task_contract: feature } }),
      ...(rule === undefined ? {} : { policy: { rules: { P16: rule } } }),
    };
    for (const policy of [appPolicy(document), filePolicy(document)]) {
      expect(policyReadsContract(policy)).toBe(applied !== null);
      const report = runP16({ policy, contract: UNUSABLE });
      expect(p16Finding(report)?.[0] ?? null).toBe(applied);
      const level = applied === null ? [] : [{ block: "error", warn: "warn", info: "info" }[applied]];
      expect(messagesOf(report, "POLICY_P16").map((m) => m.level)).toEqual(level);
      // An unusable contract is an error only where P16 blocks the pull request for it.
      const [unusable] = messagesOf(report, "TASK_CONTRACT_UNUSABLE");
      const words = " The org policy requires a task contract (P16), so this fails the check.";
      expect(unusable?.level).toBe(applied === "block" ? "error" : "warn");
      expect(unusable?.text.endsWith(words)).toBe(applied === "block");
      expect(report.verdict === "fail").toBe(applied === "block");
    }
  });
});

describe("P16: the CLI, whose caller declares the agent pull request", () => {
  it("is not judged without a contract file, and one note says so", () => {
    const report = runP16({ policy: filePolicy(BLOCK), facts: DECLARED, contract: null });
    expect(p16(report)).toEqual([]);
    const notes = messagesOf(report, "TASK_CONTRACT_UNAVAILABLE");
    expect(notes).toMatchObject([{ level: "info" }]);
    expect(notes[0]?.text).toContain("(P16), and no task contract was given (`--task-contract` in the CLI)");
    // P16 alone asks for neither signal, so their notes stay out.
    expect(report.messages.filter((m) => /TASK_CONTRACT_(TESTS|SCOPE)/.test(m.code))).toEqual([]);
    expect(report.verdict).not.toBe("fail");
  });

  it("is judged with one: a file that cannot be used violates it", () => {
    expect(p16Finding(runP16({ policy: filePolicy(BLOCK), facts: DECLARED, contract: UNUSABLE }))?.[0]).toBe("block");
    expect(p16(runP16({ policy: filePolicy(BLOCK), facts: DECLARED, contract: contractFrom("file") }))).toEqual([]);
  });

  it("gives no note for an exempt change or a policy without the key", () => {
    const exempt = runP16({ policy: filePolicy(BLOCK), facts: DECLARED, contract: null, diff: "docs-only" });
    const noKey = runP16({ policy: filePolicy(p16Policy("no-key")), facts: DECLARED, contract: null });
    for (const report of [exempt, noKey]) expect(messagesOf(report, "TASK_CONTRACT_UNAVAILABLE")).toEqual([]);
  });
});
