import { describe, expect, it } from "vitest";
import { type JunitSources, parseJunitSources, type Report, renderMarkdown } from "../src/index.js";
import type { PolicyDocument } from "../src/policy/types.js";
import { validatePolicy } from "../src/policy/validate.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { type TextCheckInput as CheckInput, check } from "./text-coverage.js";

// Flaky tests (A6) through check(): the report's flaky object, the JUnit messages and the Flaky section, validated
// against schema/report.v2.json. Test results never make a check fail.

const PASSING = '<testsuite><testcase name="a"/></testsuite>';
const file = (name: string, path = `reports/${name}`) => ({ path, text: fixture(`junit/${name}`) });

function input(sources?: JunitSources, extra: Partial<CheckInput> = {}): CheckInput {
  return {
    version: "0.8.0",
    coverage: { text: "SF:src/a.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { parsed: [{ path: "src/a.ts", oldPath: "src/a.ts", status: "modified", addedLines: [1] }] },
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    ...(sources === undefined ? {} : { junit: parseJunitSources(sources) }),
    ...extra,
  };
}

/** The JUnit messages of a report, as level and code (the report also says diff coverage is not gated). */
const junitMessages = (report: Report) =>
  report.messages.filter((m) => m.code.startsWith("JUNIT_") || m.code.startsWith("FLAKY_"));
const codes = (report: Report) => junitMessages(report).map((m) => [m.level, m.code]);
const firstText = (report: Report) => junitMessages(report)[0]?.text ?? "";

describe("check() with JUnit results", () => {
  it("adds nothing without JUnit: the report is the one it was", () => {
    const without = check(input());
    expect(without.flaky).toBeUndefined();
    expect(junitMessages(without)).toEqual([]);
    expectValidReport(without);
  });

  it("fills flaky from the parsed files; the fields of the former quarantine list stay empty", () => {
    const report = check(input({ files: [file("failing.xml"), file("basic.xml")] }));
    expectValidReport(report);
    expect(report.flaky).toEqual({
      uploaded: false,
      testCount: 10,
      failed: 5,
      quarantined: [],
      quarantinedFailures: 0,
      unquarantinedFailures: 5,
      unquarantined: [
        "api.orders::cancels an order",
        "api.users::creates a user",
        "io.read::reads a file",
        "io.read::reads a stream",
        "math.add::adds <negative> numbers & zero",
      ],
    });
    expect(codes(report)).toEqual([]);
    // Five failed tests and the verdict is still a pass: Pharn Guard never fails because a test failed.
    expect(report.verdict).toBe("pass");
    // The key sits after setupHealth and before meta, as the schema orders it.
    expect(Object.keys(report).at(-1)).toBe("flaky");
  });

  it("a policy file's flaky.quarantine is still valid and changes nothing, whatever it says", () => {
    const run = (document: PolicyDocument) =>
      check(input({ files: [file("failing.xml")] }, { policy: { source: "file", path: "policy/org.json", document } }));
    const without = run({ version: 1 });
    for (const quarantine of [true, false]) {
      const document = { version: 1, flaky: { quarantine } } as const;
      expect(validatePolicy(document)).toEqual({ ok: true, policy: document });
      expect(run(document)).toEqual(without);
    }
  });

  it("warns JUNIT_NOT_FOUND when nothing matched, with no flaky object", () => {
    const report = check(input({ files: [] }));
    expectValidReport(report);
    expect(report.flaky).toBeUndefined();
    expect(codes(report)).toEqual([["warn", "JUNIT_NOT_FOUND"]]);
    expect(report.verdict).toBe("warn");
  });

  it("warns JUNIT_INVALID with the paths and reason words, never the file text", () => {
    const report = check(
      input({ files: [file("failing.xml"), file("doctype.xml"), file("malformed.xml"), file("not-junit.xml")] }),
    );
    expectValidReport(report);
    expect(codes(report)).toEqual([["warn", "JUNIT_INVALID"]]);
    const text = firstText(report);
    expect(
      text.startsWith(
        "3 JUnit XML files were not used: `reports/doctype.xml` (doctype), `reports/malformed.xml` (malformed), `reports/not-junit.xml` (not-junit).",
      ),
    ).toBe(true);
    expect(text).not.toContain("lol");
    expect(report.flaky?.testCount).toBe(3);
  });

  it("names up to 10 refused files, then +N more", () => {
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `r/${String(i).padStart(2, "0")}.xml`, text: "x" }));
    const text = firstText(check(input({ files })));
    expect(text).toContain("`r/09.xml` (not-junit), +2 more.");
    expect(text).not.toContain("r/10.xml");
  });

  it("warns JUNIT_TOO_LARGE for files and cases over the caps and for a walk limit", () => {
    const many = `<testsuite>${'<testcase name="t"/>'.repeat(20_001)}</testsuite>`;
    const report = check(
      input({
        files: [
          { path: "a.xml", text: many },
          { path: "b.xml", dropped: "file-cap" },
        ],
      }),
    );
    expectValidReport(report);
    expect(codes(report)).toEqual([["warn", "JUNIT_TOO_LARGE"]]);
    expect(firstText(report)).toBe(
      "The JUnit results are over the limits of one run (50 files, 25 MiB, 20,000 test cases): 1 file and 1 test case left out.",
    );
    const walked = check(input({ files: [], walkLimit: true }));
    expect(codes(walked)).toEqual([["warn", "JUNIT_TOO_LARGE"]]);
    expect(firstText(walked)).toBe(
      "The JUnit results are over the limits of one run (50 files, 25 MiB, 20,000 test cases). The search for JUnit files stopped at its limit, so some may not have been found.",
    );
  });
});

