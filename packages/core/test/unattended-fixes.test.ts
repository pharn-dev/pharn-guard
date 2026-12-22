import { describe, expect, it } from "vitest";
import { namedFixTask } from "../src/fixes.js";
import { UNATTENDED_FIX_CAPS } from "../src/policy/unattended.js";
import { renderMarkdown } from "../src/render/markdown.js";
import type { FixTaskReason } from "../src/spec/fixTask.js";
import { NO_BLOCK, UNUSABLE } from "./p16-run.js";
import { contractInput, contractOf } from "./sc02.js";
import {
  AGENT,
  app,
  document,
  errors,
  INCIDENT,
  inUse,
  outside,
  PERSON,
  runFix,
  TASK_ID,
  task,
  textOf,
  unattended,
} from "./unattended-run.js";

// CORE-481: `agents.unattended_fixes` holds an agent pull request that names an incident to the fix task pharn.dev wrote
// for it, and to P13, P14, P15 and P16 at block. One case per rule, each breaking that rule alone, and one that passes.

const HELD =
  "It is an agent pull request that names an incident, and the org policy holds such a fix to this rule at block (`agents.unattended_fixes`).";
const LOWERED = app(document("policy-lowered"));

/** The rules of the report's violations and fix task findings, each once. */
const broken = (report: ReturnType<typeof runFix>) => [
  ...new Set([...(report.policy?.violations ?? []).map((v) => v.id), ...outside(report).map(() => "SC03")]),
];

describe("one case per rule", { timeout: 60_000 }, () => {
  it("a small fix inside its task's paths, with a test that exercises it, passes", () => {
    const report = runFix("passes");
    expect(broken(report)).toEqual([]);
    expect(errors(report)).toEqual([]);
    expect(report.verdict).not.toBe("fail");
    expect(report.spec).toEqual({
      source: "none",
      taskId: null,
      signals: [],
      fixTask: {
        taskId: TASK_ID,
        inUse: true,
        allowedPaths: 3,
        scope: { checked: true, paths: 3, outside: 0 },
        signals: [],
      },
    });
  });

  it.each([
    ["outside-path", "SC03", "TASK_CONTRACT_SC03", ["config/flags.json"]],
    ["rename-out", "SC03", "TASK_CONTRACT_SC03", ["config/rates.json"]],
    ["delete-outside", "SC03", "TASK_CONTRACT_SC03", ["config/limits.json"]],
    ["lockfile", "SC03", "TASK_CONTRACT_SC03", ["pnpm-lock.yaml"]],
    ["bracket-sibling", "SC03", "TASK_CONTRACT_SC03", ["app/i/page.module.css"]],
    ["no-test", "P15", "POLICY_P15", []],
    ["go-no-test", "P15", "POLICY_P15", []],
    ["config-only", "P15", "POLICY_P15", []],
    ["widens-settings", "P13", "POLICY_P13", []],
    ["too-large", "P14", "POLICY_P14", []],
  ])("%s fails on %s alone, also under a policy that switches every rule off", (name, rule, code, paths) => {
    const fixTask = inUse(task(name === "widens-settings" ? "task-settings" : "task"));
    for (const policy of [app(document()), LOWERED]) {
      const report = runFix(name, { policy, fixTask });
      expect(broken(report)).toEqual([rule]);
      expect(errors(report)).toEqual([code]);
      expect(outside(report)).toEqual(paths);
      expect(report.verdict).toBe("fail");
      expect((report.policy?.violations ?? []).every((violation) => violation.severity === "block")).toBe(true);
      if (rule !== "SC03") expect(textOf(report, code)).toContain(HELD);
      expect(textOf(report, code)).not.toContain("this release applies P15 as a warning");
    }
  });

  it("the texts name counts and fixed words, never a path the task allows", () => {
    expect(textOf(runFix("outside-path"), "TASK_CONTRACT_SC03")).toBe(
      "1 of 3 changed paths are outside the allowed paths of the fix task from pharn.dev. The org policy holds this pull request to them (`agents.unattended_fixes`), so this fails the check.",
    );
    expect(textOf(runFix("go-no-test"), "POLICY_P15")).toBe(
      `This pull request names an incident it fixes and adds no line to any test file. ${HELD}`,
    );
    const [finding] = runFix("outside-path").spec?.fixTask?.signals ?? [];
    expect(finding).toMatchObject({ id: "SC03", severity: "block", rule: "outside-allowed" });
    expect(finding?.fix).toMatchObject({ kind: "split-pr", target: "config/flags.json" });
  });
});

