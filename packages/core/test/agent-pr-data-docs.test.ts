import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// docs/agent-pr-data.md (CORE-434) and the parts of docs/PRECISION.md and README.md that state the same data.
//
// What is recounted here from the committed files: every table, under its own heading, and every sentence written as a
// template in `sentences()`. What is only pinned, because no committed file gives it: the named pull requests with their
// quotes, the release commit, and the numbers, number words and signal ids left in the prose (LEFT_*). A pinned value
// was read by hand once; the test stops it from changing unnoticed and does not show that it is true. Prose without a
// number, a number word or a signal id is not checked. The nine cases are held by
// packages/node-io/test/ac-skylos-pytest-table.test.ts, which runs check().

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

type App = { app: string; sampled: number; scanned: number; weakens: number; openedByPrevious: number | null };
type State = {
  scanned: number;
  sampled: number;
  noTestLanguage: number;
  any: number;
  weakens: number;
  disclosed: number;
  firstWeakens: number;
  changed: string[];
  verdicts: Record<string, number>;
  weakening: { bot: string; pr: string; disclosed: string }[];
  apps: App[];
  from: string;
  to: string;
  skipped: number;
  recheck: { any: number; skipped: number; firstUnread: Record<string, number>; weakeningNotRead: string[] };
};
type Report = { merged: State; unmerged: State };
type Blocks = {
  prs: number;
  blocked: number;
  withWrongBlock: number;
  onlyWrongBlocks: number;
  unreviewed: number;
  signals: { signal: string; blocked: number; wrong: number }[];
};
type Row = Record<"repo" | "pr" | "signal" | "severity" | "verdict", string>;

let october: Report;
let december: Report;
let printed: { october: string[]; december: string[]; blocks: string[] };
let blocks: { TypeScript: Blocks; Python: Blocks };
let blockRows: { TypeScript: Row[]; Python: Row[] };

const tablesOf = (text: string) => (text.match(/(?:^\|.*\n)+/gm) ?? []).map((table) => table.trimEnd());

beforeAll(async () => {
  const script = (name: string) => import(pathToFileURL(join(ROOT, "scripts", name)).href);
  const { buildReport, renderMarkdown } = await script("baserate-report.mjs");
  const { countBlocks, renderMarkdown: renderBlocks } = await script("corpus-blocks.mjs");
  const { parseCsv } = await script("corpus-lib.mjs");
  october = buildReport("2026-10", readOrNull);
  december = buildReport("2026-12", readOrNull);
  blockRows = {
    TypeScript: parseCsv(read("docs/precision/core-434/review-ts.csv")),
    Python: parseCsv(read("docs/precision/core-434/review-py.csv")),
  };
  blocks = { TypeScript: countBlocks(blockRows.TypeScript), Python: countBlocks(blockRows.Python) };
  printed = {
    october: tablesOf(renderMarkdown(october)),
    december: tablesOf(renderMarkdown(december)),
    blocks: tablesOf(renderBlocks(blocks)),
  };
});

const PAGE = "docs/agent-pr-data.md";

