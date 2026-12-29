import { describe, expect, it } from "vitest";
import { JUNIT_MAX_FILES, JUNIT_MAX_TOTAL_BYTES, parseJunitSources, tallyJunit } from "../src/index.js";
import { JUNIT_MAX_CASES } from "../src/junit/results.js";
import { fixture } from "./helpers.js";

// Flaky tests (A6): several JUnit files under the run's caps, and the tally of what failed.

const file = (name: string, path = `reports/${name}`) => ({ path, text: fixture(`junit/${name}`) });
const caseXml = (n: number) =>
  `<testsuite name="s">${Array.from({ length: n }, (_, i) => `<testcase classname="c" name="t${i}"/>`).join("")}</testsuite>`;

describe("parseJunitSources", () => {
  it("parses every file in order and lists the refused ones with their reason, sorted by path", () => {
    const results = parseJunitSources({
      files: [
        file("basic.xml"),
        file("not-junit.xml", "z/not-junit.xml"),
        file("doctype.xml", "a/doctype.xml"),
        file("failing.xml"),
        file("malformed.xml", "m/malformed.xml"),
      ],
    });
    expect(results.parsed).toBe(2);
    expect(results.cases).toHaveLength(10);
    expect(results.cases[7]?.id).toBe("api.users::lists users");
    expect(results.invalid).toEqual([
      { path: "a/doctype.xml", reason: "doctype" },
      { path: "m/malformed.xml", reason: "malformed" },
      { path: "z/not-junit.xml", reason: "not-junit" },
    ]);
    expect(results.dropped).toEqual([]);
    expect(results.droppedCases).toBe(0);
    expect(results.notFound).toBe(false);
    expect(results.walkLimit).toBe(false);
  });

  it("says notFound when no file matched, and not when the walk stopped at its limit", () => {
    expect(parseJunitSources({ files: [] }).notFound).toBe(true);
    const walk = parseJunitSources({ files: [], walkLimit: true });
    expect(walk.notFound).toBe(false);
    expect(walk.walkLimit).toBe(true);
  });

  it("reads the first 50 files and drops the rest", () => {
    const files = Array.from({ length: JUNIT_MAX_FILES + 3 }, (_, i) => ({
      path: `r/${String(i).padStart(3, "0")}.xml`,
      text: caseXml(1),
    }));
    const results = parseJunitSources({ files });
    expect(results.parsed).toBe(JUNIT_MAX_FILES);
    expect(results.dropped).toEqual(["r/050.xml", "r/051.xml", "r/052.xml"]);
  });

  it("drops the file that goes past 25 MiB and every later one, and keeps what the reader dropped", () => {
    const big = `<testsuite>${" ".repeat(JUNIT_MAX_TOTAL_BYTES - 100)}</testsuite>`;
    const results = parseJunitSources({
      files: [
        { path: "a.xml", text: big },
        { path: "b.xml", text: caseXml(5) },
        { path: "c.xml", text: caseXml(1) },
        { path: "d.xml", dropped: "file-cap" },
      ],
    });
    expect(results.parsed).toBe(1);
    expect(results.dropped).toEqual(["b.xml", "c.xml", "d.xml"]);
    const fromReader = parseJunitSources({ files: [{ path: "x.xml", dropped: "byte-cap" }, file("basic.xml")] });
    expect(fromReader.parsed).toBe(0);
    expect(fromReader.dropped).toEqual(["reports/basic.xml", "x.xml"]);
  });

  it("keeps the first 20,000 test cases across files and counts the rest", () => {
    const results = parseJunitSources({
      files: [
        { path: "a.xml", text: caseXml(JUNIT_MAX_CASES - 2) },
        { path: "b.xml", text: caseXml(5) },
        { path: "c.xml", text: caseXml(1) },
      ],
    });
    expect(results.cases).toHaveLength(JUNIT_MAX_CASES);
    expect(results.droppedCases).toBe(4);
    expect(results.parsed).toBe(3);
  });
});

it("tallyJunit counts failures and errors, and gives each failed id once", () => {
  const results = parseJunitSources({
    files: [file("failing.xml"), file("basic.xml"), file("failing.xml", "again.xml")],
  });
  expect(tallyJunit(results)).toEqual({
    testCount: 13,
    failed: 7,
    failedIds: [
      "api.orders::cancels an order",
      "api.users::creates a user",
      "io.read::reads a file",
      "io.read::reads a stream",
      "math.add::adds <negative> numbers & zero",
    ],
  });
});