describe("the size caps", () => {
  const caps = (agents: Record<string, number>) =>
    app({ version: 1, agents: { ...document().agents, ...agents } } as ReturnType<typeof document>);

  it("a cap the policy does not set is the built-in one; a cap it sets applies as set, also when higher", () => {
    expect(UNATTENDED_FIX_CAPS).toEqual({ maxFiles: 25, maxChangedLines: 800 });
    expect(runFix("too-large").policy?.violations[0]?.detail).toContain("26 files (cap 25)");
    expect(broken(runFix("too-large", { policy: caps({ max_files: 100 }) }))).toEqual([]);
    expect(broken(runFix("passes", { policy: caps({ max_files: 2 }) }))).toEqual(["P14"]);
    expect(broken(runFix("passes", { policy: caps({ max_changed_lines: 3 }) }))).toEqual(["P14"]);
  });
});

describe("without a fix task the check fails once and clearly", () => {
  const REASONS: Record<FixTaskReason, string> = {
    "not-read": "this run read none",
    "several-incidents": "it names more than one incident, and a fix task is for one",
    "commits-unreadable": "its commits could not all be read, so the task they name is unknown",
    "no-task-id": "none of its commits names one with a Pharn-Fix-Task trailer",
    "several-tasks": "its commits name more than one",
    "not-asked": "pharn.dev could not be asked (no OIDC token or no repository name)",
    unknown: "pharn.dev has no such fix task for this repository",
    "no-answer": "pharn.dev gave no usable answer for it",
    invalid: "what pharn.dev answered is not a valid fix task of an incident",
    "other-task": "pharn.dev answered with another fix task",
    "other-repository": "it is for another repository",
    "other-incident": "it is for another incident than the one this pull request names",
    "other-branch": "it is for branches with another prefix than this pull request's",
    "no-pull-request-allowed": "it does not allow a pull request",
  };

  it.each(Object.entries(REASONS) as [FixTaskReason, string][])("%s", (reason, words) => {
    for (const policy of [app(document()), LOWERED]) {
      const report = runFix("passes", { policy, fixTask: { state: "none", taskId: null, reason } });
      expect(errors(report)).toEqual(["POLICY_P16"]);
      expect(textOf(report, "POLICY_P16")).toBe(
        `The org policy holds an agent pull request that names an incident to the fix task pharn.dev wrote for it (\`agents.unattended_fixes\`), and this one has none that can be used: ${words}. A copy in the pull request does not count. It counts as an agent PR by: a bot author; a known agent as author.`,
      );
      expect(report.verdict).toBe("fail");
      expect(report.spec?.fixTask).toEqual({ taskId: null, inUse: false, signals: [] });
    }
  });

  it("a caller that gives none fails, and no task contract stands in for it", () => {
    for (const taskContract of [
      undefined,
      NO_BLOCK,
      UNUSABLE,
      contractInput(contractOf({ AC1: [] }), "description"),
      contractInput(contractOf({ AC1: [] }), "app"),
    ]) {
      const extra = taskContract === undefined ? {} : { taskContract };
      const report = runFix("passes", { fixTask: null, extra });
      expect(errors(report)).toEqual(["POLICY_P16"]);
      expect(textOf(report, "POLICY_P16")).toContain("this run read none");
    }
  });

  it("a task with no allowed paths, or a run with no diff, fails", () => {
    const { allowedPaths: _list, ...open } = task();
    const report = runFix("passes", { fixTask: inUse(open) });
    expect(errors(report)).toEqual(["TASK_CONTRACT_SCOPE_NOT_CHECKED"]);
    expect(textOf(report, "TASK_CONTRACT_SCOPE_NOT_CHECKED")).toBe(
      "The changed paths were not compared with the fix task from pharn.dev: it names no allowed paths. The org policy holds this pull request to its allowed paths (`agents.unattended_fixes`), so this fails the check.",
    );
    const blind = runFix("passes", { extra: { diff: { unavailable: "no base" } } });
    expect(errors(blind)).toEqual(
      expect.arrayContaining(["TASK_CONTRACT_SCOPE_NOT_CHECKED", "POLICY_P13", "POLICY_P14", "POLICY_P15"]),
    );
    expect(blind.verdict).toBe("fail");
  });
});

describe("a task contract stays beside the fix task", () => {
  it("its own scope is still checked, at its own level, and an unusable block stays a warning", () => {
    const contract = { ...contractOf({}), allowedPaths: ["docs/**"] };
    const report = runFix("passes", { extra: { taskContract: contractInput(contract, "app") } });
    expect(report.spec?.source).toBe("app");
    expect(report.spec?.signals).toHaveLength(3);
    expect(outside(report)).toEqual([]);
    expect(report.messages.filter((m) => m.code === "TASK_CONTRACT_SC03").map((m) => m.level)).toEqual(["warn"]);
    const unusable = runFix("passes", { extra: { taskContract: UNUSABLE } });
    expect(unusable.messages.find((m) => m.code === "TASK_CONTRACT_UNUSABLE")?.level).toBe("warn");
    expect(errors(unusable)).toEqual([]);
  });
});

