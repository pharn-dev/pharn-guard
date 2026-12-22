import { levelOf } from "../policy/rules/severity.js";
import type { SpecSignalId } from "../policy/types.js";
import type { Message, ReportSpec, ReportSpecScope, ReportSpecSignal, ReportSpecTestResults } from "../report.js";
import type { SpecSettings } from "./policy.js";
import type { ContractScope } from "./scope.js";
import type { ContractTestResult, ContractTests } from "./tests.js";
import {
  CONTRACT_APPROVAL_LABEL,
  type ContractApproval,
  type TaskContract,
  type TaskContractAppAnswer,
  type TaskContractInput,
  type TaskContractProblem,
} from "./types.js";

const PROBLEM_WORDS: Readonly<Record<Exclude<TaskContractProblem["reason"], "invalid">, string>> = {
  "several-blocks": "there is more than one, or another fence that looks like it, so none is used",
  "not-visible": "the text above it may hide it from a reviewer",
  nested: "it stands in a list or a quote",
  "not-closed": "its code fence is never closed",
  "hidden-text": "it holds an escaped or invisible character, a blank line or a long gap",
  "too-large": "it is larger than 32 KiB",
  "not-json": "it is not JSON",
  "duplicate-key": "it holds a key twice",
  "not-found": "it does not exist",
  "not-a-file": "it is not a regular file",
  unreadable: "it could not be read",
};

const NOT_CHECKED_WORDS = {
  "no-tests": "no criterion of the task contract names a test",
  "no-junit": "no JUnit paths were given (`junit-paths`, or `--junit` in the CLI)",
  "no-results": "no JUnit XML file could be used",
} as const;

/** The order a message counts the results in. */
const RESULTS: readonly ContractTestResult[] = ["missing", "failed", "skipped", "quarantined"];

const SCOPE_NOT_CHECKED_WORDS = {
  "no-scope": "it names no allowed and no protected paths",
  "no-diff": "the diff is unavailable",
} as const;

const SOURCE_WORDS = {
  app: "from pharn.dev",
  description: "from the pull request description",
  file: "from the file the caller named",
} as const;

const UNUSABLE_APPROVAL_WORDS: Readonly<Record<Extract<ContractApproval, { state: "unusable" }>["reason"], string>> = {
  changed: `A reviewer approved a task contract with \`${CONTRACT_APPROVAL_LABEL}\`, and the pull request description no longer holds that contract, so the approval does not count.`,
  "no-contract": `A reviewer applied \`${CONTRACT_APPROVAL_LABEL}\` when the pull request description held no usable task contract, so the approval does not count.`,
  unreadable: `Whether a reviewer approved the task contract with \`${CONTRACT_APPROVAL_LABEL}\` could not be told from the GitHub API, so no approval counts.`,
};

const failsClosed = (ids: readonly SpecSignalId[]) =>
  ` The org policy sets ${ids.join(" and ")} to block, so this fails the check.`;
const limitedTo = (id: SpecSignalId) =>
  ` The org policy sets ${id} to block, which applies only to a contract from pharn.dev or one a reviewer approved, so this is a warning.`;

const REQUIRED_WORDS = " The org policy requires a task contract (P16), so this fails the check.";

/** The most findings `spec.signals` holds, and the part of it that is kept for SC03 when both have many. */
const SPEC_SIGNALS_CAP = 200;
const SCOPE_SIGNALS_SHARE = 100;

const ANSWER_WORDS: Readonly<Record<Exclude<TaskContractAppAnswer, "found">, string>> = {
  unknown: "pharn.dev has no contract for it in this repository",
  "not-asked": "pharn.dev was not asked (the job has no OIDC token, or the policy input is never or file:)",
  "no-answer": "pharn.dev gave no usable answer",
};

/** The words for a problem: fixed, but for the position of a broken field, which is made of the schema's own names. */
function problemWords(problem: TaskContractProblem): string {
  if (problem.reason !== "invalid") return PROBLEM_WORDS[problem.reason];
  return `it breaks a rule of schema/task-contract.v1.json at ${problem.at === "" ? "its top level" : problem.at}`;
}

