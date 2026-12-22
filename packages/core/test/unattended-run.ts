import type { AgentPrFacts } from "../src/agents.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { InputErrorText, RawInputs } from "../src/inputs.js";
import { resolveInputs } from "../src/inputs.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { selectSelfModificationPaths } from "../src/policy/selfmod/paths.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { type FixTask, type FixTaskInput, parseFixTask } from "../src/spec/fixTask.js";
import { isTestFile } from "../src/testFiles.js";
import { FIXTURES, fixture } from "./helpers.js";
import { sideFiles } from "./p15-run.js";
import { expectValidReport } from "./schema.js";
import { check, type TextCheckInput } from "./text-coverage.js";

// An unattended fix (`agents.unattended_fixes`, CORE-481): one check() run of a case under fixtures/unattended-fixes/ as
// the Action would make it, its report validated against schema/report.v2.json. Each case holds its diff, the tracked
// files, and the text of every changed file at the merge base and at HEAD (stored as <path>.txt).

export const INCIDENT = "inc_01JFQ8YX4D2K7M3N9P5R1T6V8W";
export const TASK_ID = "ft_01JFQ8Z6R4X2M9K3T7B5N1C0DA";

export const unattended = (name: string): string => fixture(`unattended-fixes/${name}`);
export const document = (name = "policy"): PolicyDocument => JSON.parse(unattended(`${name}.json`)) as PolicyDocument;
export const app = (policy: PolicyDocument): ResolvedPolicy => ({
  source: "app",
  version: 3,
  fetchedAt: "2026-12-22T12:00:00.000Z",
  document: policy,
});

export function task(name = "task"): FixTask {
  const parsed = parseFixTask(unattended(`${name}.json`));
  if (parsed === undefined) throw new Error(`${name}.json is no valid incident task`);
  return parsed;
}
export const inUse = (fixTask: FixTask = task()): FixTaskInput => ({ state: "in-use", task: fixTask });

const commits = [{ authorLogin: "octocat", committerLogin: "octocat", message: "Fix the discount\n" }];
export const AGENT: AgentPrFacts = {
  pr: { author: { login: "claude[bot]", type: "Bot" }, labels: [], commits },
};
export const PERSON: AgentPrFacts = { pr: { author: { login: "octocat", type: "User" }, labels: [], commits } };

/** A pull request whose commits could not be read: only its author and labels are known. */
export const unread = (login: string, type: "User" | "Bot", labels: string[] = []): AgentPrFacts => ({
  pr: { author: { login, type }, labels, commits: null },
});
/** An agent's pull request of which GitHub listed only a part of the commits. */
export const TRUNCATED: AgentPrFacts = {
  pr: { author: { login: "claude[bot]", type: "Bot" }, labels: [], commits, commitsIncomplete: true },
};

const TEXT: InputErrorText = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

export interface UnattendedRun {
  policy?: ResolvedPolicy;
  /** `null`: the caller gave none. */
  fixTask?: FixTaskInput | null;
  facts?: AgentPrFacts;
  fixes?: string[];
  extra?: Partial<TextCheckInput>;
}

export function runFix(name: string, options: UnattendedRun = {}): Report {
  const diff = parseUnifiedDiff(unattended(`${name}/change.diff`), { keepText: () => true });
  const side = (which: "base" | "head", keep: (path: string) => boolean) => ({
    files: sideFiles(`${FIXTURES}unattended-fixes/${name}/${which}`).filter(({ path }) => keep(path)),
    dropped: [],
  });
  const governed = new Set(selectSelfModificationPaths(diff).base.concat(selectSelfModificationPaths(diff).head));
  const raw: RawInputs = { coverageFile: "coverage/lcov.info" };
  const resolved = resolveInputs({}, raw, TEXT);
  if (!resolved.ok) throw new Error("resolveInputs failed");
  const policy = options.policy ?? app(document());
  const application = applyPolicy({ config: {}, raw, resolved: resolved.inputs }, policy);
  const { fixTask = inUse() } = options;
  const report = check({
    version: "0.18.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: { parsed: diff },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: null,
    repoFiles: unattended(`${name}/files.txt`).trim().split("\n"),
    testSources: { base: side("base", isTestFile), head: side("head", isTestFile) },
    selfModificationSources: {
      base: side("base", (path) => governed.has(path)),
      head: side("head", (path) => governed.has(path)),
    },
    policy: application.policy ?? policy,
    policyIgnored: application.ignored,
    agentPrFacts: options.facts ?? AGENT,
    fixes: options.fixes ?? [INCIDENT],
    ...(fixTask === null ? {} : { fixTask }),
    ...options.extra,
  });
  expectValidReport(report);
  return report;
}

/** The codes of the report's errors, in order. */
export const errors = (report: Report): string[] =>
  report.messages.filter((m) => m.level === "error").map((m) => m.code);
export const textOf = (report: Report, code: string): string =>
  report.messages.find((m) => m.code === code)?.text ?? "";
/** `path` of each finding against the fix task. */
export const outside = (report: Report): string[] => (report.spec?.fixTask?.signals ?? []).map((s) => s.path);
