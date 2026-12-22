import { levelOf } from "../policy/rules/severity.js";
import type { Message, ReportSpec, ReportSpecSignal } from "../report.js";
import type { SpecSettings } from "./policy.js";
import type { ContractTestResult, ContractTests } from "./tests.js";
import type { TaskContract, TaskContractAppAnswer, TaskContractInput, TaskContractProblem } from "./types.js";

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

const FAILS_CLOSED = " The org policy sets SC02 to block, so this fails the check.";
const LIMITED = " The org policy's block applies only to a contract from pharn.dev, so this is a warning.";

/** The most findings `spec.signals` holds. */
const SPEC_SIGNALS_CAP = 200;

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

/** The one message of a contract that was asked for and could not be read; nothing for a contract in use or for none. */
function readMessages(input: TaskContractInput, settings: SpecSettings): Message[] {
  if (input.source !== "none") return [];
  switch (input.reason) {
    case "no-pull-request":
    case "no-block":
      return [];
    case "description-unreadable":
      return [
        {
          level: settings.failsClosed ? "error" : "warn",
          code: "TASK_CONTRACT_UNAVAILABLE",
          text: `The pull request description could not be read through the GitHub API, so no task contract was read.${settings.failsClosed ? FAILS_CLOSED : ""}`,
        },
      ];
    case "unusable": {
      const what = input.from === "file" ? "file" : "block in the pull request description";
      return [
        {
          level: "warn",
          code: "TASK_CONTRACT_UNUSABLE",
          text: `The task contract ${what} cannot be used (${problemWords(input.problem)}), so no task contract was read.`,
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
 * The report's `spec` and its messages. `tests` is what `checkContractTests` found for a contract in use. SC02 has the
 * policy's severity, but `block` binds only a contract from pharn.dev: one from a description or a file is the author's
 * own statement, so it warns. Under such a block a run that cannot tell fails, because the JUnit results and the job's
 * permissions are the pull request's to take away; a contract without tests is not, so that stays a note. Messages hold
 * counts, fixed words and the task id, never a criterion or a test id: the Action logs the text of an error.
 */
export function specReport(
  input: TaskContractInput,
  tests: ContractTests | undefined,
  settings: SpecSettings,
): SpecReport {
  const spec = baseSpec(input);
  if (input.source === "none" || tests === undefined) return { spec, messages: readMessages(input, settings) };
  if (settings.severity === null) {
    return { spec: { ...spec, testResults: { checked: false, reason: "policy-off" } }, messages: [] };
  }
  const limited = settings.severity === "block" && input.source !== "app";
  const severity = limited ? "warn" : settings.severity;
  const notes = {
    ...(tests.criteriaWithoutTests === 0 ? {} : { criteriaWithoutTests: tests.criteriaWithoutTests }),
    ...(limited ? { limitedBySource: true as const } : {}),
  };
  if (!tests.checked) {
    const fails = severity === "block" && tests.reason !== "no-tests";
    return {
      spec: { ...spec, testResults: { checked: false, reason: tests.reason, ...notes } },
      messages: [
        {
          level: fails ? "error" : "info",
          code: "TASK_CONTRACT_TESTS_NOT_CHECKED",
          text: `The tests of the task contract's criteria were not checked: ${NOT_CHECKED_WORDS[tests.reason]}.${fails ? FAILS_CLOSED : ""}`,
        },
      ],
    };
  }
  const notPassed = RESULTS.reduce((sum, result) => sum + tests.notPassed[result], 0);
  const signals = tests.findings
    .slice(0, SPEC_SIGNALS_CAP)
    .map((finding): ReportSpecSignal => ({ id: "SC02", severity, ...finding }));
  const omitted = tests.findings.length - signals.length;
  const checkedSpec: ReportSpec = {
    ...spec,
    testResults: {
      checked: true,
      passed: tests.passed,
      notPassed,
      ...notes,
      ...(tests.incomplete ? { incomplete: true } : {}),
      ...(tests.committedFiles === 0 ? {} : { committedFiles: tests.committedFiles }),
    },
    signals,
    ...(omitted > 0 ? { signalsOmitted: omitted } : {}),
  };
  if (notPassed === 0) {
    if (!tests.incomplete) return { spec: checkedSpec, messages: [] };
    // A test passed only when every case of its id did, and the results that were left out may hold another one.
    const fails = severity === "block";
    return {
      spec: checkedSpec,
      messages: [
        {
          level: fails ? "error" : "info",
          code: "TASK_CONTRACT_TESTS_NOT_CHECKED",
          text: `The tests the task contract's criteria name passed in the JUnit results that were read, and some results were not read, so another run of them may have failed.${fails ? FAILS_CLOSED : ""}`,
        },
      ],
    };
  }
  const total = tests.passed + notPassed;
  const listed = RESULTS.filter((result) => tests.notPassed[result] > 0)
    .map((result) => `${tests.notPassed[result]} ${result}`)
    .join(", ");
  return {
    spec: checkedSpec,
    messages: [
      {
        level: levelOf(severity),
        code: "TASK_CONTRACT_SC02",
        text: `${notPassed} of ${total} ${total === 1 ? "test" : "tests"} the task contract's criteria name did not run or did not pass: ${listed}.${limited ? LIMITED : ""}`,
      },
    ],
  };
}

/** The note of a run whose policy asks for SC02 and that nobody gave a contract: the CLI reads no description. */
export function noContractGivenMessage(): Message {
  return {
    level: "info",
    code: "TASK_CONTRACT_TESTS_NOT_CHECKED",
    text: "The org policy asks for the tests of the task contract's criteria (SC02), and no task contract was given (`--task-contract` in the CLI), so they were not checked.",
  };
}