function countsOf(contract: TaskContract): NonNullable<ReportSpec["counts"]> {
  return {
    criteria: contract.criteria.length,
    tests: new Set(contract.criteria.flatMap((criterion) => criterion.tests)).size,
    allowedPaths: contract.allowedPaths?.length ?? 0,
    protectedPaths: contract.protectedPaths?.length ?? 0,
  };
}

/** The report's `spec` before any check: the source, the task id and counts, never a path or text of the contract. */
function baseSpec(input: TaskContractInput): ReportSpec {
  if (input.source !== "none") {
    return {
      source: input.source,
      taskId: input.contract.taskId,
      ...("app" in input ? { app: input.app } : {}),
      counts: countsOf(input.contract),
      signals: [],
    };
  }
  const reference = input.reason === "reference-only" ? input : undefined;
  return {
    source: "none",
    taskId: reference?.taskId ?? null,
    reason: input.reason,
    ...(reference?.app === undefined ? {} : { app: reference.app }),
    signals: [],
  };
}

/**
 * The one message of a contract that was asked for and could not be read; nothing for a contract in use or for none.
 * `required` (rule P16 blocks this pull request) makes an unusable one an error.
 */
function readMessages(input: TaskContractInput, settings: SpecSettings, required: boolean): Message[] {
  if (input.source !== "none") return [];
  switch (input.reason) {
    case "no-pull-request":
    case "no-block":
      return [];
    case "description-unreadable": {
      const fails = settings.failsClosed.length > 0;
      return [
        {
          level: fails ? "error" : "warn",
          code: "TASK_CONTRACT_UNAVAILABLE",
          text: `The pull request description could not be read through the GitHub API, so no task contract was read.${fails ? failsClosed(settings.failsClosed) : ""}`,
        },
      ];
    }
    case "unusable": {
      const what = input.from === "file" ? "file" : "block in the pull request description";
      return [
        {
          level: required ? "error" : "warn",
          code: "TASK_CONTRACT_UNUSABLE",
          text: `The task contract ${what} cannot be used (${problemWords(input.problem)}), so no task contract was read.${required ? REQUIRED_WORDS : ""}`,
        },
      ];
    }
    case "reference-only": {
      const why =
        input.app === undefined
          ? `The task contract file holds only the id of a task on pharn.dev (${input.taskId}), and the CLI makes no network call`
          : `The pull request description holds only the id of a task on pharn.dev (${input.taskId}), and ${ANSWER_WORDS[input.app]}`;
      return [{ level: "warn", code: "TASK_CONTRACT_UNAVAILABLE", text: `${why}, so no task contract was read.` }];
    }
  }
}

/** The report's `spec` and the messages of a run that asked for a task contract. */
export interface SpecReport {
  spec: ReportSpec;
  messages: Message[];
}

/**
 * Whether an org policy's `block` applies to this contract: it is pharn.dev's own, or a reviewer who is not the author
 * approved the description's. Any other is the statement of whoever wrote it, so a `block` warns. One rule for every
 * signal.
 */
function binds(input: TaskContractInput): boolean {
  return input.source === "app" || (input.source === "description" && input.approval?.state === "stands");
}

/** The approval's part: nothing while every signal is off. It adds a message and never lowers another one. */
function approvalPart(
  approval: ContractApproval | undefined,
  settings: SpecSettings,
): { approval?: ContractApproval; messages: Message[] } {
  const off = Object.values(settings.severity).every((severity) => severity === null);
  if (approval === undefined || off) return { messages: [] };
  if (approval.state === "stands") return { approval, messages: [] };
  if (approval.state === "not-counted") {
    return {
      approval,
      messages: [
        {
          level: "info",
          code: "TASK_CONTRACT_APPROVAL_IGNORED",
          text: `The label \`${CONTRACT_APPROVAL_LABEL}\` does not count as an approval of the task contract: no reviewer applied it, or a reviewer had removed it before the author or a bot applied it again.`,
        },
      ],
    };
  }
  const fails = settings.failsClosed.length > 0;
  return {
    approval,
    messages: [
      {
        level: fails ? "error" : "warn",
        code: "TASK_CONTRACT_APPROVAL_UNUSABLE",
        text: `${UNUSABLE_APPROVAL_WORDS[approval.reason]}${fails ? failsClosed(settings.failsClosed) : ""}`,
      },
    ],
  };
}

