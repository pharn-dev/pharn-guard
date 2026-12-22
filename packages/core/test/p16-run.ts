import type { AgentPrFacts } from "../src/agents.js";
import type { InputErrorText, RawInputs } from "../src/inputs.js";
import { resolveInputs } from "../src/inputs.js";
import type { PolicyFileBase } from "../src/policy/agents.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Message, Report, ReportPolicyViolation } from "../src/report.js";
import type { TaskContractInput } from "../src/spec/types.js";
import { fixture } from "./helpers.js";
import { contractInput, contractOf } from "./sc02.js";
import { expectValidReport } from "./schema.js";
import { check, type TextCheckInput } from "./text-coverage.js";

// Policy rule P16 (an agent pull request must carry a task contract, CORE-477): one check() run with a policy from
// fixtures/policy-rules/p16/, applied and united with its merge-base copy as the CLI and the Action do, the facts of a
// pull request and what the run read of a task contract. Its report is validated against schema/report.v2.json. Shared
// by policy-p16*.test.ts.

export const POLICY_PATH = ".pharn/policy.json";

/** A login the texts must never name. */
export const LOGIN = "marked-agent[bot]";
const commits = [{ authorLogin: "octocat", committerLogin: "octocat", message: "Reject an expired token\n" }];
export const AGENT: AgentPrFacts = { pr: { author: { login: LOGIN, type: "Bot" }, labels: [], commits } };
export const PERSON: AgentPrFacts = { pr: { author: { login: "octocat", type: "User" }, labels: [], commits } };
/** What the CLI's `--agent-pr` gives. */
export const DECLARED: AgentPrFacts = {
  declaredByCaller: true,
  pr: { author: null, labels: [], commits: [] },
};

export const p16Policy = (name: string): PolicyDocument =>
  JSON.parse(fixture(`policy-rules/p16/policy-${name}.json`)) as PolicyDocument;
export const appPolicy = (document: PolicyDocument): ResolvedPolicy => ({
  source: "app",
  version: 3,
  fetchedAt: "2026-12-22T12:00:00.000Z",
  document,
});
export const filePolicy = (document: PolicyDocument): ResolvedPolicy => ({
  source: "file",
  version: null,
  path: POLICY_PATH,
  document,
});
export const baseCopy = (document: PolicyDocument): PolicyFileBase => ({ kind: "document", document });

export const NO_BLOCK: TaskContractInput = { source: "none", reason: "no-block" };
export const UNUSABLE: TaskContractInput = {
  source: "none",
  reason: "unusable",
  from: "description",
  problem: { reason: "not-json" },
};
/** A contract in use with no criterion's test: P16 asks no more of it. */
export const contractFrom = (source: "app" | "description" | "file"): TaskContractInput =>
  contractInput(contractOf({ AC1: [] }), source);

export interface P16Run {
  policy: ResolvedPolicy;
  base?: PolicyFileBase;
  /** A diff under fixtures/policy-rules/p16/; default `code`. */
  diff?: string | TextCheckInput["diff"];
  facts?: AgentPrFacts;
  /** `null`: nobody asked for one. Default: a description without a block. */
  contract?: TaskContractInput | null;
}

const TEXT: InputErrorText = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

export function runP16(options: P16Run): Report {
  const raw: RawInputs = { coverageFile: "coverage/lcov.info" };
  const resolved = resolveInputs({}, raw, TEXT);
  if (!resolved.ok) throw new Error("resolveInputs failed");
  const application = applyPolicy({ config: {}, raw, resolved: resolved.inputs }, options.policy, options.base);
  const { diff = "code", contract = NO_BLOCK } = options;
  const report = check({
    version: "0.18.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: typeof diff === "string" ? { text: fixture(`policy-rules/p16/${diff}.diff`) } : diff,
    repoRoot: "/home/runner/work/demo/demo",
    threshold: null,
    repoFiles: ["AGENTS.md", POLICY_PATH, "src/a.ts"],
    policy: application.policy ?? options.policy,
    policyIgnored: application.ignored,
    ...(options.base === undefined ? {} : { policyFileBase: options.base }),
    agentPrFacts: options.facts ?? AGENT,
    ...(contract === null ? {} : { taskContract: contract }),
  });
  expectValidReport(report);
  return report;
}

/** The P16 violations of a report, without their fix hints. */
export const p16 = (report: Report): Array<Omit<ReportPolicyViolation, "fix">> =>
  (report.policy?.violations ?? []).filter((v) => v.id === "P16").map(({ fix: _fix, ...violation }) => violation);
/** The one P16 violation as `[severity, what follows the fixed start of its detail]`; undefined when there is none. */
export function p16Finding(report: Report): [string, string] | undefined {
  const [violation, ...more] = p16(report);
  if (more.length > 0) throw new Error("more than one P16 violation");
  if (violation === undefined) return undefined;
  const start = "agent PR has no usable task contract: ";
  if (!violation.detail.startsWith(start)) throw new Error(violation.detail);
  return [violation.severity, violation.detail.slice(start.length)];
}
export const messagesOf = (report: Report, code: string): Message[] => report.messages.filter((m) => m.code === code);
/** The settings POLICY_OVERRIDE_IGNORED names as looser that belong to P16. */
export const looserOf = (report: Report): string[] => {
  const named = messagesOf(report, "POLICY_OVERRIDE_IGNORED").flatMap((m) => m.text.match(/[\w.]+\w/g) ?? []);
  return ["agents.task_contract", "agents.task_contract_exempt", "policy.rules.P16"].filter((s) => named.includes(s));
};
