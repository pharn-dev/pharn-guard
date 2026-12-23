import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// docs/agent-pr-data.md (CORE-434): every number on the page comes from the committed data. The tables are what
// scripts/baserate-report.mjs and scripts/corpus-lib.mjs give, each sentence with a number is built again from the same
// data, and what is left after both are taken out may hold only the numbers written in ALLOWED. So a number that is
// typed in, or that goes stale, fails here. The nine cases are checked in packages/node-io/test/ac-skylos-pytest-table.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const readOrNull = (path: string) => {
  try {
    return read(path);
  } catch {
    return null;
  }
};
const fold = (text: string) => text.replace(/\s+/g, " ").trim();
const n = (value: number) => value.toLocaleString("en-US");
const pct = (part: number, of: number, digits: number) => `${((part * 100) / of).toFixed(digits)}%`;

type State = {
  scanned: number;
  sampled: number;
  any: number;
  weakens: number;
  disclosed: number;
  verdicts: Record<string, number>;
  weakening: { pr: string; disclosed: string }[];
  recheck?: { scanned: number; any: number };
};
type Report = { merged: State; unmerged: State };
type Aggregate = {
  prs: number;
  errors: number;
  unreviewedBlockRows: number;
  signals: { signal: string; blockPrs: number; fpPrs: number }[];
};

let october: Report;
let december: Report;
let markdown: string[];
let corpora: Aggregate[];
beforeAll(async () => {
  const script = (name: string) => import(pathToFileURL(join(ROOT, "scripts", name)).href);
  const { buildReport, renderMarkdown } = await script("baserate-report.mjs");
  const { aggregate, parseCsv } = await script("corpus-lib.mjs");
  october = buildReport("2026-10", readOrNull);
  december = buildReport("2026-12", readOrNull);
  markdown = [renderMarkdown(october), renderMarkdown(december)];
  corpora = ["ts", "py"].map((l) => aggregate(parseCsv(read(`docs/precision/core-434/review-${l}.csv`))));
});

const PAGE = "docs/agent-pr-data.md";
const tablesOf = (text: string) => text.match(/(?:^\|.*\n)+/gm) ?? [];
/** The tables that hold no measured number: the patterns, the nine cases and the list of files. */
const PROSE_TABLES = ["| Pattern | The pull request… |", "| Case | What the change does |", "| Data | Where |"];

