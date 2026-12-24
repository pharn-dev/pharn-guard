import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// `scripts/baserate-report.mjs` (CORE-434): the counts behind docs/agent-pr-data.md, and every way the committed files
// can stop agreeing with each other. The committed data runs through the real command; each error case changes one of
// the October files in memory, so no broken copy of the data is written anywhere.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = join(ROOT, "scripts/baserate-report.mjs");

type Read = (path: string) => string | null;
type Io = { read?: Read; out: { write: (text: string) => unknown }; err: { write: (text: string) => unknown } };
let main: (argv: string[], io: Io) => number;
beforeAll(async () => {
  ({ main } = (await import(pathToFileURL(SCRIPT).href)) as { main: typeof main });
});

const LIST = "fixtures/baserate/2026-10/merged.json";
const SUMMARY = "fixtures/baserate/2026-10/merged.summary.json";
const UNREAD = "fixtures/baserate/2026-10/merged.unread.csv";
const OPENED = "fixtures/baserate/2026-10/merged.opened.csv";
const RECHECK = "fixtures/baserate/2026-10/merged.recheck.json";
const RECHECK_UNREAD = "fixtures/baserate/2026-10/merged.recheck.unread.csv";
const FIRST = "docs/precision/baserate/2026-10/merged.first.csv";
const REVIEW = "docs/precision/baserate/2026-10/merged.csv";

const committed: Read = (path) => {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return null;
  }
};

/** Runs main over the October data with one file changed (`null` removes it). */
const runWith = (path: string, change: (text: string) => string | null) => {
  const out: string[] = [];
  const err: string[] = [];
  const read: Read = (asked) => {
    const text = committed(asked);
    if (asked !== path || text === null) return text;
    const changed = change(text);
    expect(changed, "the case changes the file").not.toBe(text);
    return changed;
  };
  const status = main(["2026-10"], {
    read,
    out: { write: (text) => out.push(text) },
    err: { write: (text) => err.push(text) },
  });
  return { status, out: out.join(""), err: err.join("") };
};

/** Changes the cells of the first data row that `pick` accepts; the October notes hold no quoted cell before the note. */
const editRow = (pick: (cells: string[]) => boolean, edit: (cells: string[]) => string[]) => (text: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((line, i) => i > 0 && line !== "" && pick(line.split(",")));
  expect(at).toBeGreaterThan(0);
  lines[at] = edit((lines[at] as string).split(",")).join(",");
  return lines.join("\n");
};
const set = (index: number, value: string) => (cells: string[]) => cells.map((cell, i) => (i === index ? value : cell));
const isWeakens = (cells: string[]) => cells[7] === "weakens";
const isGuard = (cells: string[]) => cells[7] === "guard";

/** Without the last line. */
const dropLast = (text: string) => text.replace(/[^\n]*\n$/, "");
/** The last count of this name in a summary, which is the last app's, one higher. */
const bumpLast = (name: string) => (text: string) => {
  const summary = JSON.parse(text) as { byBot: Record<string, Record<string, number>> };
  const last = Object.values(summary.byBot).at(-1) as Record<string, number>;
  last[name] = (last[name] ?? 0) + 1;
  return JSON.stringify(summary);
};

describe("baserate-report on the committed data", () => {
  it.each(["2026-10", "2026-12"])("%s: exits 0, and every matched PR has a verdict", (period) => {
    const res = spawnSync(process.execPath, [SCRIPT, period, "--format", "json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout) as Record<
      "merged" | "unmerged",
      { any: number; weakens: number; unreviewed: number; scanned: number; skipped: number; verdicts: object }
    >;
    for (const state of ["merged", "unmerged"] as const) {
      const s = report[state];
      expect(s.unreviewed).toBe(0);
      expect(s.scanned + s.skipped).toBe(2000);
      expect(Object.values(s.verdicts).reduce((a: number, b: number) => a + b, 0)).toBe(s.any);
    }
  });

  it("October: the counts published from the first reading", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "2026-10", "--format", "json"], { encoding: "utf8" });
    const report = JSON.parse(res.stdout);
    expect(report.merged).toMatchObject({ scanned: 1966, skipped: 34, any: 25, repositories: 1099 });
    expect(report.unmerged).toMatchObject({ scanned: 1786, skipped: 214, any: 35, repositories: 1247 });
  });
});

