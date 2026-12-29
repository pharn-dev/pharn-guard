import type { Message, ReportFlaky } from "../report.js";
import { codeSpan } from "../report.js";
import { byCodeUnit } from "../text.js";
import type { JunitResults } from "./results.js";

/** `n` and the singular or plural words. */
const formatCount = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The most ids `flaky.unquarantined` holds. */
export const FLAKY_UNQUARANTINED_CAP = 200;
/** The most paths a JUnit message names. */
const NAMED_PATHS = 10;

/** What the run's JUnit results come to, before the report or a summary is made of them. */
export interface FlakyTally {
  testCount: number;
  /** Failed and errored test cases. */
  failed: number;
  /** The distinct ids of the failed and errored cases, sorted in code-unit order (all of them, no cap). */
  failedIds: string[];
}

/** Counts the test cases of the results. A test that fails in two files counts twice. */
export function tallyJunit(results: JunitResults): FlakyTally {
  const failed = results.cases.filter(({ status }) => status === "failed" || status === "error").map(({ id }) => id);
  return { testCount: results.cases.length, failed: failed.length, failedIds: [...new Set(failed)].sort(byCodeUnit) };
}

/** Up to 10 entries, then `+N more`. */
function namedPaths(paths: readonly string[]): string {
  const named = paths.slice(0, NAMED_PATHS).join(", ");
  return paths.length > NAMED_PATHS ? `${named}, +${paths.length - NAMED_PATHS} more` : named;
}

/**
 * The report's `flaky` object and the JUnit messages of a run. `flaky` is present when at least one file was parsed. Its
 * fields of the quarantine list and the upload, which releases up to 0.18.0 had, keep their empty values, because
 * Report v2 requires them. The messages: JUNIT_NOT_FOUND (warn) when no file matched, JUNIT_INVALID (warn) naming the
 * refused files with a reason word each, and JUNIT_TOO_LARGE (warn) when a cap or the walk limit left something out. They
 * hold counts, fixed words and paths, never a test name or file text, and none of them is an error: Pharn Guard never
 * fails because a test failed.
 */
export function junitReport(results: JunitResults): { flaky?: ReportFlaky; messages: Message[] } {
  const messages: Message[] = [];
  if (results.notFound) {
    messages.push({
      level: "warn",
      code: "JUNIT_NOT_FOUND",
      text: "No JUnit XML file matched the JUnit paths, so the test results are not reported. Check that the test step writes its JUnit report where the paths point, and that it ran before Pharn Guard.",
    });
  }
  if (results.invalid.length > 0) {
    const n = results.invalid.length;
    const listed = results.invalid.map((file) => `${codeSpan(file.path)} (${file.reason})`);
    messages.push({
      level: "warn",
      code: "JUNIT_INVALID",
      text: `${formatCount(n, "JUnit XML file was", "JUnit XML files were")} not used: ${namedPaths(listed)}. A file with a DOCTYPE or another <! declaration (doctype), broken nesting (malformed), no testsuites or testsuite root (not-junit) or nesting deeper than 256 (too-deep) is refused whole.`,
    });
  }
  if (results.dropped.length > 0 || results.droppedCases > 0 || results.walkLimit) {
    const parts: string[] = [];
    if (results.dropped.length > 0) parts.push(formatCount(results.dropped.length, "file", "files"));
    if (results.droppedCases > 0) parts.push(formatCount(results.droppedCases, "test case", "test cases"));
    const left = parts.length === 0 ? "" : ` ${parts.join(" and ")} left out`;
    const walk = results.walkLimit
      ? " The search for JUnit files stopped at its limit, so some may not have been found."
      : "";
    messages.push({
      level: "warn",
      code: "JUNIT_TOO_LARGE",
      text: `The JUnit results are over the limits of one run (50 files, 25 MiB, 20,000 test cases)${left === "" ? "" : `:${left}`}.${walk}`,
    });
  }
  if (results.parsed === 0) return { messages };
  const tally = tallyJunit(results);
  return {
    flaky: {
      uploaded: false,
      testCount: tally.testCount,
      failed: tally.failed,
      quarantined: [],
      quarantinedFailures: 0,
      unquarantinedFailures: tally.failed,
      ...(tally.failedIds.length === 0 ? {} : { unquarantined: tally.failedIds.slice(0, FLAKY_UNQUARANTINED_CAP) }),
    },
    messages,
  };
}