describe("the Flaky section", () => {
  it("shows the counts and the failed tests", () => {
    const report = check(input({ files: [file("failing.xml"), file("basic.xml")] }));
    const md = renderMarkdown(report);
    expect(md).toContain(
      [
        "### 🧫 Flaky",
        "",
        "10 tests · 5 failed",
        "",
        "<details><summary>5 failed tests</summary>",
        "",
        "- `api.orders::cancels an order`",
        "- `api.users::creates a user`",
        "- `io.read::reads a file`",
        "- `io.read::reads a stream`",
        "- `math.add::adds <negative> numbers & zero`",
        "",
        "</details>",
        "",
        "_Test results never change the verdict: the test step fails the job for a failed test._",
        "",
      ].join("\n"),
    );
    expect(md).not.toContain("quarantine");
    // The section comes before the agent setup inventory.
    expect(md.indexOf("### 🧫 Flaky")).toBeLessThan(md.indexOf("### 🤖 Agent setup"));
  });

  it("says none failed for a green run and lists nothing", () => {
    const md = renderMarkdown(check(input({ files: [{ path: "a.xml", text: PASSING }] })));
    expect(md).toContain("### 🧫 Flaky\n\n1 test · none failed\n\n");
    expect(md).not.toContain("failed test");
    expect(md).not.toContain("never change the verdict");
  });

  it("puts a hostile test id in one code span", () => {
    const xml =
      '<testsuite><testcase classname="a`b|c" name="@user [x](http://e.io) &lt;b&gt;"><failure/></testcase></testsuite>';
    const report = check(input({ files: [{ path: "a.xml", text: xml }] }));
    const md = renderMarkdown(report);
    expect(md).toContain("- `a'b\\|c::@user [x](http://e.io) <b>`");
  });

  it("renders nothing for a malformed flaky object of a hand-built report", () => {
    const report = check(input({ files: [file("failing.xml")] }));
    const bad = { ...report, flaky: { ...report.flaky, testCount: -1 } } as Report;
    expect(renderMarkdown(bad)).not.toContain("🧫");
    expect(
      // Invalid on purpose: a number in the unquarantined list.
      renderMarkdown({ ...report, flaky: { ...report.flaky, unquarantined: [1] } } as unknown as Report),
    ).not.toContain("🧫");
  });

  it("has no unquarantined key and no block when nothing failed", () => {
    const report = check(input({ files: [{ path: "a.xml", text: PASSING }] }));
    expectValidReport(report);
    expect(report.flaky).toBeDefined();
    expect(report.flaky).not.toHaveProperty("unquarantined");
    expect(renderMarkdown(report)).not.toContain("failed test");
  });
});
