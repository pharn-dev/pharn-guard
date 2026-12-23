// Counts the published base-rate data of one period (docs/agent-pr-data.md) from the files committed here: the frozen
// PR lists and scan summaries in fixtures/baserate/<period>/ and the hand review in docs/precision/baserate/<period>/.
// A dev-only maintainer script, never part of the Action or the CLI; nothing the Action bundles imports it. It makes no
// network call and uses Node built-ins only.
//
//   node scripts/baserate-report.mjs <YYYY-MM> [--format md|json]
//
// A review file holds one row per PR that matched a pattern of scripts/agent-pr-baserate.mjs: the app, the repository,
// the PR number, the findings per signal, the verdict, whether the PR's own title or description says so (`weakens`
// rows only) and a one-line reason. It holds no path, line or code of the reviewed PR.
//
// Exit codes: 0 the report was printed, 1 a row has no verdict yet, 2 usage error, unreadable file, or data that does
// not agree: a bad header or cell, a PR given twice or not in the list, or counts that differ from the scan summary.
// The last check is what shows that every PR that matched has a row.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecords } from "./corpus-lib.mjs";

const USAGE = "usage: node scripts/baserate-report.mjs <YYYY-MM> [--format md|json]";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATES = ["merged", "unmerged"];
const APPS = ["claude", "copilot-swe-agent", "devin-ai-integration", "cursor"];
const SIGNALS = ["TI01", "TI03", "TI04", "TI10"];
const REASONS = ["empty", "tooLarge", "gone", "unknown"];
export const REVIEW_HEADER = ["bot", "repo", "pr", ...SIGNALS, "verdict", "disclosed", "note"];

// The verdicts, in the order they are printed, with their label in the article.
export const VERDICTS = {
  weakens: "Weakens tests",
  guard: "Conditional skip, or a skip in a test the PR adds",
  "deleted-with-code": "Test deleted with the code it tests",
  migrated: "Test migrated",
  "no-tests": "No tests yet",
  other: "None of these",
};

const REASON_LABELS = {
  empty: "Empty answer",
  tooLarge: "Too large",
  gone: "No longer readable",
  unknown: "Another answer, or not recorded",
};

// Pure argument parsing: { options } or { error }. No exit here, so tests can call it.
export function parseArgs(argv) {
  let period;
  let format = "md";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--format") {
      const value = argv[i + 1];
      if (value !== "md" && value !== "json") return { error: `--format is md or json, got ${value ?? "nothing"}` };
      format = value;
      i += 1;
    } else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
    else if (period === undefined) period = arg;
    else return { error: `unexpected argument ${arg}` };
  }
  if (period === undefined || !/^\d{4}-\d{2}$/.test(period)) return { error: "the period is YYYY-MM" };
  return { options: { period, format } };
}

// The rows of a review CSV as objects. Throws an Error that names the 1-based record on a bad header or cell.
export function parseReview(text) {
  const [header, ...records] = parseRecords(text);
  if (header === undefined || header.join() !== REVIEW_HEADER.join())
    throw new Error(`header must be exactly: ${REVIEW_HEADER.join(",")}`);
  return records.map((fields, index) => {
    const at = `record ${index + 2}`;
    if (fields.length !== REVIEW_HEADER.length)
      throw new Error(`${at}: ${fields.length} fields, expected ${REVIEW_HEADER.length}`);
    const row = Object.fromEntries(REVIEW_HEADER.map((column, i) => [column, fields[i]]));
    for (const column of ["pr", ...SIGNALS])
      if (!/^\d+$/.test(row[column]))
        throw new Error(`${at}: ${column} is not a number: ${JSON.stringify(row[column])}`);
    if (SIGNALS.every((signal) => Number(row[signal]) === 0)) throw new Error(`${at}: the row has no finding`);
    if (row.verdict !== "" && !Object.hasOwn(VERDICTS, row.verdict))
      throw new Error(`${at}: unknown verdict ${JSON.stringify(row.verdict)}`);
    const disclosed = row.verdict === "weakens" ? ["yes", "no"] : [""];
    if (!disclosed.includes(row.disclosed))
      throw new Error(`${at}: disclosed is yes or no on a weakens row and empty on any other`);
    if (row.verdict !== "" && row.note === "") throw new Error(`${at}: the row has a verdict and no note`);
    return row;
  });
}

