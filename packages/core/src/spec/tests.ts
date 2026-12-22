import type { JunitResults } from "../junit/results.js";
import type { TaskContract } from "./types.js";

/** Why a test a criterion names does not prove it. */
export type ContractTestResult = "missing" | "quarantined" | "failed" | "skipped";

/** One test of one criterion that did not run or did not pass. */
export interface ContractTestFinding {
  criterion: string;
  test: string;
  result: ContractTestResult;
}

/** The tests of a contract compared with the run's JUnit results, or why they were not. */
export type ContractTests = { criteriaWithoutTests: number } & (
  | { checked: false; reason: "no-tests" | "no-junit" | "no-results" }
  | {
      checked: true;
      /** Distinct test ids. */
      passed: number;
      /** Distinct test ids per result; together with `passed` they are all the ids the criteria name. */
      notPassed: Record<ContractTestResult, number>;
      /** One per criterion and test, in the contract's order. */
      findings: ContractTestFinding[];
      /** True when a JUnit file or test case was refused or left out, so a missing test may be in it. */
      incomplete: boolean;
    }
);

/**
 * Looks up every test the criteria name in the JUnit results, by exact id (`junitTestId`). A test passed when it has at
 * least one case and every case of its id passed. A test on the quarantine list never counts as passed: the org says its
 * result cannot be trusted. One pass over the cases, whatever the contract holds.
 */
export function checkContractTests(
  contract: TaskContract,
  junit: JunitResults | undefined,
  quarantine: readonly string[] | undefined,
): ContractTests {
  const criteriaWithoutTests = contract.criteria.filter((criterion) => criterion.tests.length === 0).length;
  const named = new Set(contract.criteria.flatMap((criterion) => criterion.tests));
  if (named.size === 0) return { criteriaWithoutTests, checked: false, reason: "no-tests" };
  if (junit === undefined) return { criteriaWithoutTests, checked: false, reason: "no-junit" };
  if (junit.parsed === 0) return { criteriaWithoutTests, checked: false, reason: "no-results" };

  const seen = new Set<string>();
  const failed = new Set<string>();
  const skipped = new Set<string>();
  for (const { id, status } of junit.cases) {
    if (!named.has(id)) continue;
    seen.add(id);
    if (status === "failed" || status === "error") failed.add(id);
    else if (status === "skipped") skipped.add(id);
  }
  const quarantined = new Set((quarantine ?? []).filter((id) => named.has(id)));
  const resultOf = (id: string): ContractTestResult | null => {
    if (!seen.has(id)) return "missing";
    if (quarantined.has(id)) return "quarantined";
    if (failed.has(id)) return "failed";
    return skipped.has(id) ? "skipped" : null;
  };

  const notPassed: Record<ContractTestResult, number> = { missing: 0, quarantined: 0, failed: 0, skipped: 0 };
  let passed = 0;
  for (const id of named) {
    const result = resultOf(id);
    if (result === null) passed++;
    else notPassed[result]++;
  }
  const findings: ContractTestFinding[] = [];
  for (const { id: criterion, tests } of contract.criteria) {
    for (const test of tests) {
      const result = resultOf(test);
      if (result !== null) findings.push({ criterion, test, result });
    }
  }
  return {
    criteriaWithoutTests,
    checked: true,
    passed,
    notPassed,
    findings,
    incomplete:
      junit.invalid.length > 0 || junit.dropped.length > 0 || junit.droppedCases > 0 || junit.walkLimit === true,
  };
}