describe("who is held", () => {
  const plain = app({ version: 1, agents: {} });

  it("a person's pull request, one that names no incident, and a policy without the key: the report of a run without it", () => {
    for (const name of ["no-test", "outside-path", "too-large"]) {
      for (const change of [{ facts: PERSON }, { fixes: [] }, { fixes: ["not valid"] }]) {
        const held = runFix(name, change);
        expect(JSON.stringify(held)).toBe(JSON.stringify(runFix(name, { ...change, policy: plain })));
        expect(held.spec).toBeUndefined();
      }
      for (const value of [undefined, false]) {
        const agents = value === undefined ? {} : { unattended_fixes: value };
        const off = runFix(name, { policy: app({ version: 1, agents }) });
        expect(off.policy?.violations).toEqual([]);
        expect(off.spec).toBeUndefined();
      }
    }
  });
});

describe("namedFixTask: one incident and one task, from the commits' trailers", () => {
  const pr = (...messages: string[]) => ({
    author: null,
    labels: [`pharn-fix-task: ft_label`, "pharn/fix-task-ft_label"],
    commits: messages.map((message) => ({ authorLogin: null, committerLogin: null, message })),
  });

  it("reads the trailer in any letter case, the same id in several commits once", () => {
    const messages = ["Fix\n\nPharn-Fix-Task: ft_1\nPharn-Incident: INC-1\n", "More\n\n  pharn-fix-task:\tft_1 \r\n"];
    expect(namedFixTask(pr(...messages), ["INC-1"])).toEqual({ taskId: "ft_1", incident: "INC-1" });
  });

  it("picks none of several, and no value outside the grammar", () => {
    const named = "Pharn-Fix-Task: ft_1";
    expect(namedFixTask(pr(named), ["INC-1", "INC-2"])).toEqual({ reason: "several-incidents" });
    expect(namedFixTask(pr(named, "Pharn-Fix-Task: FT_1"), ["INC-1"])).toEqual({ reason: "several-tasks" });
    for (const value of ["", "a/b", "../policy", "ft_1?x=1", "x".repeat(65)]) {
      expect(namedFixTask(pr(`Pharn-Fix-Task: ${value}`), ["INC-1"]), value).toEqual({ reason: "no-task-id" });
    }
  });

  it("commits that could not be read name no task", () => {
    expect(namedFixTask({ ...pr(), commits: null }, ["INC-1"])).toEqual({ reason: "commits-unreadable" });
    expect(namedFixTask(null, ["INC-1"])).toEqual({ reason: "commits-unreadable" });
    expect(namedFixTask({ ...pr("x"), commitsIncomplete: true }, ["INC-1"])).toEqual({ reason: "commits-unreadable" });
  });
});

describe("the comment", () => {
  it("names the task, the paths outside it and the hint, and no path the task allows", () => {
    const passes = renderMarkdown(runFix("passes"));
    expect(passes).toContain(`Fix task \`${TASK_ID}\` from pharn.dev: 3 allowed paths.`);
    expect(passes).toContain("✅ All 3 changed paths are inside them.");
    expect(passes).not.toContain("No task contract was read");
    const failed = renderMarkdown(runFix("outside-path"));
    expect(failed).toContain("**SC03** `config/flags.json`: not in the allowed paths");
    expect(failed).toContain("or in a fix held to its fix task.");
    expect(failed).not.toContain("src/billing/`");
    expect(failed).not.toContain(INCIDENT);
    expect(failed.match(/outside the allowed paths of the fix task/g) ?? []).toHaveLength(0);
    const none = renderMarkdown(runFix("passes", { fixTask: { state: "none", taskId: TASK_ID, reason: "no-answer" } }));
    expect(none).toContain("No fix task could be used: see P16.");
  });

  it("keeps the message when no finding fits, and survives a report it does not know", () => {
    const report = runFix("outside-path");
    expect(renderMarkdown(report, { maxRows: 0 })).toContain("outside the allowed paths of the fix task");
    for (const fixTask of [null, 1, [], {}, { inUse: true, taskId: "a b" }, { inUse: true, taskId: "a", signals: 1 }]) {
      const spec = { ...report.spec, fixTask } as unknown as NonNullable<typeof report.spec>;
      expect(() => renderMarkdown({ ...report, spec })).not.toThrow();
    }
  });
});

it("the fixtures break one rule each: every case but the caps' stays under them", () => {
  expect(unattended("too-large/files.txt").trim().split("\n").length).toBeGreaterThan(UNATTENDED_FIX_CAPS.maxFiles);
  expect(AGENT.pr?.author?.type).toBe("Bot");
});