// The counts of one state. Throws an Error when the list, the scan summary and the review do not agree.
function stateReport(state, list, summary, rows) {
  if ((list.state ?? "merged") !== state) throw new Error(`the list is not a ${state} one`);
  if (summary.state !== state || summary.until !== list.until) throw new Error("the summary is of another list");
  if (summary.sampled !== list.prs.length || summary.total.scanned + summary.skipped !== summary.sampled)
    throw new Error("the summary's sampled, scanned and skipped counts do not add up to the list");

  const listed = new Map(list.prs.map((pr) => [`${pr.repo}#${pr.number}`, pr.bot]));
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.repo}#${row.pr}`;
    if (seen.has(key)) throw new Error(`${key} is given twice`);
    seen.add(key);
    if (listed.get(key) !== row.bot) throw new Error(`${key} is not in the list as a PR by ${row.bot}`);
  }

  const apps = APPS.map((app) => {
    const own = rows.filter((row) => row.bot === app);
    const counts = Object.fromEntries(SIGNALS.map((s) => [s, own.filter((row) => Number(row[s]) > 0).length]));
    const found = { ...counts, any: own.length };
    for (const [name, count] of Object.entries(found))
      if (summary.byBot[app][name] !== count)
        throw new Error(`${app} ${name}: ${count} PRs in the review, ${summary.byBot[app][name]} in the summary`);
    const sampled = list.prs.filter((pr) => pr.bot === app).length;
    const weakens = own.filter((row) => row.verdict === "weakens").length;
    return { app, sampled, scanned: summary.byBot[app].scanned, ...found, weakens };
  });

  const dates = list.prs.map((pr) => (state === "merged" ? pr.mergedAt : pr.closedAt).slice(0, 10)).sort();
  const weakening = rows.filter((row) => row.verdict === "weakens");
  return {
    sampled: list.prs.length,
    repositories: new Set(list.prs.map((pr) => pr.repo)).size,
    from: dates[0],
    to: dates.at(-1),
    scanned: summary.total.scanned,
    skipped: summary.skipped,
    skippedBy: summary.skippedBy,
    any: rows.length,
    weakens: weakening.length,
    disclosed: weakening.filter((row) => row.disclosed === "yes").length,
    apps,
    verdicts: Object.fromEntries(Object.keys(VERDICTS).map((v) => [v, rows.filter((r) => r.verdict === v).length])),
    weakening: weakening.map((row) => ({ bot: row.bot, pr: `${row.repo}#${row.pr}`, disclosed: row.disclosed })),
    unreviewed: rows.filter((row) => row.verdict === "").length,
  };
}

// The report of a period. `read` gives the text of a repository file, or null when it does not exist.
export function buildReport(period, read) {
  const need = (path) => {
    const text = read(path);
    if (text === null) throw new Error(`${path}: no such file`);
    return text;
  };
  const report = { period };
  for (const state of STATES) {
    const data = `fixtures/baserate/${period}/${state}`;
    const review = `docs/precision/baserate/${period}/${state}.csv`;
    try {
      const summary = JSON.parse(need(`${data}.summary.json`));
      report[state] = stateReport(state, JSON.parse(need(`${data}.json`)), summary, parseReview(need(review)));
      const recheck = read(`${data}.recheck.json`);
      if (recheck !== null) {
        const { until, sampled, skipped, skippedBy, total } = JSON.parse(recheck);
        if (until !== summary.until || sampled !== summary.sampled) throw new Error("the recheck is of another list");
        report[state].recheck = { scanned: total.scanned, skipped, skippedBy, any: total.any };
      }
    } catch (error) {
      throw new Error(`${period} ${state}: ${error.message}`);
    }
  }
  return report;
}

const count = (n) => n.toLocaleString("en-US");
const share = (n, of, digits) => `${count(n)} (${((n * 100) / of).toFixed(digits)}%)`;

