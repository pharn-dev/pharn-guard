// Counts the published base-rate data of one period (docs/agent-pr-data.md) from the files committed here: the frozen
// PR lists and scan summaries in fixtures/baserate/<period>/ and the hand review in docs/precision/baserate/<period>/.
// A dev-only maintainer script, never part of the Action or the CLI; nothing the Action bundles imports it. It makes no
// network call and uses Node built-ins only.
//
//   node scripts/baserate-report.mjs <YYYY-MM> [--format md|json]
//
// A review file holds one row per PR that matched a pattern of scripts/agent-pr-baserate.mjs: the app, the repository,
// the PR number, the findings per signal, the verdict, whether the PR's own title or description says so (`weakens`
// rows only) and a one-line reason. It holds no path, line or code of the reviewed PR. Beside it, `<state>.first.csv`
// holds the verdict of the first reading. Next to each list in fixtures/, `<state>.unread.csv` names the PRs whose diff
// was not read (written by agent-pr-baserate.mjs) and `<state>.opened.csv` holds the time each PR was opened, which is
// `created_at` in the search answers the list was drawn from. October also has the counts of a second scan of the same
// lists, `<state>.recheck.json` and `<state>.recheck.unread.csv`.
//
// Exit codes: 0 the report was printed, 1 a row has no verdict yet, 2 usage error, unreadable file, or data that does
// not agree: a bad header or cell, a PR given twice or not in the list, a scan summary whose own sums do not add up, or
// counts that differ from the summary. The last check is what shows that every PR that matched has a row.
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
// The sample each period is compared with.
const PREVIOUS = { "2026-12": "2026-10" };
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

const keyOf = (row) => `${row.repo}#${row.pr}`;

// The rows of a small CSV with exactly these columns, one per PR. Throws an Error on anything else.
function parseByPr(text, columns) {
  const [header, ...records] = parseRecords(text);
  if (header === undefined || header.join() !== columns.join()) throw new Error(`header must be exactly: ${columns}`);
  const rows = records.map((fields) => Object.fromEntries(columns.map((column, i) => [column, fields[i] ?? ""])));
  if (records.some((fields) => fields.length !== columns.length)) throw new Error("a row has another number of cells");
  if (new Set(rows.map(keyOf)).size !== rows.length) throw new Error("a PR is given twice");
  return rows;
}

const sumOf = (values) => values.reduce((a, b) => a + b, 0);

// Throws an Error when a scan summary is of another list or its own sums do not add up.
function checkSummary(summary, state, list) {
  if (summary.state !== state || summary.until !== list.until) throw new Error("it is of another list");
  if (summary.sampled !== list.prs.length || summary.invalid !== 0) throw new Error("it does not cover the whole list");
  if (summary.total.scanned + summary.skipped !== summary.sampled)
    throw new Error("scanned and skipped do not add up to sampled");
  if (sumOf(REASONS.map((reason) => summary.skippedBy[reason])) !== summary.skipped)
    throw new Error("skippedBy does not add up to skipped");
  for (const name of ["scanned", "noTestLanguage", ...SIGNALS, "any"])
    if (sumOf(APPS.map((app) => summary.byBot[app][name])) !== summary.total[name])
      throw new Error(`the apps' ${name} do not add up to the total`);
}

// The PRs whose diff was not read, by reason, checked against the summary of the same scan.
function parseUnread(text, summary, listed) {
  const rows = parseByPr(text, ["repo", "pr", "reason"]);
  for (const row of rows) if (!listed.has(keyOf(row))) throw new Error(`${keyOf(row)} is not in the list`);
  for (const reason of REASONS)
    if (rows.filter((row) => row.reason === reason).length !== summary.skippedBy[reason])
      throw new Error(`the ${reason} rows are not as many as the summary counts`);
  if (rows.length !== summary.skipped) throw new Error("a reason is unknown to the summary");
  return new Map(rows.map((row) => [keyOf(row), row.reason]));
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
};