/** One signal's part of the report: its outcome, all its findings and its message. */
interface SignalPart<Outcome> {
  outcome: Outcome;
  signals: ReportSpecSignal[];
  messages: Message[];
}

/**
 * SC02's part. A run that cannot tell fails where a `block` applies, because the JUnit results and the job's permissions
 * are the pull request's to take away; a contract without tests is not, so that stays a note.
 */
function testsPart(
  tests: ContractTests,
  policySeverity: SpecSettings["severity"]["SC02"],
  bound: boolean,
): SignalPart<ReportSpecTestResults> {
  if (policySeverity === null) {
    return { outcome: { checked: false, reason: "policy-off" }, signals: [], messages: [] };
  }
  const limited = policySeverity === "block" && !bound;
  const severity = limited ? "warn" : policySeverity;
  const notes = {
    ...(tests.criteriaWithoutTests === 0 ? {} : { criteriaWithoutTests: tests.criteriaWithoutTests }),
    ...(limited ? { limitedBySource: true as const } : {}),
  };
  const notChecked = (fails: boolean, text: string): Message => ({
    level: fails ? "error" : "info",
    code: "TASK_CONTRACT_TESTS_NOT_CHECKED",
    text: `${text}${fails ? failsClosed(["SC02"]) : ""}`,
  });
  if (!tests.checked) {
    return {
      outcome: { checked: false, reason: tests.reason, ...notes },
      signals: [],
      messages: [
        notChecked(
          severity === "block" && tests.reason !== "no-tests",
          `The tests of the task contract's criteria were not checked: ${NOT_CHECKED_WORDS[tests.reason]}.`,
        ),
      ],
    };
  }
  const notPassed = RESULTS.reduce((sum, result) => sum + tests.notPassed[result], 0);
  const outcome: ReportSpecTestResults = {
    checked: true,
    passed: tests.passed,
    notPassed,
    ...notes,
    ...(tests.incomplete ? { incomplete: true } : {}),
    ...(tests.committedFiles === 0 ? {} : { committedFiles: tests.committedFiles }),
  };
  if (notPassed === 0) {
    // A test passed only when every case of its id did, and the results that were left out may hold another one.
    const messages = tests.incomplete
      ? [
          notChecked(
            severity === "block",
            "The tests the task contract's criteria name passed in the JUnit results that were read, and some results were not read, so another run of them may have failed.",
          ),
        ]
      : [];
    return { outcome, signals: [], messages };
  }
  const total = tests.passed + notPassed;
  const listed = RESULTS.filter((result) => tests.notPassed[result] > 0)
    .map((result) => `${tests.notPassed[result]} ${result}`)
    .join(", ");
  return {
    outcome,
    signals: tests.findings.map((finding) => ({ id: "SC02", severity, ...finding })),
    messages: [
      {
        level: levelOf(severity),
        code: "TASK_CONTRACT_SC02",
        text: `${notPassed} of ${total} ${total === 1 ? "test" : "tests"} the task contract's criteria name did not run or did not pass: ${listed}.${limited ? limitedTo("SC02") : ""}`,
      },
    ],
  };
}

/**
 * SC03's part. A missing diff fails where a `block` applies: a pull request can break the checkout or `base-ref`. A
 * contract without path lists is not the run's doing, so that is always a note.
 */
