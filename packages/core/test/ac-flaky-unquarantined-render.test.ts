import { describe, expect, it } from "vitest";
import type { Report } from "../src/index.js";

// flaky-unquarantined-failures (CORE-419), AC-2: the Flaky section lists the failed tests in one collapsed
// block after its counts line: at most 20 ids, each one inert code span on its own line, then how many
// more there are. The reports are check() reports whose flaky object is replaced by a hand-built one.

const FAILING = '<testsuite><testcase classname="x" name="y"><failure/></testcase></testsuite>';

async function baseReport(): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const { parseJunitSources } = await import("../src/index.js");
  return check({
    version: "0.8.0",
    coverage: { text: "SF:src/a.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { parsed: [{ path: "src/a.ts", oldPath: "src/a.ts", status: "modified", addedLines: [1] }] },
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    junit: parseJunitSources({ files: [{ path: "reports/a.xml", text: FAILING }] }),
  });
}

/** A report whose flaky object lists `ids` as failed (the key is set as the built type will allow). */
function withUnquarantined(report: Report, ids: string[]): Report {
  const flaky = {
    uploaded: false,
    testCount: ids.length + 10,
    failed: ids.length,
    quarantined: [],
    quarantinedFailures: 0,
    unquarantinedFailures: ids.length,
    unquarantined: ids,
  };
  return { ...report, flaky } as unknown as Report;
}

/** The lines of the Flaky section: from its heading up to the next heading or the end. */
function flakySection(md: string): string[] {
  const start = md.indexOf("### 🧫 Flaky");
  expect(start, "the markdown has a Flaky section").toBeGreaterThanOrEqual(0);
  const next = md.indexOf("\n### ", start + 1);
  return md.slice(start, next === -1 ? md.length : next).split("\n");
}

/** The summary line's index and the lines of the block up to its closing tag, blank lines left out. */
function failedBlock(section: string[]) {
  const summaries = section.flatMap((line, i) => (line.includes("failed tests</summary>") ? [i] : []));
  expect(summaries, "exactly one block").toHaveLength(1);
  const at = summaries[0] as number;
  const end = section.indexOf("</details>", at);
  expect(end, "the block is closed").toBeGreaterThan(at);
  return { at, summary: section[at], body: section.slice(at + 1, end).filter((line) => line !== "") };
}

const SPECIAL = ["a.mod::renders <img src=x>", "b.mod::a`tick", "c.mod::pipe|here", "d.mod::line\nbreak"];
const PLAIN = Array.from({ length: 21 }, (_, i) => `e.mod::t${String(i + 5).padStart(2, "0")}`);

describe("the failed tests of the Flaky section", () => {
  it("AC-2: lists the first 20 ids as inert code spans after the counts line, then says how many more there are", async () => {
    const { renderMarkdown } = await import("../src/index.js");
    const base = await baseReport();

    const ids = [...SPECIAL, ...PLAIN];
    expect(ids).toHaveLength(25);
    const md = renderMarkdown(withUnquarantined(base, ids));
    const section = flakySection(md);
    const counts = section.findIndex((line, i) => i > 0 && line !== "");
    const block = failedBlock(section);
    expect(block.at, "the block comes after the counts line").toBeGreaterThan(counts);
    expect(block.summary).toBe("<details><summary>25 failed tests</summary>");
    expect(block.body).toHaveLength(21);
    expect(block.body.slice(0, 3)).toEqual([
      "- `a.mod::renders <img src=x>`",
      "- `b.mod::a'tick`",
      "- `c.mod::pipe\\|here`",
    ]);
    // The line break is replaced, so the id stays one span on one line.
    expect(block.body[3]).toMatch(/^- `d\.mod::line[^`\n]+break`$/u);
    expect(block.body.slice(4, 20)).toEqual(PLAIN.slice(0, 16).map((id) => `- \`${id}\``));
    for (const line of block.body.slice(0, 20)) expect(line.split("`"), line).toHaveLength(3);
    expect(block.body[20]).toBe("- _…and 5 more not shown; report.json lists them._");
    expect(md).not.toContain(PLAIN[16]);
    // The HTML stands only inside the span.
    expect(md.split("<img src=x>")).toHaveLength(2);

    const few = renderMarkdown(withUnquarantined(base, ["x.one::a", "x.two::b", "x.three::c"]));
    expect(flakySection(few).join("\n")).toContain(
      [
        "<details><summary>3 failed tests</summary>",
        "",
        "- `x.one::a`",
        "- `x.two::b`",
        "- `x.three::c`",
        "",
        "</details>",
      ].join("\n"),
    );
    expect(few).not.toContain("more not shown");
  });

  it("says so when the report lists fewer failed tests than there were failures", async () => {
    const { renderMarkdown } = await import("../src/index.js");
    // The report keeps 200 ids of the 250 failures.
    const listed = withUnquarantined(
      await baseReport(),
      Array.from({ length: 200 }, (_, i) => `a.mod::t${i}`),
    );
    const report = { ...listed, flaky: { ...listed.flaky, failed: 250, unquarantinedFailures: 250 } } as Report;
    const section = flakySection(renderMarkdown(report)).join("\n");
    expect(section).toContain("<details><summary>200 failed tests listed, of 250 failures</summary>");
  });
});
