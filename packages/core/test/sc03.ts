import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicySeverity, SpecSignalId } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import type { ContractApproval, TaskContract } from "../src/spec/types.js";
import { fixture } from "./helpers.js";
import { contractInput, contractOf, input, policyOf, type Source } from "./sc02.js";
import { expectValidReport } from "./schema.js";
import { type TextCheckInput as CheckInput, check } from "./text-coverage.js";

// Shared by the SC03 tests (CORE-476): a contract with path lists, and a run of check() with a diff.

export const LISTS = { allowedPaths: ["src/auth/**", "test/auth/**"], protectedPaths: ["src/auth/keys.ts"] };

/** A contract with these lists and no criteria; a missing key is a list the contract does not have. */
export function scoped(lists: Pick<TaskContract, "allowedPaths" | "protectedPaths">): TaskContract {
  const { allowedPaths: _allowed, ...rest } = contractOf({});
  return { ...rest, ...lists };
}

export const diffOf = (name: string) => parseUnifiedDiff(fixture(`task-contract/scope/${name}.diff`));
export const edits = (...paths: string[]) =>
  paths.map((path) => ({ path, oldPath: path, status: "modified" as const, addedLines: [1] }));

export function specPolicy(
  signals: Partial<Record<SpecSignalId, PolicySeverity>>,
  source: "app" | "file" = "app",
): ResolvedPolicy {
  return policyOf(undefined, source, { spec: { signals } });
}

/** check() with a contract and a diff (a fixture's name, or the files); the report is validated against the schema. */
export function sc03(
  diff: string | ReturnType<typeof edits> | null,
  options: {
    lists?: Pick<TaskContract, "allowedPaths" | "protectedPaths">;
    contract?: TaskContract;
    source?: Source;
    approval?: ContractApproval;
    policy?: ResolvedPolicy;
    extra?: Partial<CheckInput>;
  } = {},
): Report {
  const contract = options.contract ?? scoped(options.lists ?? LISTS);
  const report = check(
    input({
      diff: diff === null ? { unavailable: "no base" } : { parsed: typeof diff === "string" ? diffOf(diff) : diff },
      taskContract: {
        ...contractInput(contract, options.source ?? "description"),
        ...(options.approval === undefined ? {} : { approval: options.approval }),
      },
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...options.extra,
    }),
  );
  expectValidReport(report);
  return report;
}

/** The report's messages of the given codes' suffixes, as level and code. */
export const codesOf = (report: Report, pattern = /^TASK_CONTRACT_(SC03|SCOPE|APPROVAL)/) =>
  report.messages.filter((m) => pattern.test(m.code)).map((m) => [m.level, m.code]);
export const textOf = (report: Report, code: string) => report.messages.find((m) => m.code === code)?.text ?? "";
export const outside = (report: Report) =>
  (report.spec?.signals ?? []).flatMap((s) => (s.id === "SC03" ? [`${s.path} ${s.rule}`] : []));