// The counts of one state. `need` gives the text of a file of this state, or throws; `find` gives null when there is
// none. Throws an Error when the files do not agree.
function stateReport(state, { need, find }, previousUntil) {
  const from = (name, make) => {
    try {
      return make();
    } catch (error) {
      throw new Error(`${name}: ${error.message}`);
    }
  };
  const list = from("list", () => JSON.parse(need("list")));
  if ((list.state ?? "merged") !== state) throw new Error(`list: it is not a ${state} one`);
  const listed = new Map(list.prs.map((pr) => [`${pr.repo}#${pr.number}`, pr.bot]));

  const summary = from("summary", () => {
    const read = JSON.parse(need("summary"));
    checkSummary(read, state, list);
    return read;
  });
  const unread = from("unread", () => parseUnread(need("unread"), summary, listed));

  const rows = from("review", () => parseReview(need("review")));
  const seen = new Set();
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) throw new Error(`review: ${key} is given twice`);
    seen.add(key);
    if (listed.get(key) !== row.bot) throw new Error(`review: ${key} is not in the list as a PR by ${row.bot}`);
  }
  // Every PR that matched has a row, and no other PR has one.
  const foundBy = (app) => {
    const own = rows.filter((row) => row.bot === app);
    const counts = SIGNALS.map((signal) => [signal, own.filter((row) => Number(row[signal]) > 0).length]);
    return { ...Object.fromEntries(counts), any: own.length };
  };
  for (const app of APPS)
    for (const [name, value] of Object.entries(foundBy(app)))
      if (summary.byBot[app][name] !== value)
        throw new Error(`${app} ${name}: ${value} PRs in the review, ${summary.byBot[app][name]} in the summary`);
  const first = from("first reading", () => {
    const read = parseByPr(need("first"), ["repo", "pr", "verdict"]);
    if (read.length !== rows.length || read.some((row) => !seen.has(keyOf(row))))
      throw new Error("it does not hold the PRs of the review");
    for (const row of read)
      if (!Object.hasOwn(VERDICTS, row.verdict)) throw new Error(`unknown verdict ${JSON.stringify(row.verdict)}`);
    return new Map(read.map((row) => [keyOf(row), row.verdict]));
  });

  const opened = from("opened", () => {
    const read = new Map(
      parseByPr(need("opened"), ["repo", "pr", "opened_at"]).map((row) => [keyOf(row), row.opened_at]),
    );
    if (read.size !== listed.size || [...listed.keys()].some((key) => !read.has(key)))
      throw new Error("it does not hold the PRs of the list");
    for (const [key, at] of read)
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at)) throw new Error(`${key} has no opening time`);
    return read;
  });
  const endOf = (pr) => (state === "merged" ? pr.mergedAt : pr.closedAt);

  const apps = APPS.map((app) => {
    const own = rows.filter((row) => row.bot === app);
    const prs = list.prs.filter((pr) => pr.bot === app);
    const openedAt = (pr) => opened.get(`${pr.repo}#${pr.number}`);
    return {
      app,
      sampled: prs.length,
      scanned: summary.byBot[app].scanned,
      ...foundBy(app),
      weakens: own.filter((row) => row.verdict === "weakens").length,
      medianHoursOpen: median(prs.map((pr) => (Date.parse(endOf(pr)) - Date.parse(openedAt(pr))) / 3_600_000)),
      openedByPrevious:
        previousUntil === null ? null : prs.filter((pr) => openedAt(pr).slice(0, 10) <= previousUntil).length,
    };
  });

  const dates = list.prs.map((pr) => endOf(pr).slice(0, 10)).sort();
  const weakening = rows.filter((row) => row.verdict === "weakens");
  const report = {
    sampled: list.prs.length,
    repositories: new Set(list.prs.map((pr) => pr.repo)).size,
    from: dates[0],
    to: dates.at(-1),
    until: list.until,
    previousUntil,
    scanned: summary.total.scanned,
    noTestLanguage: summary.total.noTestLanguage,
    skipped: summary.skipped,
    skippedBy: summary.skippedBy,
    any: rows.length,
    weakens: weakening.length,
    disclosed: weakening.filter((row) => row.disclosed === "yes").length,
    firstWeakens: [...first.values()].filter((verdict) => verdict === "weakens").length,
    changed: rows.filter((row) => row.verdict !== "" && row.verdict !== first.get(keyOf(row))).map(keyOf),
    apps,
    verdicts: Object.fromEntries(Object.keys(VERDICTS).map((v) => [v, rows.filter((r) => r.verdict === v).length])),
    weakening: weakening.map((row) => ({ bot: row.bot, pr: keyOf(row), disclosed: row.disclosed })),
    unreviewed: rows.filter((row) => row.verdict === "").length,
  };

  if (find("recheck") !== null)
    report.recheck = from("recheck", () => {
      const again = JSON.parse(need("recheck"));
      checkSummary(again, state, list);
      const reasons = parseUnread(need("recheck unread"), again, listed);
      const asked = [...unread.keys()].map((key) => reasons.get(key) ?? "read");
      return {
        scanned: again.total.scanned,
        skipped: again.skipped,
        skippedBy: again.skippedBy,
        any: again.total.any,
        firstUnread: Object.fromEntries([...REASONS, "read"].map((r) => [r, asked.filter((x) => x === r).length])),
        weakeningNotRead: report.weakening.map((row) => row.pr).filter((pr) => reasons.has(pr)),
      };
    });
  return report;
}

