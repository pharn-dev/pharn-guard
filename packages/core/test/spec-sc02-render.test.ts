import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/render/markdown.js";
import type { Report } from "../src/report.js";
import { found, input, junitFile, junitText, policyOf, sc02 } from "./sc02.js";
import { check } from "./text-coverage.js";

// CORE-475 (SC02): what the comment says about the tests of the contract's criteria. Test ids are the contract author's
// text, so each stands in one code span.

const id = (name: string) => `test/auth.test.ts::${name}`;
const outcomes = [junitFile("outcomes")];
const HINT =
  "Hint: Make each test the contract names run and pass in this job, in a JUnit file `junit-paths` or `--junit` reads. A skipped or quarantined test does not count.";
/** SC03's line (CORE-476): the contract of these runs allows the one path they change. */
const PATHS = "✅ The changed path is inside its scope.";

function rendered(report: Report, maxRows?: number) {
  const markdown = renderMarkdown(report, maxRows === undefined ? {} : { maxRows });
  const section = /### 📋 Spec\n\n[^\n]*\n\n([\s\S]*?)\n\n###/.exec(markdown)?.[1] ?? "";
  const messages = /### 💬 Messages[\s\S]*?\n\n###/.exec(markdown)?.[0] ?? "";
  return { markdown, section, messages };
}

