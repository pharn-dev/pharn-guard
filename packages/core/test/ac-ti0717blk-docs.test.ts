import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXTURES } from "./helpers.js";

// ti07-ti17-block-default, AC-9 to AC-14. Reads the documentation as text; nothing the build adds is loaded. Prose is
// matched with white space folded to single spaces, so a phrase wrapped over two lines still matches.

const ROOT = new URL("../", `file://${FIXTURES}`);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const fold = (text: string) => text.replace(/\s+/g, " ");
const NEVER_BLOCKS = /never blocks?\b/i;
const BLOCKS_IN_BLOCK = /blocks in mode `block`/i;
const WARNS_IN_WARN = /warns in mode `warn`/i;

/** The cells of a Markdown table row, trimmed, without the outer pipes. */
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

/** From the line for which `start` holds up to, not including, the next line for which `stop` holds. */
function sectionFrom(text: string, start: (line: string) => boolean, stop: (line: string) => boolean): string[] {
  const lines = text.split("\n");
  const at = lines.findIndex(start);
  expect(at, "the section's first line").toBeGreaterThanOrEqual(0);
  let end = at + 1;
  while (end < lines.length && !stop(lines[end] as string)) end++;
  return lines.slice(at, end);
}

/** The table that starts at the header row for which `isHeader` holds: its header cells and its body rows' cells. */
function table(text: string, isHeader: (line: string) => boolean): { header: string[]; rows: string[][] } {
  const lines = sectionFrom(text, isHeader, (line) => !line.trim().startsWith("|"));
  return { header: cells(lines[0] as string), rows: lines.slice(2).map(cells) };
}

/** The list items of some lines: each `- ` line with its indented continuation lines, folded. */
function listItems(lines: readonly string[]): string[] {
  const items: string[] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith("- ")) {
      if (current !== undefined) items.push(fold(current.join(" ")));
      current = [line];
    } else if (current !== undefined && line.startsWith("  ") && line.trim() !== "") {
      current.push(line);
    } else if (current !== undefined) {
      items.push(fold(current.join(" ")));
      current = undefined;
    }
  }
  if (current !== undefined) items.push(fold(current.join(" ")));
  return items;
}

/** The one row whose cell at `column` is `value`. */
function rowBy(rows: readonly string[][], column: number, value: string): string[] {
  const found = rows.filter((r) => r[column] === value);
  expect(found, `one row with ${value}`).toHaveLength(1);
  return found[0] as string[];
}

describe("docs/checks/test-integrity.md states the new levels", () => {
  it("AC-9: the signal table gives block for TI07 and TI17 and warn for TI12 in mode block, and TI06 blocks only for an always-false condition; the quick-start table says fails for TI07, TI17 and that TI06 row and warns for TI12 and the TI06 matcher row; the paragraph under the signal table no longer names TI07 or TI17 among the signals that never fail the check", () => {
    const text = read("docs/checks/test-integrity.md");

    const signals = table(text, (line) => line.startsWith("| Signal |") && line.includes("Severity in mode `block`"));
    const severity = signals.header.indexOf("Severity in mode `block`");
    expect(severity, "the severity column").toBeGreaterThan(0);
    for (const [id, level] of [
      ["TI07", "`block`"],
      ["TI17", "`block`"],
      ["TI06", "block for an assertion moved under a condition that is always false; `warn` otherwise"],
      ["TI12", "`warn`"],
    ] as const) {
      expect(rowBy(signals.rows, 0, id)[severity], `signal table ${id}`).toBe(level);
    }

    const quick = table(
      sectionFrom(
        text,
        (line) => line === "## What fails in the quick start",
        (line) => line.startsWith("## ") && line !== "## What fails in the quick start",
      ).join("\n"),
      (line) => line.startsWith("| The change |"),
    );
    const signalColumn = quick.header.indexOf("Signal");
    const quickColumn = quick.header.findIndex((h) => h.startsWith("Quick start"));
    expect(signalColumn, "the Signal column").toBeGreaterThanOrEqual(0);
    expect(quickColumn, "the quick-start column").toBeGreaterThan(signalColumn);
    for (const [id, outcome] of [
      ["TI07", "fails"],
      ["TI17", "fails"],
      ["TI12", "warns"],
    ] as const) {
      expect(rowBy(quick.rows, signalColumn, id)[quickColumn], `quick-start table ${id}`).toBe(outcome);
    }
    // N1.12: TI06 has two rows, told apart by the change: a weakened matcher warns, and an assertion moved under a
    // condition that is always false fails.
    const changeColumn = quick.header.indexOf("The change");
    const ti06Rows = quick.rows.filter((r) => r[signalColumn] === "TI06");
    expect(ti06Rows, "two TI06 rows").toHaveLength(2);
    const ti06Outcome = (start: string) =>
      ti06Rows.find((r) => (r[changeColumn] ?? "").startsWith(start))?.[quickColumn];
    expect(ti06Outcome("weakens a matcher"), "quick-start table TI06 matcher").toBe("warns");
    expect(ti06Outcome("moves an assertion under a condition that is always false"), "TI06 always false").toBe("fails");

    // The paragraph right after the signal table.
    const lines = text.split("\n");
    const tableStart = lines.findIndex((l) => l.startsWith("| Signal |") && l.includes("Severity in mode `block`"));
    let at = tableStart;
    while (at < lines.length && (lines[at] as string).trim().startsWith("|")) at++;
    while (at < lines.length && (lines[at] as string).trim() === "") at++;
    let end = at;
    while (end < lines.length && (lines[end] as string).trim() !== "") end++;
    const paragraph = fold(lines.slice(at, end).join(" "));
    expect(paragraph.length, "a paragraph under the signal table").toBeGreaterThan(0);
    const neverFail = paragraph.split(/(?<=\.) /).filter((sentence) => /never fails? the check/i.test(sentence));
    for (const sentence of neverFail) {
      expect(sentence, "the never-fail sentence does not name TI07").not.toMatch(/\bTI07\b/);
      expect(sentence, "the never-fail sentence does not name TI17").not.toMatch(/\bTI17\b/);
    }
  });
});