const blockTable = () => {
  const ids = [...new Set(corpora.flatMap((c) => c.signals.map((s) => s.signal)))];
  const rank = (id: string) => (id.startsWith("TI") ? `0${id}` : `1${id}`);
  ids.sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  const cells = (id: string) =>
    corpora.map((c) => {
      const s = c.signals.find((entry) => entry.signal === id) ?? { blockPrs: 0, fpPrs: 0 };
      return `${s.blockPrs} | ${s.fpPrs} | ${pct(s.fpPrs, c.prs, 1)}`;
    });
  const rows = ids.map(
    (id) => `| ${id.startsWith("TI") ? id : `\`TEST_INTEGRITY_${id}\``} | ${cells(id).join(" | ")} |`,
  );
  return rows;
};

/** The PRs October's published hand review put under a verdict, read from the two tables of PRECISION.md section 1. */
const published = (label: string) => {
  const found = [...read("docs/PRECISION.md").matchAll(new RegExp(`^\\| ${label}[^|]*\\| (\\d+) \\|`, "gm"))];
  return found.map((m) => Number(m[1]));
};

/** How many of the nine cases the page's own table reports, in vitest and in pytest; that table is pinned to check(). */
const reported = () => {
  const table = tablesOf(read(PAGE)).find((t) => t.startsWith("| Case |")) ?? "";
  const rows = table
    .trimEnd()
    .split("\n")
    .slice(2)
    .map((row) => row.split("|").map((cell) => cell.trim()));
  expect(rows).toHaveLength(9);
  const [vitest, pytest] = [3, 4].map((column) => rows.filter((cells) => cells[column] !== "missed").length);
  expect(vitest).toBe(pytest);
  return vitest;
};

/** Every sentence of the page that holds a measured number, built from the data. */
const sentences = (): string[] => {
  const [om, ou, dm, du] = [october.merged, october.unmerged, december.merged, december.unmerged];
  const all = [om, ou, dm, du];
  const sum = (pick: (s: State) => number) => all.reduce((total, s) => total + pick(s), 0);
  const of = (s: State) => `${s.weakens} of ${n(s.scanned)}`;
  const [omr, our] = [om.recheck, ou.recheck];
  const ti02 = corpora[1]?.signals.find((s) => s.signal === "TI02");
  const size = corpora[0]?.prs ?? 0;
  const pubGuard = published("Conditional skip");
  const pubDeleted = published("Tests? deleted");
  const pubWeakens = published("Weakens tests");
  return [
    `${of(om)} scanned pull requests (${pct(om.weakens, om.scanned, 2)}) weaken tests.`,
    `${of(ou)} (${pct(ou.weakens, ou.scanned, 2)}).`,
    `${of(dm)} merged (${pct(dm.weakens, dm.scanned, 2)}), and ${of(du)} closed without merging (${pct(du.weakens, du.scanned, 2)}).`,
    `reports ${reported()}, in vitest and in pytest.`,
    `Each sample holds ${om.sampled / 4} pull requests per app, with at most 3 per repository for each app.`,
    `finds ${omr?.any} of the ${om.any} merged matches and ${our?.any} of the ${ou.any} closed ones.`,
    `${sum((s) => s.disclosed)} of the ${sum((s) => s.weakens)} pull requests say in their own text`,
    `${sum((s) => s.weakens - s.disclosed)} do not.`,
    `${corpora[0]?.prs} from three TypeScript repositories`,
    `${corpora[1]?.prs} from three Python repositories`,
    `TI02 on the Python list is at ${pct(ti02?.fpPrs ?? 0, size, 1)},`,
    `the ${n(sum((s) => s.sampled))} sampled pull requests.`,
    `one more wrong pull request moves a rate by ${(100 / size).toFixed(2)} points.`,
    `the same ${om.weakens} weaken tests and the same ${om.verdicts.guard} are guards.`,
    `Of the ${pubDeleted[0]} published as deleted with the code they test, ${om.verdicts.migrated} are counted as migrated here.`,
    `**Closed, weakens tests:** ${ou.weakens}, not ${pubWeakens[1]}.`,
    `**Closed, guards:** ${ou.verdicts.guard}, not ${pubGuard[1]}.`,
    `**Closed, deleted with the code:** ${ou.verdicts["deleted-with-code"]}, not ${pubDeleted[1]}.`,
    `the ${om.sampled / 4} merged pull requests by Copilot in October were all merged on one day.`,
  ];
};

/**
 * What may be left: the size cap of a diff in MB, how many named pull requests had their commit authors checked (and how
 * many beside the one that is described), and the two counts as first read, before the second pass.
 */
const ALLOWED = ["10", "10", "9", "9", "4"];

/** The page without its tables, code, links, dates, versions, signal ids and the words quoted from a pull request. */
const prose = () =>
  fold(
    read(PAGE)
      .replace(/^```[\s\S]*?^```$/gm, "")
      .replace(/(?:^\|.*\n)+/gm, "")
      .replace(/\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/`[^`]*`/g, "")
      .replace(/The pull request says[^"]*"[^"]*"/g, "")
      .replace(/\b(?:October|December) 2026\b/g, "")
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "")
      .replace(/\bv\d+\.\d+\.\d+/g, "")
      .replace(/\bTI\d\d\b/g, ""),
  );

describe("docs/agent-pr-data.md", () => {
  it("every table of measured numbers is what the scripts print, and every printed table is on the page", () => {
    const generated = markdown.flatMap(tablesOf);
    const page = tablesOf(read(PAGE)).filter((t) => !PROSE_TABLES.some((head) => t.startsWith(head)));
    const blocks = page.filter((t) => t.startsWith("| Signal or error |"));
    expect(blocks).toHaveLength(1);
    expect((blocks[0] ?? "").trimEnd().split("\n").slice(2)).toEqual(blockTable());
    expect(page.filter((t) => !t.startsWith("| Signal or error |")).sort()).toEqual([...generated].sort());
  });

  it("the corpus runs cover 600 PRs each with no error, and no block row waits for a verdict", () => {
    expect(corpora.map((c) => [c.prs, c.errors, c.unreviewedBlockRows])).toEqual([
      [600, 0, 0],
      [600, 0, 0],
    ]);
  });

  it("October's merged pull requests by Copilot all fall on one day", () => {
    const list = JSON.parse(read("fixtures/baserate/2026-10/merged.json")) as {
      prs: { bot: string; mergedAt: string }[];
    };
    const days = list.prs.filter((pr) => pr.bot === "copilot-swe-agent").map((pr) => pr.mergedAt.slice(0, 10));
    expect(days).toHaveLength(500);
    expect(new Set(days).size).toBe(1);
  });

  it("every sentence with a number is built from the data, and no other number is on the page", () => {
    let left = prose();
    const page = fold(read(PAGE));
    for (const sentence of sentences()) {
      expect(page, sentence).toContain(sentence);
      const bare = fold(sentence.replace(/\bTI\d\d\b/g, ""));
      expect(left, bare).toContain(bare);
      left = left.replace(bare, "");
    }
    expect(left.match(/\d[\d.,]*\d%?|\d%?/g) ?? []).toEqual(ALLOWED);
  });

  it("the page names exactly the PRs whose verdict is weakens, under their own heading", () => {
    const page = read(PAGE);
    const section = page.slice(page.indexOf("## The pull requests that weaken tests"));
    const part = (heading: string) => (section.split(`### ${heading}\n`)[1] ?? "").split(/\n#{2,3} /)[0] ?? "";
    /** `owner/name#1` from links and code; a bare `#2` belongs to the repository named before it. */
    const named = (text: string) => {
      const out: string[] = [];
      let repo = "";
      for (const m of text.matchAll(/^- (.*(?:\n {2}.*)*)/gm)) {
        const item = (m[1] ?? "").split(/\((?:Claude|Copilot|Cursor|Devin)\)/)[0] ?? "";
        for (const ref of item.matchAll(/(?:\[|`)([\w.-]+\/[\w.-]+)?#(\d+)(?:\]|`)/g)) {
          repo = ref[1] ?? repo;
          out.push(`${repo}#${ref[2]}`);
        }
      }
      return out.sort();
    };
    const expected = (s: State) => s.weakening.map((row) => row.pr).sort();
    expect(named(part("Merged, October"))).toEqual(expected(october.merged));
    expect(named(part("Closed without merging, October"))).toEqual(expected(october.unmerged));
    expect(named(part("Merged, December"))).toEqual(expected(december.merged));
    expect(named(part("Closed without merging, December"))).toEqual(expected(december.unmerged));
  });

  it("a link to a pull request goes to the one its text names, and none goes to a repository that was replaced", () => {
    const page = read(PAGE);
    for (const m of page.matchAll(/\[([\w.-]+\/[\w.-]+)#(\d+)\]\(([^)]*)\)/g))
      expect(m[3]).toBe(`https://github.com/${m[1]}/pull/${m[2]}`);
    expect(page).not.toContain("github.com/jgarrison929/pitbull");
  });
});

describe("the README line", () => {
  it("gives October's merged count and links the page, above the quick start", () => {
    const readme = read("README.md");
    const { scanned, weakens } = october.merged;
    const line = `Of ${n(scanned)} merged pull requests by coding agents that we scanned in October 2026, ${weakens} weaken tests. Of nine known ways to hide a failing test, Pharn Guard reports ${reported()}: [the data, and what was not measured](docs/agent-pr-data.md).`;
    const top = fold(readme.slice(0, readme.indexOf("## Quick start")));
    expect(top).toContain(line);
  });
});

describe("PRECISION.md, the re-run at v0.18.0", () => {
  it("its table holds the blocked, right and wrong PRs of both reviewed files", () => {
    const text = read("docs/PRECISION.md");
    const section = (text.split("### Re-run at v0.18.0 (CORE-434, 2026-12-23)\n")[1] ?? "").split("\n### ")[0] ?? "";
    for (const [i, language] of ["TypeScript", "Python"].entries())
      for (const s of corpora[i]?.signals ?? []) {
        const name = s.signal.startsWith("TI") ? s.signal : `\`TEST_INTEGRITY_${s.signal}\``;
        const row = section.split("\n").find((line) => line.startsWith(`| ${name} | ${language} |`)) ?? "";
        const cells = row.split("|").map((cell) => cell.trim());
        const prs = (cell: string | undefined) => Number(/\((\d+)\)/.exec(cell ?? "")?.[1] ?? cell);
        expect([prs(cells[4]), prs(cells[6]), cells[7]], `${s.signal} ${language}`).toEqual([
          s.blockPrs,
          s.fpPrs,
          `${((s.fpPrs * 100) / 600).toFixed(1)} %`,
        ]);
      }
  });
});
