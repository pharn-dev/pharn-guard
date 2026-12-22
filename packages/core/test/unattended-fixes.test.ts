import { describe, expect, it } from "vitest";
import type { AgentPrFacts } from "../src/agents.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { incidentIdsOf, namedFixTask } from "../src/fixes.js";
import { asksForFixTask, UNATTENDED_FIX_CAPS } from "../src/policy/unattended.js";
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
  TRUNCATED,
  task,
  textOf,
  type UnattendedRun,
  unattended,
  unread,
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
    ["removes-guard", "P15", "POLICY_P15", []],
    ["comment-only-test", "P15", "POLICY_P15", []],
    ["deletes-source", "P15", "POLICY_P15", []],
    ["go-comment-only", "P15", "POLICY_P15", []],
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
      `This pull request names an incident it fixes and adds no line of code to any test file. ${HELD}`,
    );
    const [finding] = runFix("outside-path").spec?.fixTask?.signals ?? [];
    expect(finding).toMatchObject({ id: "SC03", severity: "block", rule: "outside-allowed" });
    expect(finding?.fix).toMatchObject({ kind: "split-pr", target: "config/flags.json" });
  });
});

/** A diff that adds `lines` lines to each new file, beside one comment line in the allowed test file. */
const adding = (lines: number, ...paths: string[]) => {
  const added = paths.map(
    (path) =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n${"+export const x = 1;\n".repeat(lines)}`,
  );
  const test = "test/billing/invoice.test.ts";
  added.push(`diff --git a/${test} b/${test}\n--- a/${test}\n+++ b/${test}\n@@ -1,0 +2 @@\n+// x\n`);
  return { diff: { parsed: parseUnifiedDiff(added.join(""), { keepText: () => true }) } };
};

describe("no file name takes a file out of the test P15 asks for", { timeout: 60_000 }, () => {
  const paths = (report: ReturnType<typeof runFix>) =>
    (report.policy?.violations ?? []).filter((v) => v.id === "P15").map((v) => v.path);

  it("a change that only removes lines is asked for a test, and passes with one", () => {
    const report = runFix("removes-guard");
    expect(paths(report)).toEqual(["src/billing/refund.ts"]);
    expect(textOf(report, "POLICY_P15")).toContain(
      "keeps or raises its assertion count, and an edited one gains a line that is not blank or a comment.",
    );
    expect(broken(runFix("removes-guard-tested"))).toEqual([]);
    expect(broken(runFix("go-tested"))).toEqual([]);
  });

  it.each([
    "src/billing/evil.generated.ts",
    "src/billing/__snapshots__/evil.ts",
    "src/billing/dist/evil.js",
    "src/billing/vendor/evil.py",
    "src/billing/evil.min.js",
    "src/billing/evil.config.ts",
  ])("%s", (path) => {
    expect(paths(runFix("passes", { extra: adding(1, path) }))).toEqual([path]);
    // Elsewhere the rule asks about none of them.
    const p15 = app({ version: 1, policy: { rules: { P15: "warn" } } } as ReturnType<typeof document>);
    expect(paths(runFix("passes", { policy: p15, extra: adding(1, path) }))).toEqual([]);
  });

  it("a file renamed into a test name counts as a test only with a line of code added", () => {
    const invoice = unattended("no-test/change.diff");
    const from = "src/billing/check.ts";
    const to = "test/billing/check.test.ts";
    const text =
      'import { expect, it } from "vitest";\nimport { applyDiscount } from "../../src/billing/invoice.js";\nit("x", () => {\n  expect(applyDiscount({ total: 1 })).toBe(1);\n});\n';
    const renamed = (hunk: string, index: number) =>
      `${invoice}diff --git a/${from} b/${to}\nsimilarity index ${index}%\nrename from ${from}\nrename to ${to}\n${hunk}`;
    const run = (diff: string) =>
      runFix("no-test", {
        fixTask: inUse({ ...task(), allowedPaths: ["src/", "test/"] }),
        extra: {
          diff: { parsed: parseUnifiedDiff(diff, { keepText: () => true }) },
          testSources: { base: { files: [], dropped: [] }, head: { files: [{ path: to, text }], dropped: [] } },
        },
      });
    expect(paths(run(renamed("", 100)))).toEqual(["src/billing/invoice.ts"]);
    const edited = `--- a/${from}\n+++ b/${to}\n@@ -3,0 +4 @@\n+  expect(applyDiscount({ total: 1 })).toBe(1);\n`;
    expect(paths(run(renamed(edited, 90)))).toEqual([]);
  });

  it("an excluded path is asked about too, and a declaration file, a dotfile and a test config are not", () => {
    expect(broken(runFix("no-test", { extra: { exclude: ["src/**"] } }))).toEqual(["P15"]);
    const quiet = ["src/billing/x.d.ts", "src/billing/.x.js", "src/billing/vitest.config.ts"];
    const [violation] = runFix("passes", { extra: adding(1, ...quiet) }).policy?.violations ?? [];
    expect(violation).toMatchObject({ id: "P15", path: null, detail: "fix PR adds no line of code to a test file" });
  });
});

describe("the size caps", () => {
  const caps = (agents: Record<string, number>) =>
    app({ version: 1, agents: { ...document().agents, ...agents } } as ReturnType<typeof document>);

  it("count every file whatever its name, but a lockfile the task lists by its own path", () => {
    const text = textOf(runFix("generated-names", { policy: caps({ max_files: 4 }) }), "POLICY_P14");
    expect(text).toContain("changes 5 files (cap 4)");
    expect(text).toContain("Every changed file counts, whatever its name, except a lockfile the fix task lists");
    expect(text).not.toContain("are not counted");
    expect(broken(runFix("generated-names"))).toEqual([]);
    expect(broken(runFix("generated-names", { policy: caps({ max_files: 4 }), fixes: [] }))).toEqual([]);
    const many = Array.from({ length: 60 }, (_, i) => `src/billing/f${i}.generated.ts`);
    for (const extra of [
      adding(5000, "src/billing/evil.generated.ts"),
      adding(5000, "src/billing/__snapshots__/evil.ts"),
      adding(5000, "src/billing/sub/yarn.lock"),
      adding(1, ...many),
    ]) {
      expect(errors(runFix("passes", { extra }))).toContain("POLICY_P14");
    }
    expect(broken(runFix("too-large", { extra: { exclude: ["src/billing/rates/**"] } }))).toEqual(["P14"]);
    const listed = inUse({ ...task(), allowedPaths: [...(task().allowedPaths ?? []), "pnpm-lock.yaml"] });
    expect(broken(runFix("lockfile", { policy: caps({ max_files: 2 }), fixTask: listed }))).toEqual([]);
    expect(broken(runFix("lockfile", { policy: caps({ max_files: 2 }) }))).toEqual(["P14", "SC03"]);
  });

  it("a .gitattributes edit that may hide the lines of a file fails, and either alone does not", () => {
    const attributes = "src/billing/.gitattributes";
    const binary = (path: string) =>
      `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\nBinary files a/${path} and b/${path} differ\n`;
    const edited = `diff --git a/${attributes} b/${attributes}\nnew file mode 100644\n--- /dev/null\n+++ b/${attributes}\n@@ -0,0 +1 @@\n+*.ts -diff\n`;
    const p14 = (text: string, fixes = [INCIDENT]) =>
      textOf(runFix("passes", { fixes, extra: { diff: { parsed: parseUnifiedDiff(text) } } }), "POLICY_P14");
    expect(p14(edited + binary("src/billing/evil.ts"))).toContain(
      "The size of this pull request cannot be told: it edits a .gitattributes file, which can hide the lines of a file, and git shows 1 changed file as binary.",
    );
    expect(p14(edited)).toBe("");
    expect(p14(binary("src/billing/logo.png"))).toBe("");
    expect(p14(edited + binary("src/billing/evil.ts"), [])).toBe("");
  });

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

  // CORE-480: an agent that is on no list declares itself with a commit trailer or the label `agent`.
  it("a pull request from a person's account that declares an agent is held like a known agent's", () => {
    const author = { login: "octocat", type: "User" } as const;
    const by = (message: string, labels: string[] = []): AgentPrFacts => ({
      pr: { author, labels, commits: [{ authorLogin: "octocat", committerLogin: "octocat", message }] },
    });
    for (const facts of [by("Fix\n\nPharn-Agent: our-fixer\n"), by("Fix\n\npharn-agent:\n"), by("Fix\n", ["agent"])]) {
      expect(asksForFixTask(app(document()), facts, [INCIDENT])).toBe(true);
      expect(broken(runFix("outside-path", { facts }))).toEqual(["SC03"]);
      expect(errors(runFix("passes", { facts, fixTask: null }))).toEqual(["POLICY_P16"]);
    }
    expect(asksForFixTask(app(document()), by("Fix\n\nPharn-Agents: our-fixer\n"), [INCIDENT])).toBe(false);
  });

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

describe("when the commits could not be read and no label names an incident", { timeout: 60_000 }, () => {
  const DETAIL = "agent PR's commits could not be read; whether it names an incident is unknown";
  const BOT = unread("pharn-loop[bot]", "Bot");
  const plain = app({ version: 1, agents: {} });
  const withAgents = (agents: object) =>
    app({ version: 1, agents: { unattended_fixes: true, ...agents } } as ReturnType<typeof document>);
  const run = (name: string, options: UnattendedRun = {}) =>
    runFix(name, {
      facts: BOT,
      fixes: [],
      fixTask: null,
      ...options,
      extra: { incidentsUnread: true, ...options.extra },
    });
  const details = (report: ReturnType<typeof runFix>) => (report.policy?.violations ?? []).map((v) => v.detail);

  it.each(["passes", "too-large", "no-test", "go-no-test", "outside-path"])(
    "%s by a bot fails on P16 alone",
    (name) => {
      for (const policy of [app(document()), LOWERED]) {
        const report = run(name, { policy });
        expect(errors(report)).toEqual(["POLICY_P16"]);
        expect(report.policy?.violations).toMatchObject([
          { id: "P16", severity: "block", path: null, line: null, detail: DETAIL },
        ]);
        expect(textOf(report, "POLICY_P16")).toBe(
          "The org policy holds an agent pull request that names an incident to the fix task pharn.dev wrote for it (`agents.unattended_fixes`). Whether this one names an incident is unknown, because its commits could not be read through the GitHub API, so this fails the check. Give the job `pull-requests: read` if it lacks it, and run the check again. It counts as an agent PR by: a bot author; evidence it could not read (`commits-unreadable`).",
        );
        expect(report.verdict).toBe("fail");
        expect(report.spec).toBeUndefined();
        expect(asksForFixTask(policy, BOT, [])).toBe(false);
      }
    },
  );

  it("a label, or a login or label the policy lists, is evidence of an agent too", () => {
    const person = unread("octocat", "User");
    for (const [facts, agents] of [
      [unread("octocat", "User", ["ai-generated"]), {}],
      [person, { extra_logins: ["octocat"] }],
      [unread("octocat", "User", ["robot"]), { labels: ["robot"] }],
    ] as const) {
      expect(details(run("passes", { facts, policy: withAgents(agents) }))).toEqual([DETAIL]);
    }
  });

  it("holds no person's pull request, no event that reads no incident and no list cut short", () => {
    const unknownAuthor = { pr: { author: null, labels: [], commits: null } };
    for (const [facts, incidentsUnread] of [
      [unread("octocat", "User"), true],
      [unknownAuthor, true],
      [BOT, false],
      [TRUNCATED, false],
    ] as const) {
      const options = { facts, extra: { incidentsUnread } };
      const report = run("too-large", options);
      expect(JSON.stringify(report)).toBe(JSON.stringify(run("too-large", { ...options, policy: plain })));
      expect(details(report)).toEqual([]);
    }
  });

  it("nothing changes without the key, or with it in a file: policy", () => {
    const file = { source: "file", version: null, path: ".pharn/policy.json", document: document() } as const;
    for (const policy of [plain, withAgents({ unattended_fixes: false }), file]) {
      expect(details(run("passes", { policy })).filter((detail) => detail === DETAIL)).toEqual([]);
    }
  });

  it("the other rules keep the level and the caps the policy sets", () => {
    expect(errors(run("widens-settings"))).toEqual(["POLICY_P13", "POLICY_P16"]);
    expect(errors(run("widens-settings", { policy: LOWERED }))).toEqual(["POLICY_P16"]);
    const capped = run("passes", { policy: withAgents({ max_files: 2 }) });
    expect(errors(capped)).toEqual(["POLICY_P14", "POLICY_P16"]);
    expect(textOf(capped, "POLICY_P14")).not.toContain(HELD);
  });

  it("asks for no task contract, whatever the pull request carries", () => {
    const policy = withAgents({ task_contract: "block" });
    for (const taskContract of [NO_BLOCK, UNUSABLE, contractInput(contractOf({ AC1: [] }), "app")]) {
      const report = run("passes", { policy, extra: { taskContract } });
      expect(details(report)).toEqual([DETAIL]);
      expect(report.spec?.fixTask).toBeUndefined();
    }
    const unusable = run("passes", { policy, extra: { taskContract: UNUSABLE } });
    expect(unusable.messages.find((m) => m.code === "TASK_CONTRACT_UNUSABLE")?.level).toBe("warn");
  });

  it("a label that names the incident holds it as before", () => {
    for (const facts of [
      unread("pharn-loop[bot]", "Bot", ["pharn/incident-INC-1"]),
      unread("octocat", "User", ["pharn/incident-INC-1"]),
    ]) {
      const fixTask = { state: "none", taskId: null, reason: "commits-unreadable" } as const;
      const report = run("passes", { facts, fixes: incidentIdsOf(facts.pr), fixTask });
      expect(textOf(report, "POLICY_P16")).toContain("its commits could not all be read, so the task they name");
      expect(report.spec?.fixTask).toEqual({ taskId: null, inUse: false, signals: [] });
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