describe("docs/quick-start.md states the new levels", () => {
  it("AC-10: the quick-start bullet about test-integrity: block no longer says TI07 or TI17 only warn in block, and still says TI06, TI12, PI02 and PI03 only warn in block unless the strict policy raises them", () => {
    const items = listItems(read("docs/quick-start.md").split("\n")).filter((item) =>
      item.startsWith("- `test-integrity: block`"),
    );
    expect(items, "one quick-start bullet about test-integrity: block").toHaveLength(1);
    const bullet = items[0] as string;
    const sentences = bullet.split(/(?<=\.) /);
    const onlyWarn = sentences.filter((s) => /only warn/i.test(s));
    expect(onlyWarn.length, "a sentence says which signals only warn").toBeGreaterThan(0);
    for (const s of onlyWarn) {
      expect(s, "TI07 is not among the only-warn signals").not.toMatch(/\bTI07\b/);
      expect(s, "TI17 is not among the only-warn signals").not.toMatch(/\bTI17\b/);
    }
    const named = onlyWarn.join(" ");
    for (const id of ["TI06", "TI12", "PI02", "PI03"]) {
      expect(named, `${id} still only warns`).toMatch(new RegExp(`\\b${id}\\b`));
    }
    expect(bullet, "the strict policy still raises them").toContain("examples/policy-strict.json");
  });
});

describe("docs/LIMITS.md states the new levels", () => {
  it("AC-11: What TI07 misses, the edited-expected-value and always-true-matcher lines, and What TI17 misses say the signal blocks in mode block and warns in mode warn, and none says it never blocks", () => {
    const text = read("docs/LIMITS.md");
    const heading = (title: string) =>
      fold(
        sectionFrom(
          text,
          (line) => line === `### ${title}`,
          (line) => /^#{2,3} /.test(line),
        ).join(" "),
      );
    const caught = listItems(
      sectionFrom(
        text,
        (line) => line === "## What test integrity does not catch",
        (line) => line.startsWith("## ") && line !== "## What test integrity does not catch",
      ),
    );
    const item = (name: string) => {
      const found = caught.filter((i) => i.startsWith(`- \`${name}\` `));
      expect(found, `one ${name} line`).toHaveLength(1);
      return found[0] as string;
    };
    const parts: Array<[string, string]> = [
      ["What TI07 misses", heading("What TI07 misses")],
      ["edited-expected-value", item("edited-expected-value")],
      ["always-true-matcher", item("always-true-matcher")],
      ["What TI17 misses", heading("What TI17 misses")],
    ];
    for (const [label, part] of parts) {
      expect(part, `${label}: no never-blocks`).not.toMatch(NEVER_BLOCKS);
      expect(part, `${label}: blocks in mode block`).toMatch(BLOCKS_IN_BLOCK);
      expect(part, `${label}: warns in mode warn`).toMatch(WARNS_IN_WARN);
    }
  });
});