describe("the Spec section", () => {
  it("says that all tests passed", () => {
    const { section } = rendered(sc02({ AC1: [id("passes"), id("passes too")] }, outcomes));
    expect(section).toBe(`✅ All 2 tests its criteria name ran and passed.\n\n${PATHS}`);
    expect(rendered(sc02({ AC1: [id("passes")] }, outcomes)).section).toContain("✅ The test its criteria name ran");
  });

  it("lists what did not pass, with one hint, and not again under Messages", () => {
    const criteria = {
      AC1: [id("passes"), id("fails")],
      AC2: [id("is skipped"), id("gone")],
      AC3: [id("errors")],
      AC4: [],
    };
    const { section, messages } = rendered(sc02(criteria, outcomes, { extra: { quarantine: [id("errors")] } }));
    expect(section).toBe(
      [
        "4 of 5 tests its criteria name did not run or did not pass:",
        "",
        "- ⚠️ **SC02** `AC1` · `test/auth.test.ts::fails`: failed",
        "- ⚠️ **SC02** `AC2` · `test/auth.test.ts::is skipped`: skipped",
        "- ⚠️ **SC02** `AC2` · `test/auth.test.ts::gone`: not in the JUnit results",
        "- ⚠️ **SC02** `AC3` · `test/auth.test.ts::errors`: on the org's quarantine list",
        "",
        HINT,
        "",
        "1 criterion names no test, so nothing is checked for it.",
        "",
        PATHS,
      ].join("\n"),
    );
    expect(messages).not.toContain("TASK_CONTRACT_SC02");
  });

  it("marks a block, and says why a policy's block only warns", () => {
    const run = (source: "app" | "description") =>
      rendered(sc02({ AC1: [id("fails")] }, outcomes, { source, extra: { policy: policyOf("block") } })).section;
    expect(run("app")).toContain("- ❌ **SC02** `AC1`");
    expect(run("app")).not.toContain("applies only to");
    expect(run("description")).toContain("- ⚠️ **SC02** `AC1`");
    expect(run("description")).toContain(
      "The org policy sets SC02 to block, which applies only to a contract from pharn.dev or one a reviewer approved.",
    );
  });

  it("says why nothing was checked; an error stays under Messages too", () => {
    const note = rendered(sc02({ AC1: [id("passes")] }));
    expect(note.section).toContain("Tests not checked: no JUnit paths were given.\n\nHint: Point `junit-paths`");
    expect(note.messages).not.toContain("TASK_CONTRACT_TESTS_NOT_CHECKED");
    const error = rendered(sc02({ AC1: [id("passes")] }, [], { source: "app", extra: { policy: policyOf("block") } }));
    expect(error.section).toContain("Tests not checked: no JUnit XML file could be used.");
    expect(error.messages).toContain("so this fails the check");
    const off = rendered(sc02({ AC1: [id("passes")] }, outcomes, { extra: { policy: policyOf("off") } }));
    expect(off.section).toBe(`Tests not checked: the org policy switches this check off.\n\n${PATHS}`);
  });

  it("says that a missing test may be in results that were not read", () => {
    const files = [...outcomes, junitText("<broken", "b.xml")];
    expect(rendered(sc02({ AC1: [id("gone")] }, files)).section).toContain("Some JUnit results were not read");
    const passed = rendered(sc02({ AC1: [id("passes")] }, files)).section;
    expect(passed).toContain("⚠️ The test its criteria name passed in the JUnit results that were read.");
    // Every line but SC03's, which has a mark of its own.
    expect(passed.replace(PATHS, "")).not.toContain("✅");
    expect(passed).toContain("Some JUnit results were not read, so another run of these tests may have failed.");
  });

  it("says that a committed JUnit file does not count", () => {
    const report = sc02({ AC1: [id("passes")] }, outcomes, { extra: { repoFiles: ["AGENTS.md", "outcomes.xml"] } });
    expect(rendered(report).section).toContain(
      "1 JUnit file is committed to the repository, so a pass in it does not count: this run may not have written it.",
    );
  });

  it("lists 20 findings, or fewer to fit the comment, and counts the rest", () => {
    const report = sc02({ AC1: Array.from({ length: 30 }, (_, i) => `t${i}`) }, outcomes);
    const lines = (maxRows?: number) => rendered(report, maxRows).section.match(/\*\*SC02\*\*/g)?.length ?? 0;
    expect(lines()).toBe(20);
    expect(rendered(report).section).toContain("_…and 10 more findings (report.json lists at most 200)._");
    expect(lines(5)).toBe(5);
    // With nothing listed the message comes back, so the reason is never lost.
    expect(lines(0)).toBe(0);
    expect(rendered(report, 0).messages).toContain("TASK_CONTRACT_SC02");
  });

  it("keeps hostile ids inside their code span", () => {
    const hostile = ["a` <img src=x> `b", "x | y", "@octocat closes #1", "](http://evil.example)"];
    const report = sc02({ AC1: hostile }, outcomes);
    expect(found(report)).toHaveLength(4);
    const lines = rendered(report)
      .section.split("\n")
      .filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toMatch(/^- ⚠️ \*\*SC02\*\* `AC1` · `[^`]+`: not in the JUnit results$/);
  });
});

describe("the Flaky section's last line", () => {
  it("does not say that test results never change the verdict once SC02 read them", () => {
    const never = "_Test results never change the verdict: the test step fails the job for a failed test._";
    expect(rendered(sc02({ AC1: [id("fails")] }, outcomes)).markdown).not.toContain(never);
    expect(rendered(sc02({ AC1: [id("fails")] }, outcomes)).markdown).toContain(
      "_A failed test changes the verdict only when a criterion of the task contract names it (SC02)._",
    );
    expect(rendered(sc02({ AC1: [] }, outcomes)).markdown).toContain(never);
  });
});

describe("a report another build or a hand wrote", () => {
  it("shows none of the text it does not know", () => {
    const report = check(input());
    const spec = { source: "app", taskId: "T", counts: {}, signals: [] };
    const marked = "SEEDED";
    for (const extra of [
      { testResults: marked },
      { testResults: { checked: marked, reason: marked } },
      { testResults: { checked: false, reason: "constructor" } },
      { testResults: { checked: true, passed: marked, notPassed: 1 }, signals: [null, marked, { id: marked }] },
      {
        testResults: { checked: true, notPassed: 1 },
        signals: [{ id: "SC02", severity: "warn", criterion: marked, test: marked, result: "toString" }],
      },
      { testResults: { checked: true, notPassed: 1 }, signals: marked, signalsOmitted: marked },
    ]) {
      const { markdown } = rendered({ ...report, spec: { ...spec, ...extra } } as unknown as Report);
      expect(markdown).toContain("### 📋 Spec");
      expect(markdown).not.toContain(marked);
    }
  });
});
