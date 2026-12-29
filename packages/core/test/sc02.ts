import { type JunitSources, parseJunitSources } from "../src/junit/results.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicySeverity } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { parseTaskContract } from "../src/spec/parse.js";
import type { TaskContract, TaskContractInput } from "../src/spec/types.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { type TextCheckInput as CheckInput, check } from "./text-coverage.js";

// Shared by the SC02 tests (CORE-475): a contract written from criteria, and a run of check() with JUnit results. The
// contract allows the path the run changes, so SC03 (CORE-476) has nothing to say in these tests.

/** A contract that passed the reader, from criterion ids and their test ids. */
export function contractOf(criteria: Record<string, readonly string[]>): TaskContract {
  const parsed = parseTaskContract(
    JSON.stringify({
      schema: "task-contract.v1",
      task: { id: "T-1" },
      criteria: Object.entries(criteria).map(([id, tests]) => ({ id, text: `Criterion ${id}.`, tests })),
      tests_declared_by: "agent",
      allowed_paths: ["src/**"],
    }),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problem));
  if (parsed.document.form !== "whole") throw new Error("not a whole contract");
  return parsed.document.contract;
}

export const junitFile = (name: string) => ({ path: `${name}.xml`, text: fixture(`task-contract/junit/${name}.xml`) });
export const junitText = (text: string, path = "junit.xml") => ({ path, text });

/** Where the contract comes from; `approved` is the description's with a reviewer's approval, the only one a block binds. */
export type Source = "approved" | "description" | "file";

export function contractInput(contract: TaskContract, source: Source): TaskContractInput {
  if (source === "file") return { source, contract };
  const own = { source: "description", contract, app: "not-asked" } as const;
  return source === "approved" ? { ...own, approval: { state: "stands", by: "Reviewer-1" } } : own;
}

export function policyOf(
  severity: PolicySeverity | undefined,
  extra: Partial<NonNullable<ResolvedPolicy["document"]>> = {},
): ResolvedPolicy {
  return {
    source: "file",
    path: "policy.json",
    document: { version: 1, ...(severity === undefined ? {} : { spec: { signals: { SC02: severity } } }), ...extra },
  };
}

export function input(extra: Partial<CheckInput> = {}): CheckInput {
  return {
    version: "0.18.0",
    coverage: { text: "SF:src/a.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { parsed: [{ path: "src/a.ts", oldPath: "src/a.ts", status: "modified", addedLines: [1] }] },
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    ...extra,
  };
}

/** check() with a contract of `criteria`, and the JUnit files when given; the report is validated against the schema. */
export function sc02(
  criteria: Record<string, readonly string[]>,
  files?: JunitSources["files"],
  options: { source?: Source; extra?: Partial<CheckInput> } = {},
): Report {
  const report = check(
    input({
      taskContract: contractInput(contractOf(criteria), options.source ?? "description"),
      ...(files === undefined ? {} : { junit: parseJunitSources({ files }) }),
      ...options.extra,
    }),
  );
  expectValidReport(report);
  return report;
}

/** The report's task contract messages, as level and code. */
export const specCodes = (report: Report) =>
  report.messages.filter((m) => m.code.startsWith("TASK_CONTRACT_")).map((m) => [m.level, m.code]);
export const specText = (report: Report) =>
  report.messages.find((m) => m.code.startsWith("TASK_CONTRACT_"))?.text ?? "";
/** The findings without severity and fix. */
export const found = (report: Report) =>
  (report.spec?.signals ?? []).map((s) => (s.id === "SC02" ? `${s.criterion} ${s.test} ${s.result}` : s.id));