describe("baserate-report on data that does not agree", () => {
  it("a row without a verdict exits 1 and is counted", () => {
    const res = runWith(
      REVIEW,
      editRow(isGuard, (cells) => [...cells.slice(0, 7), "", "", ""]),
    );
    expect(res.status).toBe(1);
    expect(res.err).toContain("1 row(s) have no verdict");
  });

  const cases: [string, string, (text: string) => string | null, string][] = [
    ["a bad header", REVIEW, (t) => t.replace("bot,repo", "app,repo"), "header must be exactly"],
    ["an unknown verdict", REVIEW, editRow(isGuard, set(7, "fine")), "unknown verdict"],
    ["a verdict that is an Object key", REVIEW, editRow(isGuard, set(7, "toString")), "unknown verdict"],
    ["a weakens row without disclosed", REVIEW, editRow(isWeakens, set(8, "")), "disclosed is"],
    ["disclosed on another row", REVIEW, editRow(isGuard, set(8, "yes")), "disclosed is"],
    ["a verdict without a note", REVIEW, editRow(isGuard, (c) => [...c.slice(0, 9), ""]), "no note"],
    ["a cell that is not a number", REVIEW, editRow(isGuard, set(4, "x")), "TI03 is not a number"],
    [
      "a row with no finding",
      REVIEW,
      editRow(isGuard, (c) => [...c.slice(0, 3), "0", "0", "0", "0", ...c.slice(7)]),
      "no finding",
    ],
    ["a missing cell", REVIEW, editRow(isGuard, (c) => c.slice(0, 9)), "9 fields"],
    ["a PR given twice", REVIEW, (t) => `${t}${t.split("\n")[1]}\n`, "given twice"],
    ["a PR not in the list", REVIEW, editRow(isGuard, set(2, "999999")), "not in the list"],
    ["a PR under another app", REVIEW, editRow((c) => c[0] === "claude", set(0, "cursor")), "not in the list"],
    ["a matched PR without a row", REVIEW, (t) => t.replace(/\n[^\n]+\n$/, "\n"), "in the summary"],
    [
      "a summary with other counts",
      SUMMARY,
      // One PR moved from an app to the next, so the summary's own sums still add up.
      (t) => t.replace('"TI03": 6', '"TI03": 5').replace('"TI03": 7', '"TI03": 8'),
      "in the summary",
    ],
    ["a signal whose apps are off", SUMMARY, (t) => t.replace('"TI03": 6', '"TI03": 5'), "the apps' TI03"],
    ["a summary of another date", SUMMARY, (t) => t.replace("2026-10-23", "2026-10-22"), "another list"],
    ["a summary that does not add up", SUMMARY, (t) => t.replace('"skipped": 34', '"skipped": 33'), "do not add up"],
    [
      "an app's scanned count that is off",
      SUMMARY,
      (t) => t.replace('"scanned": 497', '"scanned": 496'),
      "the apps' scanned",
    ],
    ["an app's language count that is off", SUMMARY, bumpLast("noTestLanguage"), "the apps' noTestLanguage"],
    ["reasons that are off", SUMMARY, (t) => t.replace('"unknown": 34', '"unknown": 33'), "skippedBy does not add up"],
    ["entries that were dropped", SUMMARY, (t) => t.replace('"invalid": 0', '"invalid": 1'), "the whole list"],
    ["an unread PR without a row", UNREAD, dropLast, "the unknown rows"],
    ["an unread PR of another list", UNREAD, (t) => `${dropLast(t)}octo/widgets,7,unknown\n`, "not in the list"],
    ["an unknown reason", UNREAD, (t) => t.replace(/,unknown\n$/, ",lost\n"), "the unknown rows"],
    ["an unread PR given twice", UNREAD, (t) => `${t}${t.split("\n")[1]}\n`, "given twice"],
    ["a PR without its opening time", OPENED, dropLast, "the PRs of the list"],
    ["an opening time that is none", OPENED, (t) => t.replace(/,[^,\n]*\n$/, ",soon\n"), "no opening time"],
    ["a PR without its first verdict", FIRST, dropLast, "the PRs of the review"],
    ["a first verdict that is none", FIRST, (t) => t.replace(/,[^,\n]*\n$/, ",fine\n"), "unknown verdict"],
    [
      "a second scan whose reasons are off",
      RECHECK,
      (t) => t.replace('"gone": 151', '"gone": 150'),
      "recheck: skippedBy",
    ],
    [
      "a second scan whose total is off",
      RECHECK,
      (t) => t.replace('"scanned": 1818', '"scanned": 1817'),
      "recheck: scanned",
    ],
    ["a second scan whose apps are off", RECHECK, bumpLast("any"), "recheck: the apps' any"],
    ["a second scan of another list", RECHECK, (t) => t.replace("2026-10-23", "2026-10-22"), "recheck: it is of"],
    ["a second scan without its unread rows", RECHECK_UNREAD, () => null, "no such file"],
    ["a second scan with an unread row missing", RECHECK_UNREAD, dropLast, "recheck: the"],
    [
      "a list of the other state",
      LIST,
      (t) => JSON.stringify({ ...JSON.parse(t), state: "unmerged" }),
      "not a merged one",
    ],
    ["a list that is not there", LIST, () => null, "no such file"],
    ["a list that is not JSON", LIST, (t) => t.slice(1), "2026-10 merged"],
  ];
  it.each(cases)("%s exits 2 with nothing printed", (_name, path, change, message) => {
    const res = runWith(path, change);
    expect(res.err).toContain(message);
    expect(res.status).toBe(2);
    expect(res.out).toBe("");
  });

  it.each([
    [[]],
    [["2026"]],
    [["2026-10", "x"]],
    [["2026-10", "--format"]],
    [["2026-10", "--format", "csv"]],
    [["--x"]],
  ])("usage error %j exits 2", (argv) => {
    const err: string[] = [];
    const io = { out: { write: () => undefined }, err: { write: (text: string) => err.push(text) } };
    expect(main(argv, io)).toBe(2);
    expect(err.join("")).toContain("usage:");
  });
});
