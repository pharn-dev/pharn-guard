import { byCodeUnit, utf8ByteLength } from "../text.js";
import { type JunitCase, type JunitInvalidReason, type JunitParseOptions, parseJunitXml } from "./parse.js";

/** The most JUnit XML files one run reads. */
export const JUNIT_MAX_FILES = 50;
/** The most bytes of JUnit XML one run reads, all files together (25 MiB). */
export const JUNIT_MAX_TOTAL_BYTES = 26_214_400;
/** The most test cases one run keeps, all files together. */
export const JUNIT_MAX_CASES = 20_000;

/** Why the reader left a matched file out without parsing it: past the 50-file cap or past the 25 MiB cap. */
export type JunitDropReason = "file-cap" | "byte-cap";

/**
 * What the CLI or the Action found for the JUnit paths: each matched file (repo- or base-relative, forward slashes) with
 * its text, or with the reason the reader did not read it; and whether the glob walk stopped at its limit. A file is
 * listed once, in the order the reader met it.
 */
export interface JunitSources {
  files: ReadonlyArray<{ path: string; text: string } | { path: string; dropped: JunitDropReason }>;
  /** True when the glob walk stopped at its limit, so some files may not have been found. */
  walkLimit?: boolean;
}

/** The JUnit results of a run, as `check()` and the upload take them. */
export interface JunitResults {
  /** How many files were parsed. */
  parsed: number;
  /** The test cases of the parsed files, in file order then document order, at most 20,000. */
  cases: JunitCase[];
  /** The parsed files in the order of `cases`, each with how many of them it gave and how many the cap left out. */
  files: Array<{ path: string; cases: number; dropped: number }>;
  /** The files that were read and refused, with the reason, sorted by path. */
  invalid: Array<{ path: string; reason: JunitInvalidReason }>;
  /** The paths of `invalid` that are XML of another kind, a coverage report say, so no test result was lost with them. */
  otherXml: string[];
  /** The files left out by the caps, sorted by path. */
  dropped: string[];
  /** How many test cases the 20,000-case cap left out. */
  droppedCases: number;
  /** See `JunitSources.walkLimit`. */
  walkLimit: boolean;
  /** True when no file matched the JUnit paths at all. */
  notFound: boolean;
}

/**
 * A tag that can hold a test's result: `<testsuite>` and `<testcase>`, and what NUnit, xUnit.net and TRX write (`<test-run>`,
 * `<test>`, `<TestRun>`). Not Clover's `<testproject>`.
 */
const RESULT_TAG = /<(?:[\w.-]+:)?test(?!project)/i;

const ELEMENT_NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;

/** The name of the root element and where its start tag begins, past comments, processing instructions and a DOCTYPE. */
function rootElement(text: string): { name: string; at: number } | null {
  let at = text.indexOf("<");
  while (at !== -1) {
    const close = text.startsWith("<!--", at) ? "-->" : text.startsWith("<?", at) ? "?>" : null;
    if (close === null) {
      ELEMENT_NAME.lastIndex = at + 1;
      const name = ELEMENT_NAME.exec(text)?.[0];
      if (name !== undefined) return { name, at };
      if (text[at + 1] !== "!") return null;
      at = text.indexOf("<", at + 1);
      continue;
    }
    const end = text.indexOf(close, at + 2);
    if (end === -1) return null;
    at = text.indexOf("<", end);
  }
  return null;
}

/** The text without the whitespace, comments and processing instructions after its last tag. */
function withoutTrailer(text: string): string {
  let rest = text.trimEnd();
  for (;;) {
    const open = rest.endsWith("-->") ? "<!--" : rest.endsWith("?>") ? "<?" : null;
    const at = open === null ? -1 : rest.lastIndexOf(open);
    if (at === -1) return rest;
    rest = rest.slice(0, at).trimEnd();
  }
}

/**
 * Whether a refused file is XML of another kind: it is whole, from its root element's start tag to the end tag (comments
 * and processing instructions may stand around them), and no tag in it is one of a test's. An empty file, one that breaks
 * off and results inside another root element are not: test results may be lost with them.
 */
function isOtherXml(text: string, reason: JunitInvalidReason): boolean {
  if ((reason !== "not-junit" && reason !== "doctype") || RESULT_TAG.test(text)) return false;
  const root = rootElement(text);
  if (root === null) return false;
  const end = withoutTrailer(text);
  return end.endsWith(`</${root.name}>`) || (end.endsWith("/>") && end.lastIndexOf("<") === root.at);
}

/**
 * Every file of the sources parsed in order under the run's caps: the first 50 files, the first 25 MiB of UTF-8 (a file
 * that would go past it is left out, and so is every later one), and the first 20,000 test cases. A file the reader
 * already dropped stays dropped. The caps are applied here again, so a direct caller gets the same results. `options`
 * goes to every `parseJunitXml` call (the swap check asks for `details`).
 */
export function parseJunitSources(sources: JunitSources, options: JunitParseOptions = {}): JunitResults {
  const cases: JunitCase[] = [];
  const files: JunitResults["files"] = [];
  const invalid: JunitResults["invalid"] = [];
  const otherXml: string[] = [];
  const dropped: string[] = [];
  let parsed = 0;
  let droppedCases = 0;
  let bytes = 0;
  let overBytes = false;
  sources.files.forEach((file, index) => {
    if ("dropped" in file || index >= JUNIT_MAX_FILES || overBytes) {
      if ("dropped" in file && file.dropped === "byte-cap") overBytes = true;
      dropped.push(file.path);
      return;
    }
    bytes += utf8ByteLength(file.text);
    if (bytes > JUNIT_MAX_TOTAL_BYTES) {
      overBytes = true;
      dropped.push(file.path);
      return;
    }
    const result = parseJunitXml(file.text, JUNIT_MAX_CASES - cases.length, options);
    if (!result.ok) {
      invalid.push({ path: file.path, reason: result.reason });
      if (isOtherXml(file.text, result.reason)) otherXml.push(file.path);
      return;
    }
    parsed++;
    cases.push(...result.cases);
    files.push({ path: file.path, cases: result.cases.length, dropped: result.dropped });
    droppedCases += result.dropped;
  });
  return {
    parsed,
    cases,
    files,
    invalid: invalid.sort((a, b) => byCodeUnit(a.path, b.path)),
    otherXml: otherXml.sort(byCodeUnit),
    dropped: dropped.sort(byCodeUnit),
    droppedCases,
    walkLimit: sources.walkLimit === true,
    notFound: sources.files.length === 0 && sources.walkLimit !== true,
  };
}