function scopePart(
  scope: ContractScope,
  source: keyof typeof SOURCE_WORDS,
  policySeverity: SpecSettings["severity"]["SC03"],
  bound: boolean,
): SignalPart<ReportSpecScope> {
  if (policySeverity === null) {
    return { outcome: { checked: false, reason: "policy-off" }, signals: [], messages: [] };
  }
  const limited = policySeverity === "block" && !bound;
  const severity = limited ? "warn" : policySeverity;
  const note = limited ? { limitedBySource: true as const } : {};
  if (!scope.checked) {
    const fails = severity === "block" && scope.reason === "no-diff";
    return {
      outcome: { checked: false, reason: scope.reason, ...note },
      signals: [],
      messages: [
        {
          level: fails ? "error" : "info",
          code: "TASK_CONTRACT_SCOPE_NOT_CHECKED",
          text: `The changed paths were not compared with the task contract: ${SCOPE_NOT_CHECKED_WORDS[scope.reason]}.${fails ? failsClosed(["SC03"]) : ""}`,
        },
      ],
    };
  }
  const { paths, findings, generated } = scope;
  const isProtected = findings.filter((finding) => finding.rule === "protected").length;
  const outside = findings.length - isProtected;
  const outcome: ReportSpecScope = {
    checked: true,
    paths,
    outside,
    protected: isProtected,
    ...(generated === 0 ? {} : { generated }),
    ...note,
  };
  if (findings.length === 0) return { outcome, signals: [], messages: [] };
  const listed = [
    ...(outside === 0 ? [] : [`${outside} not in its allowed paths`]),
    ...(isProtected === 0 ? [] : [`${isProtected} protected`]),
  ].join(", ");
  return {
    outcome,
    signals: findings.map((finding) => ({ id: "SC03", severity, ...finding })),
    messages: [
      {
        level: levelOf(severity),
        code: "TASK_CONTRACT_SC03",
        text: `${findings.length} of ${paths} changed ${paths === 1 ? "path is" : "paths are"} outside the scope of the task contract ${SOURCE_WORDS[source]}: ${listed}.${limited ? limitedTo("SC03") : ""}`,
      },
    ],
  };
}

/**
 * The report's `spec` and its messages. `found` is what `checkContractTests` and `checkContractScope` made of a contract
 * in use; `contractRequired` says that rule P16 blocks this pull request for having none. Each signal has the policy's severity, and a `block` applies only to a contract that `binds`; any other warns.
 * Messages hold counts, fixed words and the task id, never a criterion, a test id, a path, a glob or a login: the Action
 * logs the text of an error.
 */
export function specReport(
  input: TaskContractInput,
  found: { tests: ContractTests; scope: ContractScope } | undefined,
  settings: SpecSettings,
  contractRequired = false,
): SpecReport {
  const base = baseSpec(input);
  const { approval, messages: approvalMessages } = approvalPart(input.approval, settings);
  const approvalField = approval === undefined ? {} : { approval };
  if (input.source === "none" || found === undefined) {
    return {
      spec: { ...base, ...approvalField },
      messages: [...readMessages(input, settings, contractRequired), ...approvalMessages],
    };
  }
  const bound = binds(input);
  const tests = testsPart(found.tests, settings.severity.SC02, bound);
  const scope = scopePart(found.scope, input.source, settings.severity.SC03, bound);
  // Each signal can fill what the other leaves, and never the other's half.
  const scopeRoom = Math.max(SCOPE_SIGNALS_SHARE, SPEC_SIGNALS_CAP - tests.signals.length);
  const scopeSignals = scope.signals.slice(0, scopeRoom);
  const signals = [...tests.signals.slice(0, SPEC_SIGNALS_CAP - scopeSignals.length), ...scopeSignals];
  const omitted = tests.signals.length + scope.signals.length - signals.length;
  return {
    spec: {
      ...base,
      testResults: tests.outcome,
      scope: scope.outcome,
      ...approvalField,
      signals,
      ...(omitted > 0 ? { signalsOmitted: omitted } : {}),
    },
    messages: [...approvalMessages, ...tests.messages, ...scope.messages],
  };
}

const NO_CONTRACT_GIVEN: Readonly<Record<SpecSignalId, Message>> = {
  SC02: {
    level: "info",
    code: "TASK_CONTRACT_TESTS_NOT_CHECKED",
    text: "The org policy asks for the tests of the task contract's criteria (SC02), and no task contract was given (`--task-contract` in the CLI), so they were not checked.",
  },
  SC03: {
    level: "info",
    code: "TASK_CONTRACT_SCOPE_NOT_CHECKED",
    text: "The org policy asks for the paths of the task contract (SC03), and no task contract was given (`--task-contract` in the CLI), so the changed paths were not compared with it.",
  },
};

/** The notes of a run whose policy asks for these signals and that nobody gave a contract: the CLI reads no description. */
export function noContractGivenMessages(asked: readonly SpecSignalId[]): Message[] {
  return asked.map((id) => ({ ...NO_CONTRACT_GIVEN[id] }));
}