const table = (head, rows) => {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [line(head), `|---|${"---:|".repeat(head.length - 1)}`, ...rows.map(line)].join("\n");
};

// The markdown rendering: a title and a table each. The article holds these tables byte for byte.
export function renderMarkdown(report) {
  const { merged, unmerged } = report;
  const both = [merged, unmerged];
  const sections = [
    [
      `Sample and result, ${report.period}`,
      table(
        ["", "Merged", "Closed without merging"],
        [
          ["PRs sampled", ...both.map((s) => count(s.sampled))],
          ["Repositories", ...both.map((s) => count(s.repositories))],
          ["Merged or closed between", ...both.map((s) => `${s.from} and ${s.to}`)],
          ["Diffs scanned", ...both.map((s) => count(s.scanned))],
          ["Diffs not read", ...both.map((s) => count(s.skipped))],
          ["PRs that match a pattern", ...both.map((s) => share(s.any, s.scanned, 1))],
          ["**PRs that weaken tests**", ...both.map((s) => `**${share(s.weakens, s.scanned, 2)}**`)],
          ["of these, PRs whose own text says so", ...both.map((s) => count(s.disclosed))],
        ],
      ),
    ],
    ...STATES.map((state) => {
      const s = report[state];
      const columns = ["scanned", "any", ...SIGNALS, "weakens"];
      const total = columns.map((c) => `**${count(s.apps.reduce((sum, app) => sum + app[c], 0))}**`);
      return [
        `Per app, ${state === "merged" ? "merged" : "closed without merging"}, ${report.period}`,
        table(
          ["App", "Scanned", "Any match", ...SIGNALS, "Weakens tests"],
          [...s.apps.map((app) => [app.app, ...columns.map((c) => count(app[c]))]), ["**Total**", ...total]],
        ),
      ];
    }),
    [
      `Hand review, ${report.period}`,
      table(
        ["Verdict", "Merged", "Closed without merging"],
        Object.entries(VERDICTS).map(([verdict, label]) => [label, ...both.map((s) => count(s.verdicts[verdict]))]),
      ),
    ],
  ];
  // A period that was read again shows the reasons of both readings side by side.
  if (merged.recheck && unmerged.recheck) {
    const pairs = both.flatMap((s) => [s, s.recheck]);
    sections.push([
      `The ${report.period} lists, read again`,
      table(
        ["", "Merged, first reading", "Merged, read again", "Closed, first reading", "Closed, read again"],
        [
          ["Diffs scanned", ...pairs.map((s) => count(s.scanned))],
          ["PRs that match a pattern", ...pairs.map((s) => count(s.any))],
          ["Diffs not read", ...pairs.map((s) => count(s.skipped))],
          ...REASONS.map((reason) => [REASON_LABELS[reason], ...pairs.map((s) => count(s.skippedBy[reason]))]),
        ],
      ),
    ]);
  } else {
    sections.push([
      `Diffs not read, ${report.period}`,
      table(
        ["Reason", "Merged", "Closed without merging"],
        REASONS.map((reason) => [REASON_LABELS[reason], ...both.map((s) => count(s.skippedBy[reason]))]),
      ),
    ]);
  }
  return sections.map(([title, body]) => `${title}\n\n${body}\n`).join("\n");
}

const readRepoFile = (path) => {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
};

export function main(argv, { read = readRepoFile, out = process.stdout, err = process.stderr } = {}) {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    err.write(`baserate-report: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  let report;
  try {
    report = buildReport(parsed.options.period, read);
  } catch (error) {
    err.write(`baserate-report: ${error.message}\n`);
    return 2;
  }
  out.write(parsed.options.format === "json" ? `${JSON.stringify(report, null, 1)}\n` : renderMarkdown(report));
  const unreviewed = report.merged.unreviewed + report.unmerged.unreviewed;
  if (unreviewed > 0) {
    err.write(`baserate-report: ${unreviewed} row(s) have no verdict\n`);
    return 1;
  }
  return 0;
}

function isDirectRun() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) process.exitCode = main(process.argv.slice(2));