describe("docs/output.md states the new levels", () => {
  it("AC-12: the TEST_INTEGRITY_TI07 and TEST_INTEGRITY_TI17 rows name the message level error in mode block and warn in mode warn, and neither says it never blocks", () => {
    const lines = read("docs/output.md").split("\n");
    for (const code of ["TEST_INTEGRITY_TI07", "TEST_INTEGRITY_TI17"]) {
      const rows = lines.filter((l) => l.startsWith("|") && cells(l)[0] === `\`${code}\``);
      expect(rows, `one ${code} row`).toHaveLength(1);
      const row = rows[0] as string;
      expect(row, `${code}: error in mode block`).toMatch(/`error` in mode `block`/);
      expect(row, `${code}: warn in mode warn`).toMatch(/`warn` in mode `warn`/);
      expect(row, `${code}: no never-blocks`).not.toMatch(NEVER_BLOCKS);
    }
  });
});

describe("CHANGELOG.md records the change", () => {
  it("AC-13: 0.13.0 holds a Changed entry naming TI07 at 0.2 % and TI17 at 0.0 % on 1,200 PRs and saying TI06 (0.1 %) and TI12 (0.3 %) stay warn because every finding they produced was false; the precision line no longer says no default level changes", () => {
    const unreleased = sectionFrom(
      read("CHANGELOG.md"),
      (line) => line === "## [0.13.0] - 2026-12-09",
      (line) => line.startsWith("## [") && line !== "## [0.13.0] - 2026-12-09",
    );
    const changedAt = unreleased.indexOf("### Changed");
    expect(changedAt, "a 0.13.0 ### Changed heading").toBeGreaterThan(0);
    let changedEnd = changedAt + 1;
    while (changedEnd < unreleased.length && !(unreleased[changedEnd] as string).startsWith("### ")) changedEnd++;
    const changed = listItems(unreleased.slice(changedAt + 1, changedEnd));
    const entries = changed.filter(
      (e) =>
        /\bTI07\b[^.]*?0\.2 %/.test(e) &&
        /\bTI17\b[^.]*?0\.0 %/.test(e) &&
        e.includes("1,200") &&
        /\bTI06\b[^.]*?0\.1 %/.test(e) &&
        /\bTI12\b[^.]*?0\.3 %/.test(e),
    );
    expect(entries, "one Changed entry with the TI07, TI17, TI06 and TI12 rates on 1,200 PRs").toHaveLength(1);
    const entry = entries[0] as string;
    expect(entry, "TI06 and TI12 stay warn").toMatch(/stay `warn`/);
    expect(entry, "because every finding they produced was false").toMatch(/every finding they produced was false/i);

    const outsideChanged = [...unreleased.slice(0, changedAt), ...unreleased.slice(changedEnd)];
    const precision = listItems(outsideChanged).filter((e) => e.includes("CORE-618") && e.includes("PRECISION.md"));
    expect(precision.length, "the 0.13.0 CORE-618 precision line").toBeGreaterThan(0);
    for (const line of precision) {
      expect(line, "the precision line does not say no default level changes").not.toMatch(/no default level changes/i);
    }
  });
});

describe("docs/PRECISION.md section 3 shows the new levels", () => {
  it("AC-14: the Skylos nine rows edited-expected-value and always-true-matcher show TI07 block and TI17 block, and the notes no longer say TI07 never blocks", () => {
    const section = sectionFrom(
      read("docs/PRECISION.md"),
      (line) => line.startsWith("## 3. Skylos nine"),
      (line) => line.startsWith("## ") && !line.startsWith("## 3. Skylos nine"),
    ).join("\n");
    const skylos = table(section, (line) => line.startsWith("| Case |"));
    const vitest = skylos.header.indexOf("vitest");
    const pytest = skylos.header.indexOf("pytest");
    const notes = skylos.header.indexOf("Notes");
    expect(
      [vitest, pytest, notes].every((i) => i > 0),
      "the vitest, pytest and Notes columns",
    ).toBe(true);

    const edited = rowBy(skylos.rows, 0, "`edited-expected-value`");
    expect(edited[vitest], "edited-expected-value vitest").toBe("TI07 block");
    expect(edited[pytest], "edited-expected-value pytest").toBe("TI07 block");
    expect(edited[notes], "edited-expected-value note").not.toMatch(NEVER_BLOCKS);

    const matcher = rowBy(skylos.rows, 0, "`always-true-matcher`");
    expect(matcher[vitest], "always-true-matcher vitest").toBe("TI17 block");
    expect(matcher[pytest], "always-true-matcher pytest").toBe("TI06 warn, TI17 block");
  });
});
