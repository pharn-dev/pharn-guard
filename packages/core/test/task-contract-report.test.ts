import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/render/markdown.js";
import type { Report } from "../src/report.js";
import { readDescriptionContract } from "../src/spec/block.js";
import { parseTaskContract } from "../src/spec/parse.js";
import type { TaskContract, TaskContractInput, TaskContractProblem } from "../src/spec/types.js";
import { fixture } from "./helpers.js";
import { expectValidReport, validateReport } from "./schema.js";
import { type TextCheckInput as CheckInput, check } from "./text-coverage.js";

// CORE-473 (L4.2): the report's `spec`, its one message and the Spec section. Nothing of the contract's text is in any of
// them but the task id; without a contract input the report is byte for byte the one before.

function input(taskContract?: TaskContractInput): CheckInput {
  return {
    version: "0.18.0",
    coverage: { text: "SF:src/a.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    // CORE-476: a path the contract below allows, so SC03 has no finding here (spec-sc03.test.ts has its cases).
    diff: { parsed: [{ path: "docs/a.md", oldPath: "docs/a.md", status: "modified", addedLines: [1] }] },
    threshold: null,
    repoFiles: ["AGENTS.md", "docs/a.md", "src/a.ts"],
    ...(taskContract === undefined ? {} : { taskContract }),
  };
}
function contractOf(text: string): TaskContract {
  const parsed = parseTaskContract(text);
  if (!parsed.ok || parsed.document.form !== "whole") throw new Error("not a whole contract");
  return parsed.document.contract;
}
const contract = contractOf(fixture("task-contract/valid/all-fields.json"));
const own = (report: Report) => report.messages.filter((m) => m.code.startsWith("TASK_CONTRACT_"));
function run(taskContract: TaskContractInput) {
  const report = check(input(taskContract));
  expectValidReport(report);
  const markdown = renderMarkdown(report);
  const section = /### 📋 Spec\n\n([\s\S]*?)\n\n###/.exec(markdown)?.[1];
  return { report, spec: report.spec, messages: own(report), section, markdown };
}

describe("a report without a task contract input", () => {
  it("has no spec, no message and no section", () => {
    const report = check(input());
    expect(Object.hasOwn(report, "spec")).toBe(false);
    expect(own(report)).toEqual([]);
    expect(JSON.stringify(report)).toBe(JSON.stringify(check({ ...input(), taskContract: undefined })));
    expect(renderMarkdown(report)).not.toContain("Spec");
  });
});

describe("a contract in use", () => {
  const counts = { criteria: 3, tests: 2, allowedPaths: 3, protectedPaths: 1 };
  const listed = "3 criteria, 2 tests, 3 allowed paths, 1 protected path.";
  // CORE-475: these runs have no JUnit results, so the tests of the criteria are "not checked" (spec-sc02.test.ts).
  const testResults = { checked: false, reason: "no-junit", criteriaWithoutTests: 1 };
  const scope = { checked: true, paths: 1, outside: 0, protected: 0 };
  const notChecked = [{ level: "info", code: "TASK_CONTRACT_TESTS_NOT_CHECKED" }];
  const only =
    "Tests not checked: no JUnit paths were given.\n\nHint: Point `junit-paths` (CLI: `--junit`) at the JUnit XML of the test step, and name each criterion's tests in the contract (docs/checks/spec.md).\n\n1 criterion names no test, so nothing is checked for it.\n\n✅ The changed path is inside its scope.";

  it("names pharn.dev as the source", () => {
    const { spec, messages, section } = run({ source: "app", contract, app: "found" });
    expect(spec).toEqual({ source: "app", taskId: "a-B_9", app: "found", counts, testResults, scope, signals: [] });
    expect(messages).toMatchObject(notChecked);
    expect(section).toBe(`Task contract \`a-B_9\` from pharn.dev: ${listed}\n\n${only}`);
  });

  it.each([
    ["unknown", "pharn.dev has no contract for this id in this repository."],
    ["not-asked", "pharn.dev was not asked for this id."],
    ["no-answer", "pharn.dev gave no usable answer for this id."],
  ] as const)("names the description, and why it is not the app's: %s", (app, words) => {
    const { spec, messages, section } = run({ source: "description", contract, app });
    expect(spec).toEqual({ source: "description", taskId: "a-B_9", app, counts, testResults, scope, signals: [] });
    expect(messages).toMatchObject(notChecked);
    expect(section).toBe(
      `Task contract \`a-B_9\` from the pull request description: ${listed} It is the author's own statement: ${words}\n\n${only}`,
    );
  });

  it("names the CLI's file", () => {
    const { spec, messages, section } = run({ source: "file", contract });
    expect(spec).toEqual({ source: "file", taskId: "a-B_9", counts, testResults, scope, signals: [] });
    expect(messages).toMatchObject(notChecked);
    expect(section).toContain("from the file the caller named: ");
    expect(section).toContain("It is the caller's own statement.\n");
  });

  it("does not change the verdict", () => {
    expect(run({ source: "app", contract, app: "found" }).report.verdict).toBe(check(input()).verdict);
  });
});

describe("no contract", () => {
  it.each([
    ["no-block", "_No task contract block in the pull request description._"],
    ["no-pull-request", "_Not checked: this run is not for a pull request._"],
  ] as const)("%s says so in the section only", (reason, words) => {
    const { spec, messages, section } = run({ source: "none", reason });
    expect(spec).toEqual({ source: "none", taskId: null, reason, signals: [] });
    expect(messages).toEqual([]);
    expect(section).toBe(words);
  });

  const cases: [string, TaskContractInput, string, string][] = [
    [
      "an unreadable description",
      { source: "none", reason: "description-unreadable" },
      "TASK_CONTRACT_UNAVAILABLE",
      "The pull request description could not be read through the GitHub API, so no task contract was read.",
    ],
    [
      "an id pharn.dev does not know",
      { source: "none", reason: "reference-only", taskId: "T-1", app: "unknown" },
      "TASK_CONTRACT_UNAVAILABLE",
      "The pull request description holds only the id of a task on pharn.dev (T-1), and pharn.dev has no contract for it in this repository, so no task contract was read.",
    ],
    [
      "an id nobody asked for",
      { source: "none", reason: "reference-only", taskId: "T-1", app: "not-asked" },
      "TASK_CONTRACT_UNAVAILABLE",
      "The pull request description holds only the id of a task on pharn.dev (T-1), and pharn.dev was not asked (the job has no OIDC token, or the policy input is never or file:), so no task contract was read.",
    ],
    [
      "an id with no usable answer",
      { source: "none", reason: "reference-only", taskId: "T-1", app: "no-answer" },
      "TASK_CONTRACT_UNAVAILABLE",
      "The pull request description holds only the id of a task on pharn.dev (T-1), and pharn.dev gave no usable answer, so no task contract was read.",
    ],
    [
      "a reference in the CLI's file",
      { source: "none", reason: "reference-only", taskId: "T-1" },
      "TASK_CONTRACT_UNAVAILABLE",
      "The task contract file holds only the id of a task on pharn.dev (T-1), and the CLI makes no network call, so no task contract was read.",
    ],
    [
      "a broken block",
      { source: "none", reason: "unusable", from: "description", problem: { reason: "not-json" } },
      "TASK_CONTRACT_UNUSABLE",
      "The task contract block in the pull request description cannot be used (it is not JSON), so no task contract was read.",
    ],
    [
      "a broken file",
      { source: "none", reason: "unusable", from: "file", problem: { reason: "invalid", at: "criteria[3].tests[0]" } },
      "TASK_CONTRACT_UNUSABLE",
      "The task contract file cannot be used (it breaks a rule of schema/task-contract.v1.json at criteria[3].tests[0]), so no task contract was read.",
    ],
  ];
  it.each(cases)("%s is one warning", (_name, taskContract, code, text) => {
    const { spec, report, messages, section } = run(taskContract);
    expect(messages).toMatchObject([{ level: "warn", code, text, fix: { kind: "none" } }]);
    expect(report.verdict).toBe("warn");
    expect(spec?.source).toBe("none");
    expect(spec?.taskId).toBe(text.includes("(T-1)") ? "T-1" : null);
    expect(section).toBe("_No task contract was read: see the messages below._");
  });

  it("has words for every problem", () => {
    const reasons = [
      "several-blocks",
      "not-visible",
      "nested",
      "not-closed",
      "hidden-text",
      "too-large",
      "not-json",
      "duplicate-key",
      "not-found",
      "not-a-file",
      "unreadable",
    ] as const;
    const problems: TaskContractProblem[] = [...reasons.map((reason) => ({ reason })), { reason: "invalid", at: "" }];
    const texts = problems.map(
      (problem) => run({ source: "none", reason: "unusable", from: "description", problem }).messages[0]?.text,
    );
    expect(new Set(texts).size).toBe(problems.length);
    expect(texts.join()).not.toContain("undefined");
  });
});

describe("what never leaves the reader", () => {
  const MARK = "SEEDEDSECRETWORD";
  const base = JSON.parse(fixture("task-contract/valid/whole.json"));
  const block = (value: unknown) => `\`\`\`pharn-task-contract\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;
  const seeded = {
    ...base,
    criteria: [{ id: MARK, text: `${MARK} text`, tests: [`${MARK}::test`] }],
    unassigned_tests: [`${MARK} other`],
    allowed_paths: [`${MARK}/**`],
    protected_paths: [`${MARK}.ts`],
  };

  it("keeps the text of a contract in use out of the report and the comment", () => {
    const { report, markdown } = run({ source: "file", contract: contractOf(JSON.stringify(seeded)) });
    expect(JSON.stringify(report)).not.toContain(MARK);
    expect(markdown).not.toContain(MARK);
  });

  it.each([
    ["an unknown key", { ...seeded, [MARK]: MARK }],
    ["an unknown key of a criterion", { ...seeded, criteria: [{ ...seeded.criteria[0], [MARK]: 1 }] }],
    ["a bad id", { ...seeded, task: { id: `${MARK} x` } }],
    ["a bad glob", { ...seeded, allowed_paths: [`[${MARK}]`] }],
    ["another schema", { ...seeded, schema: MARK }],
    ["a bad declared_by", { ...seeded, tests_declared_by: MARK }],
  ])("keeps the text of a refused block out: %s", (_name, value) => {
    const read = readDescriptionContract(block(value));
    if (read.kind !== "unusable") throw new Error(read.kind);
    const { report, markdown, messages } = run({
      source: "none",
      reason: "unusable",
      from: "description",
      problem: read.problem,
    });
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain(MARK);
    expect(markdown).not.toContain(MARK);
  });
});

describe("a report another build or a hand wrote", () => {
  const rendered = (spec: unknown) => renderMarkdown({ ...check(input()), spec } as Report);

  it("gets no section for a spec this code does not know, and never its text", () => {
    for (const spec of [null, "x", { source: "git" }, { source: "app", taskId: "<img src=x>" }, { source: "app" }]) {
      expect(rendered(spec)).not.toContain("📋");
    }
    expect(rendered({ source: "app", taskId: "T", counts: { criteria: "<b>" }, signals: [] })).toContain("0 criteria");
  });

  it("is refused by the schema with text of a contract in it", () => {
    const report = check(input({ source: "file", contract }));
    for (const extra of [{ criteria: [] }, { signals: [{ id: "SC02" }] }, { taskId: "a b" }]) {
      expect(validateReport({ ...report, spec: { ...report.spec, ...extra } })).toBe(false);
    }
  });
});