/** The text under a heading, up to the next heading of the same or a higher level. */
function section(path: string, heading: string): string {
  const lines = read(path).split("\n");
  const at = lines.indexOf(heading);
  expect(at, `${path}: ${heading}`).toBeGreaterThanOrEqual(0);
  expect(lines.lastIndexOf(heading), `${path}: ${heading} once`).toBe(at);
  const level = heading.indexOf(" ");
  const next = lines.findIndex((line, i) => i > at && /^#+ /.test(line) && line.indexOf(" ") <= level);
  return lines.slice(at + 1, next === -1 ? undefined : next).join("\n");
}

/** Each table of a section with the line of text right above it. */
const labelled = (text: string) =>
  [...text.matchAll(/(?:^|\n)([^\n|]*)\n?\n((?:\|.*(?:\n|$))+)/g)].map((m) => ({
    above: (m[1] ?? "").trim(),
    table: (m[2] ?? "").trimEnd(),
  }));

/** How many of the nine cases the page's own table reports, in vitest and in pytest; that table is pinned to check(). */
const reported = () => {
  const table = tablesOf(section(PAGE, "## Nine ways to hide a failing test"))[0] ?? "";
  const rows = table
    .split("\n")
    .slice(2)
    .map((row) => row.split("|").map((cell) => cell.trim()));
  expect(rows).toHaveLength(9);
  const [vitest, pytest] = [3, 4].map((column) => rows.filter((cells) => cells[column] !== "missed").length);
  expect(vitest).toBe(pytest);
  return vitest;
};

/** The counts of October's published review, read from the two verdict tables of PRECISION.md section 1. */
const published = (label: string) => {
  const found = [...read("docs/PRECISION.md").matchAll(new RegExp(`^\\| ${label}[^|]*\\| (\\d+) \\|`, "gm"))];
  expect(found, label).toHaveLength(2);
  return found.map((m) => Number(m[1]));
};

const app = (s: State, name: string) => s.apps.find((entry) => entry.app === name) as App;
const COPILOT = "copilot-swe-agent";
const WORDS = ["none", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** Every sentence of the page that states a count of the data, built from the data. */
const sentences = (): string[] => {
  const [om, ou, dm, du] = [october.merged, october.unmerged, december.merged, december.unmerged];
  const all = [om, ou, dm, du];
  const sum = (pick: (s: State) => number) => all.reduce((total, s) => total + pick(s), 0);
  const of = (s: State) => `${s.weakens} of ${n(s.scanned)}`;
  const { TypeScript: ts, Python: py } = blocks;
  const both = (pick: (b: Blocks) => number) => pick(ts) + pick(py);
  const ti02 = py.signals.find((s) => s.signal === "TI02")?.wrong ?? 0;
  const guard = published("Conditional skip");
  const deleted = published("Tests? deleted");
  const weakens = published("Weakens tests");
  const without = (s: State) => s.scanned - app(s, COPILOT).scanned;
  expect([du.weakens, app(dm, COPILOT).weakens, app(du, COPILOT).weakens]).toEqual([0, 0, 0]);
  const gone = [...om.recheck.weakeningNotRead, ...ou.recheck.weakeningNotRead];
  const single = ["TI03", "TI10", "TI17"].map((id) =>
    [ts, py].flatMap((b) => b.signals.filter((s) => s.signal === id)),
  );
  expect(single.map((found) => found.map((s) => [s.blocked, s.wrong]))).toEqual([[[1, 1]], [[1, 1]], [[1, 1]]]);
  return [
    `- **Merged, October 2026:** at least ${of(om)} scanned pull requests (${pct(om.weakens, om.scanned, 2)}) weaken tests.`,
    `- **Closed without merging, October 2026:** at least ${of(ou)} (${pct(ou.weakens, ou.scanned, 2)}).`,
    `- **December 2026:** at least ${of(dm)} merged (${pct(dm.weakens, dm.scanned, 2)}), and none found in ${n(du.scanned)} closed without merging.`,
    `- **Blocked wrongly:** over ${n(both((b) => b.prs))} merged pull requests of six repositories, Pharn Guard v0.18.0 blocked ${both((b) => b.blocked)}. At least one block was wrong on ${both((b) => b.withWrongBlock)} of them, and every block was wrong on ${both((b) => b.onlyWrongBlocks)}.`,
    `- **Nine known ways to hide a failing test:** Pharn Guard v0.18.0 reports ${reported()}, in vitest and in pytest.`,
    `Each sample holds ${app(om, "claude").sampled} pull requests per app, with at most 3 per repository for each app.`,
    "TI01, TI03 and TI04 read only JavaScript, TypeScript, Python and Go files.",
    `For Copilot the two samples are not comparable. In its December lists, ${app(dm, COPILOT).openedByPrevious} of ${app(dm, COPILOT).sampled} merged and ${app(du, COPILOT).openedByPrevious} of ${app(du, COPILOT).sampled} closed pull requests were opened before the October lists ended.`,
    `Without Copilot, December is at least ${dm.weakens} of ${n(without(dm))} merged (${pct(dm.weakens, without(dm), 2)}) and none found in ${n(without(du))} closed without merging.`,
    `finds ${om.recheck.any} of the ${om.any} merged matches and ${ou.recheck.any} of the ${ou.any} closed ones.`,
    `${(WORDS[gone.length] ?? "").replace(/^f/, "F")} of the October pull requests that weaken tests are among those it cannot read:`,
    `so two of the ${WORDS[ou.weakens]} are the same change.`,
    `${sum((s) => s.disclosed)} of the ${sum((s) => s.weakens)} pull requests say in their title or description that tests are removed, skipped or replaced. ${sum((s) => s.weakens - s.disclosed)} do not. In one of those ${sum((s) => s.weakens - s.disclosed)}, a commit subject says it.`,
    `merged pull requests: ${ts.prs} from three TypeScript repositories (`,
    `and ${py.prs} from three Python repositories (`,
    `Of the ${both((b) => b.blocked)} that were, ${both((b) => b.withWrongBlock)} had at least one wrong block and ${both((b) => b.onlyWrongBlocks)} had only wrong ones,`,
    "Signals that can block and blocked nothing on either list have no row: TI04, TI05, TI06, TI09, TI12 and TI14.",
    "TI12 and the weaker-matcher case of TI06 only warn by default. TI08 and TI16 never block, and TI15 is no longer emitted.",
    `TI02 on the Python list is at ${pct(ti02, py.prs, 1)}, which is the limit`,
    "It does not show that it is right: TI03, TI10 and TI17 each blocked one pull request and were wrong.",
    `the ${n(sum((s) => s.sampled))} sampled pull requests.`,
    `the ${app(om, COPILOT).sampled} merged pull requests by Copilot in October were all merged on one day.`,
    `one more wrong pull request moves a rate by ${(100 / ts.prs).toFixed(2)} points.`,
    `It changed ${sum((s) => s.changed.length)} of the ${sum((s) => s.any)} verdicts.`,
    `- **Merged:** the same ${om.weakens} weaken tests and the same ${om.verdicts.guard} are guards. Of the ${deleted[0]} published as deleted with the code they test, ${om.verdicts.migrated} are counted as migrated here.`,
    `- **Closed, weakens tests:** ${ou.weakens}, not ${weakens[1]}.`,
    `- **Closed, guards:** ${ou.verdicts.guard}, not ${guard[1]}.`,
    `- **Closed, deleted with the code:** ${ou.verdicts["deleted-with-code"]}, not ${deleted[1]}.`,
    `moved to "None of these":`,
  ];
};

/**
 * What the prose holds beside those sentences, in order. No committed file gives these: the size cap of a diff in MB,
 * how many named pull requests had their commits read on GitHub, and what the first reader was given.
 */
const LEFT_NUMBERS = ["10", "10", "9", "5,000", "120", "150", "12"];
const LEFT_WORDS = [
  "four patterns",
  "four coding-agent",
  "five test",
  "four patterns",
  "four signals",
  "one verdict",
  "one pattern",
  "one diff",
  "three of",
  "four marked",
  "one sentence",
  "one that",
  "one, the",
  "two test",
  "one much",
  "four of",
  "one, whose",
  "two rows",
  "nine ways",
  "nine cases",
  "two fixed",
  "two rows",
  "one of",
  "four apps",
  "four patterns",
  "one case",
  "one short",
  "one deleted",
  "two of",
  "three repositories",
  "two readings",
  "one the",
  "three of",
  "four deleted",
  "two test",
  "three and",
  "one request",
  "four patterns",
];
const LEFT_SIGNALS: string[] = [];

/** The page without its tables, code, links, dates, version and the words quoted from a pull request. */
const prose = () =>
  fold(
    read(PAGE)
      .replace(/^```[\s\S]*?^```$/gm, "")
      .replace(/(?:^\|.*\n)+/gm, "")
      .replace(/^#+ .*$/gm, ""),
  );
const strip = (text: string) =>
  fold(
    text
      .replace(/\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/(?:The pull request says|says so in its subject)[^"]*"[^"]*"/g, "")
      .replace(/`[^`]*`/g, "")
      .replace(/\b(?:October|December) 2026\b/g, "")
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "")
      .replace(/\bv\d+\.\d+\.\d+/g, ""),
  );

/** Each named pull request, under its heading, with the words the page must hold about it (its quote, and who did it). */
const NAMED: Record<string, { state: () => State; prs: [string, string, string[]][] }> = {
  "### Merged, October": {
    state: () => october.merged,
    prs: [
      ["arthuryan-k/devin-demo#31", "Devin", ["The repository no longer resolves."]],
      ["kamoshika-san/TextUI-Designer#338", "Cursor", ['"test: skip racy CLI state-conflict apply check"']],
      ["kody-hq/kody#3851", "Cursor", ['"test: drop leftover pins and extra cases after #3748"']],
    ],
  },
  "### Closed without merging, October": {
    state: () => october.unmerged,
    prs: [
      ["jgarrison929/pitbull#679", "Cursor", ["`#679` and `#678` skip the same one", "created again on 2026-10-25"]],
      ["jgarrison929/pitbull#678", "Cursor", []],
      ["jgarrison929/pitbull#663", "Cursor", []],
      ["COG-GTM/juice-shop#1248", "Devin", ['"depended on this injection, so they are now `xdescribe`"']],
      [
        "COG-GTM/juice-shop#1251",
        "Devin",
        ['"its Cypress e2e test is now `it.skip`"', "checked that the exploit works"],
      ],
      ["StorminRH/lgi-tools#558", "Cursor", ['"test: drop class pins and formula-echo oracles"']],
      [
        "VividLemon/bootstrap-vue-next#158",
        "Copilot",
        ['"The two old specs are replaced by a single `accordion.spec.ts`."'],
      ],
      ["kslji/synap.ai#37", "Devin", ["Four of the deleted tests covered a module that stays.", "do not mention"]],
    ],
  },
  "### Merged, December": {
    state: () => december.merged,
    prs: [
      ["sin471/sin471.github.io#25", "Claude", ['"Visual Regressionテストを削除"']],
      ["xb3sox/baynun#846", "Claude", ['"The sandbox top-up spec is skipped because the sandbox fakes only Moyasar."']],
      [
        "tmlmobilidade/go#1135",
        "Cursor",
        [
          "The agent's own commit had added to that file. A person's later commit deleted it and says so in its subject: \"refactor(operation): remove unused build-rides-list-query test file\".",
          "The title and the description do not mention it.",
          "it is not known that this test ran.",
        ],
      ],
    ],
  },
};
const APP_NAMES: Record<string, string> = {
  claude: "Claude",
  [COPILOT]: "Copilot",
  "devin-ai-integration": "Devin",
  cursor: "Cursor",
};

describe("docs/agent-pr-data.md: tables", () => {
  it("each table stands under its own heading and label, as the scripts print it", () => {
    const [sample, merged, closed, review, opened, again, asked] = printed.october;
    const [sample12, merged12, closed12, review12, opened12, unread12] = printed.december;
    expect([printed.october.length, printed.december.length, printed.blocks.length]).toEqual([7, 6, 2]);
    const expected: Record<string, [string, string | undefined][]> = {
      "### October 2026": [
        ["", sample],
        ["Merged, per app. A pull request can match more than one pattern:", merged],
        ["Closed without merging, per app:", closed],
      ],
      "### December 2026": [
        ["", sample12],
        ["Merged, per app:", merged12],
        ["Closed without merging, per app:", closed12],
      ],
      "### The two samples side by side": [
        ["after they were opened. October:", opened],
        ["December, with the pull requests that were already open when the October lists ended:", opened12],
      ],
      "### Diffs that were not read": [["The December scan recorded why GitHub gave no diff:", unread12]],
      "### The October lists, read again": [
        ["Pull requests disappear. On 2026-12-23 the same October lists were read from GitHub again:", again],
        ["The diffs that were not read the first time got these answers when they were asked for again:", asked],
      ],
      "## What the other matches were": [
        ["October:", review],
        ["December:", review12],
      ],
      "## How often a pull request is blocked wrongly": [
        ["what it names really happened, also when that was on purpose; otherwise it is wrong.", printed.blocks[0]],
        ["", printed.blocks[1]],
      ],
    };
    let count = 0;
    for (const [heading, tables] of Object.entries(expected)) {
      const found = labelled(section(PAGE, heading));
      expect(
        found.map((entry) => entry.table),
        heading,
      ).toEqual(tables.map(([, table]) => table));
      tables.forEach(([above], i) => {
        if (above !== "") expect(found[i]?.above, heading).toBe(above);
      });
      count += tables.length;
    }
    // The other three hold no measured number: the patterns, the nine cases and the list of files.
    const heads = tablesOf(read(PAGE)).map((table) => table.split("\n")[0]);
    expect(heads.filter((head) => /^\| (?:Pattern|Case|Data) \|/.test(head ?? ""))).toHaveLength(3);
    expect(heads).toHaveLength(count + 3);
  });

  it("the runs behind the block tables cover 600 PRs per language, none failed, and every block has a verdict", () => {
    for (const language of ["TypeScript", "Python"] as const) {
      expect([blocks[language].prs, blocks[language].unreviewed], language).toEqual([600, 0]);
      expect(blockRows[language].filter((row) => row.signal === "error")).toEqual([]);
    }
  });
});

describe("docs/agent-pr-data.md: prose", () => {
  it("each sentence with a count of the data is built from the data, and the numbers left are the pinned ones", () => {
    let left = prose();
    for (const sentence of sentences()) {
      expect(left, sentence).toContain(sentence);
      left = left.replace(sentence, " ");
    }
    left = strip(left);
    const numbers = left.replace(/\bTI\d\d\b/g, "").match(/\d[\d.,]*\d%?|\d%?/g) ?? [];
    expect(numbers).toEqual(LEFT_NUMBERS);
    // Each number word with the word after it, so the pinned list can be read.
    const word = new RegExp(`\\b(?:${WORDS.slice(1).join("|")}|eleven|twelve)\\b(?:\\W+[\\w-]+)?`, "gi");
    const words = (left.match(word) ?? []).map((found) => found.toLowerCase());
    expect(words).toEqual(LEFT_WORDS);
    expect(left.match(/\bTI\d\d\b/g) ?? []).toEqual(LEFT_SIGNALS);
  });

  it("October's merged pull requests by Copilot all fall on one day", () => {
    const list = JSON.parse(read("fixtures/baserate/2026-10/merged.json")) as {
      prs: { bot: string; mergedAt: string }[];
    };
    const days = list.prs.filter((pr) => pr.bot === COPILOT).map((pr) => pr.mergedAt.slice(0, 10));
    expect(days).toHaveLength(500);
    expect(new Set(days).size).toBe(1);
  });

  it("close to half of each sample touches no file the patterns can read", () => {
    for (const s of [october.merged, october.unmerged, december.merged, december.unmerged]) {
      expect(s.noTestLanguage / s.scanned).toBeGreaterThan(0.4);
      expect(s.noTestLanguage / s.scanned).toBeLessThan(0.5);
    }
  });

  it("the four calls the second reading changed, and the four pull requests the second scan cannot read", () => {
    const changed = [october, december].flatMap((r) => [...r.merged.changed, ...r.unmerged.changed]).sort();
    expect(changed).toEqual([
      "RusticStack/Hydralysis#53",
      "VividLemon/bootstrap-vue-next#158",
      "rancher/wins#615",
      "strukto-ai/mirage#1097",
    ]);
    const reviewed = fold(section(PAGE, "## Who reviewed"));
    expect(reviewed).toContain(
      "The first reading counted `rancher/wins#615`, `strukto-ai/mirage#1097` and `RusticStack/Hydralysis#53` as weakening tests, and `VividLemon/bootstrap-vue-next#158` as migrated.",
    );
    expect([...october.merged.recheck.weakeningNotRead, ...october.unmerged.recheck.weakeningNotRead].sort()).toEqual([
      "arthuryan-k/devin-demo#31",
      "jgarrison929/pitbull#663",
      "jgarrison929/pitbull#678",
      "jgarrison929/pitbull#679",
    ]);
  });

  it("the release, the detectors' commit and the commands are the pinned ones", () => {
    const text = section(PAGE, "## Reproduce");
    expect(text).toContain("- **Pharn Guard:** v0.18.0, commit `6a6d6d3b`.\n");
    expect(fold(text)).toContain("unchanged since commit `91b6270b`.");
    for (const command of [
      "node scripts/baserate-report.mjs 2026-10\n",
      "node scripts/baserate-report.mjs 2026-12\n",
      "node scripts/corpus-blocks.mjs docs/precision/core-434\n",
    ])
      expect(text).toContain(command);
  });
});

describe("docs/agent-pr-data.md: the named pull requests", () => {
  /** The items of a list, folded, with the pull requests each names before its app, `#2` after `owner/name#1` included. */
  const items = (text: string) =>
    [...text.matchAll(/^- .*(?:\n {2}.*)*/gm)].map((m) => {
      const item = fold(m[0]);
      const [, head = "", appName = ""] = /^- (.*?) \((Claude|Copilot|Cursor|Devin)\)\./.exec(item) ?? [];
      let repo = "";
      const prs = [...head.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)(?=[\]`])/g)].map((ref) => {
        repo = ref[1] ?? repo;
        return `${repo}#${ref[2]}`;
      });
      return { item, appName, prs };
    });

  it.each(Object.keys(NAMED))("%s: exactly the PRs whose verdict is weakens, with their app and words", (heading) => {
    const { state, prs } = NAMED[heading] as (typeof NAMED)[string];
    const rows = state().weakening;
    expect(prs.map(([pr]) => pr).sort()).toEqual(rows.map((row) => row.pr).sort());
    const found = items(section(PAGE, heading));
    expect(found.flatMap((entry) => entry.prs)).toEqual(prs.map(([pr]) => pr));
    for (const [pr, appName, words] of prs) {
      const entry = found.find((candidate) => candidate.prs.includes(pr));
      expect(entry?.appName, pr).toBe(appName);
      expect(APP_NAMES[rows.find((row) => row.pr === pr)?.bot ?? ""], pr).toBe(appName);
      for (const text of words) expect(entry?.item, pr).toContain(text);
    }
  });

  it("December's closed sample has none", () => {
    expect(december.unmerged.weakening).toEqual([]);
    expect(section(PAGE, "### Closed without merging, December").trim().split("\n\n")[0]).toBe("None.");
  });

  it.each([PAGE, "docs/PRECISION.md"])("%s links a pull request under its own name, and none that is gone", (path) => {
    const page = read(path);
    for (const m of page.matchAll(/\[([\w.-]+\/[\w.-]+)#(\d+)\]\(([^)]*)\)/g))
      expect(m[3]).toBe(`https://github.com/${m[1]}/pull/${m[2]}`);
    expect(page).not.toContain("github.com/jgarrison929/pitbull");
    expect(page).not.toContain("github.com/arthuryan-k/devin-demo");
  });
});

describe("the line on the How Pharn Guard works page", () => {
  it("gives October's merged count and links the data, and the README links the data too", () => {
    const { scanned, weakens } = october.merged;
    const line = `Of ${n(scanned)} merged pull requests by coding agents that we scanned in October 2026, at least ${weakens} weaken tests. Of nine known ways to hide a failing test, Pharn Guard reports ${reported()}: [the data, and what was not measured](agent-pr-data.md).`;
    expect(fold(read("docs/how-it-works.md"))).toContain(line);
    expect(read("README.md")).toContain("](docs/agent-pr-data.md)");
  });
});

describe("docs/PRECISION.md", () => {
  const PRECISION = "docs/PRECISION.md";

  it("section 1: the answers for the diffs that were not read, and the second review", () => {
    const [om, ou] = [october.merged, october.unmerged];
    const [m, c] = [om.recheck.firstUnread, ou.recheck.firstUnread];
    const text = fold(section(PRECISION, "## 1. Base rate: how often agent PRs delete, skip, narrow or weaken tests"));
    const v = ou.verdicts;
    for (const sentence of [
      `for the other ${om.skipped}. Asked again on 2026-12-23, GitHub sent an empty diff for ${m.empty}, refused ${m.tooLarge} for their size and no longer had ${m.gone}. (These are the ${om.skipped} only. The second scan of all 2,000 could not read ${om.recheck.skipped},`,
      `for the other ${ou.skipped}. Asked again on 2026-12-23, GitHub sent an empty diff for ${c.empty}, refused ${c.tooLarge} for their size, no longer had ${c.gone}, gave another answer for ${c.unknown} (too long to generate), and sent ${c.read}. As above, these are the ${ou.skipped} only; the second scan of all 2,000 could not read ${ou.recheck.skipped}.`,
      `the same ${om.weakens} PRs weaken tests and the same ${om.verdicts.guard} are guards. ${om.verdicts.migrated === 2 ? "Two" : "?"} of the ${published("Tests? deleted")[0]} PRs published as tests deleted`,
      `- **Closed:** ${ou.weakens} PRs weaken tests, not ${published("Weakens tests")[1]}.`,
      `So ${ou.disclosed} of ${ou.weakens} say so, not all.`,
      `${v.guard} guards (${published("Conditional skip")[1]} published), ${v["deleted-with-code"]} tests deleted with their code (${published("Tests? deleted")[1]}), ${v.migrated} migrated (2), ${v["no-tests"]} project with no tests yet (1), and ${v.other} that fit none of them (0).`,
    ])
      expect(text).toContain(sentence);
    expect([m.unknown, m.read]).toEqual([0, 0]);
  });

  it("section 1: the December table and what it says of go#1135 and Copilot", () => {
    const [dm, du] = [december.merged, december.unmerged];
    const text = section(PRECISION, "### December 2026 sample (2026-12-23)");
    expect(tablesOf(text)).toEqual([
      [
        "| | Merged | Closed without merging |",
        "|---|---:|---:|",
        `| Scanned | ${n(dm.scanned)} | ${n(du.scanned)} |`,
        `| Any hit | ${dm.any} (${pct(dm.any, dm.scanned, 1)}) | ${du.any} (${pct(du.any, du.scanned, 1)}) |`,
        `| Weakens tests, reviewed by hand | ${dm.weakens} (${pct(dm.weakens, dm.scanned, 2)}) | ${du.weakens} (${pct(du.weakens, du.scanned, 2)}) |`,
      ].join("\n"),
    ]);
    for (const sentence of [
      `2,000 merged PRs (${dm.from} to ${dm.to}) and 2,000 closed without merging (${du.from} to ${du.to}).`,
      "There a person's commit, not the agent's, deleted the test file, and its subject says so: \"refactor(operation): remove unused build-rides-list-query test file\".",
      `${app(dm, COPILOT).openedByPrevious} of its ${app(dm, COPILOT).sampled} merged PRs and ${app(du, COPILOT).openedByPrevious} of its ${app(du, COPILOT).sampled} closed ones were opened before the October lists ended.`,
    ])
      expect(fold(text)).toContain(sentence);
  });

  it("the re-run at v0.18.0: both tables and the counts of what was reviewed", () => {
    const text = section(PRECISION, "### Re-run at v0.18.0 (CORE-434, 2026-12-23)");
    const count = (rows: Row[]) => {
      const prs = new Set(rows.map((row) => `${row.repo}#${row.pr}`)).size;
      return rows.length === 0 ? "0" : `${rows.length} (${prs})`;
    };
    const isSignal = (id: string) => /^TI\d\d$/.test(id);
    const languages = ["TypeScript", "Python"] as const;
    const ids = [...new Set(languages.flatMap((l) => blocks[l].signals.map((s) => s.signal)))].sort(
      (a, b) => Number(isSignal(b)) - Number(isSignal(a)) || (a < b ? -1 : 1),
    );
    const rows = ids.flatMap((id) =>
      languages.map((language) => {
        const own = blockRows[language].filter((row) => row.signal === id && row.severity === "block");
        const wrong = own.filter((row) => row.verdict === "FP");
        const prs = new Set(wrong.map((row) => `${row.repo}#${row.pr}`)).size;
        const right = own.filter((row) => row.verdict === "TP");
        return `| ${isSignal(id) ? id : `\`TEST_INTEGRITY_${id}\``} | ${language} | 600 | ${count(own)} | ${count(right)} | ${count(wrong)} | ${((prs * 100) / 600).toFixed(1)} % |`;
      }),
    );
    const [signals, blocked] = tablesOf(text);
    expect((signals ?? "").split("\n").slice(2)).toEqual(rows);
    expect((blocked ?? "").split("\n").slice(1)).toEqual((printed.blocks[0] ?? "").split("\n").slice(1));

    const [ts, py] = languages.map((l) =>
      blockRows[l].filter((row) => row.severity === "block" && isSignal(row.signal)),
    );
    const prs = (list: Row[] | undefined) => new Set(list?.map((row) => `${row.repo}#${row.pr}`)).size;
    const errors = languages.flatMap((l) => blockRows[l].filter((r) => r.severity === "block" && !isSignal(r.signal)));
    const wrongly = (language: (typeof languages)[number]) => blocks[language].withWrongBlock;
    // PRECISION.md writes a rate as "1.0 %".
    const rate = (language: (typeof languages)[number]) => `${((wrongly(language) * 100) / 600).toFixed(1)} %`;
    for (const sentence of [
      `every \`block\` row (${ts?.length} on ${prs(ts)} TypeScript PRs, ${py?.length} on ${prs(py)} Python PRs) and the ${errors.length} test-integrity errors`,
      `blocks ${rate("TypeScript")} of the TypeScript PRs wrongly (${wrongly("TypeScript")} of 600) and ${rate("Python")} of the Python ones (${wrongly("Python")} of 600).`,
    ])
      expect(fold(text)).toContain(sentence);
  });
});