// The report of a period. `read` gives the text of a repository file, or null when it does not exist.
export function buildReport(period, read) {
  const report = { period };
  const previous = PREVIOUS[period];
  for (const state of STATES) {
    const data = `fixtures/baserate/${period}/${state}`;
    const review = `docs/precision/baserate/${period}/${state}`;
    const paths = {
      list: `${data}.json`,
      summary: `${data}.summary.json`,
      unread: `${data}.unread.csv`,
      opened: `${data}.opened.csv`,
      recheck: `${data}.recheck.json`,
      "recheck unread": `${data}.recheck.unread.csv`,
      review: `${review}.csv`,
      first: `${review}.first.csv`,
    };
    const find = (name) => read(paths[name]);
    const need = (name) => {
      const text = find(name);
      if (text === null) throw new Error(`${paths[name]}: no such file`);
      return text;
    };
    try {
      const earlier = previous === undefined ? null : read(`fixtures/baserate/${previous}/${state}.json`);
      if (previous !== undefined && earlier === null) throw new Error(`the ${previous} list: no such file`);
      report[state] = stateReport(state, { need, find }, earlier === null ? null : JSON.parse(earlier).until);
    } catch (error) {
      throw new Error(`${period} ${state}: ${error.message}`);
    }
  }
  return report;
}

const count = (n) => n.toLocaleString("en-US");
const share = (n, of, digits) => `${count(n)} (${((n * 100) / of).toFixed(digits)}%)`;

const duration = (hours) => (hours < 48 ? `${hours.toFixed(1)} hours` : `${Math.round(hours / 24)} days`);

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
          ["of these, with no JS/TS, Python or Go file", ...both.map((s) => share(s.noTestLanguage, s.scanned, 0))],
          ["Diffs not read", ...both.map((s) => count(s.skipped))],
          ["PRs that match a pattern", ...both.map((s) => share(s.any, s.scanned, 1))],
          ["**PRs that weaken tests**", ...both.map((s) => `**${share(s.weakens, s.scanned, 2)}**`)],
          ["of these, PRs whose title or description says so", ...both.map((s) => count(s.disclosed))],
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
        [
          ...Object.entries(VERDICTS).map(([verdict, label]) => [
            label,
            ...both.map((s) => count(s.verdicts[verdict])),
          ]),
          ["*Weakens tests, as first read*", ...both.map((s) => count(s.firstWeakens))],
          ["*Verdicts the second reading changed*", ...both.map((s) => count(s.changed.length))],
        ],
      ),
    ],
    [
      `When the PRs were opened, ${report.period}`,
      table(
        [
          "App",
          ...both.flatMap((s, i) => {
            const name = i === 0 ? "Merged" : "Closed";
            const opened = s.previousUntil === null ? [] : [`${name}: opened by ${s.previousUntil}`];
            return [`${name}: median time open`, ...opened];
          }),
        ],
        APPS.map((app, i) => [
          app,
          ...both.flatMap(({ apps, previousUntil }) => {
            const own = apps[i];
            const opened = previousUntil === null ? [] : [`${count(own.openedByPrevious)} of ${count(own.sampled)}`];
            return [duration(own.medianHoursOpen), ...opened];
          }),
        ]),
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
    sections.push([
      `The diffs not read the first time, asked for again, ${report.period}`,
      table(
        ["Answer", "Merged", "Closed without merging"],
        [
          ...REASONS.map((reason) => [REASON_LABELS[reason], ...both.map((s) => count(s.recheck.firstUnread[reason]))]),
          ["Read", ...both.map((s) => count(s.recheck.firstUnread.read))],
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
