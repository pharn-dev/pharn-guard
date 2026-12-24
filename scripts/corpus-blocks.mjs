// Counts, over the two reviewed precision corpora, how many pull requests were blocked and how many of those blocks were
// wrong: per signal, and for all signals together. scripts/corpus-rate.mjs decides per signal in one file; this one
// answers for a pull request, which one or several signals can block (docs/agent-pr-data.md holds both tables).
// A dev-only maintainer script, never part of the Action or the CLI; nothing the Action bundles imports it. It makes no
// network call and uses Node built-ins only.
//
//   node scripts/corpus-blocks.mjs <folder> [--format md|json]
//
// The folder holds review-ts.csv (the TypeScript list) and review-py.csv (the Python list), as docs/precision/core-434
// does. A PR is blocked when it has a `block` row; the row's verdict says whether that block was wrong (FP).
//
// Exit codes: 0 the tables were printed, 1 a block row has no verdict, 2 usage or input error.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv, verdictError } from "./corpus-lib.mjs";

const USAGE = "usage: node scripts/corpus-blocks.mjs <folder> [--format md|json]";
const LANGUAGES = [
  { name: "TypeScript", file: "review-ts.csv" },
  { name: "Python", file: "review-py.csv" },
];

export function parseArgs(argv) {
  let folder;
  let format = "md";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--format") {
      format = argv[i + 1];
      if (format !== "md" && format !== "json") return { error: `--format is md or json, got ${format ?? "nothing"}` };
      i += 1;
    } else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
    else if (folder === undefined) folder = arg;
    else return { error: `unexpected argument ${arg}` };
  }
  if (folder === undefined || folder === "") return { error: "missing <folder>" };
  return { options: { folder, format } };
}

const isSignal = (id) => /^TI\d\d$/.test(id);
// Each id once: the signals first, then the errors that fail a run without being one.
const signalsFirst = (ids) =>
  [...new Set(ids)].sort((a, b) => Number(isSignal(b)) - Number(isSignal(a)) || (a < b ? -1 : 1));
const keyOf = (row) => `${row.repo}#${row.pr}`;
const prsOf = (rows) => new Set(rows.map(keyOf)).size;

// The counts of one reviewed file, given its rows.
export function countBlocks(rows) {
  const blocks = rows.filter((row) => row.severity === "block");
  const wrong = blocks.filter((row) => row.verdict === "FP");
  const notWrong = new Set(blocks.filter((row) => row.verdict !== "FP").map(keyOf));
  return {
    prs: prsOf(rows),
    blocked: prsOf(blocks),
    withWrongBlock: prsOf(wrong),
    onlyWrongBlocks: prsOf(wrong.filter((row) => !notWrong.has(keyOf(row)))),
    unreviewed: blocks.filter((row) => row.verdict === "").length,
    signals: signalsFirst(blocks.map((row) => row.signal)).map((signal) => ({
      signal,
      blocked: prsOf(blocks.filter((row) => row.signal === signal)),
      wrong: prsOf(wrong.filter((row) => row.signal === signal)),
    })),
  };
}

const rate = (n, of) => (of === 0 ? "0.0%" : `${((n * 100) / of).toFixed(1)}%`);
const whole = (n, of) => (of === 0 ? "0" : `${n} (${Math.round((n * 100) / of)}%)`);
const line = (cells) => `| ${cells.join(" | ")} |`;

// Two tables: the pull requests in all, then per signal or error. The per-signal table ends with all of them together.
export function renderMarkdown(counts) {
  const languages = LANGUAGES.map(({ name }) => ({ name, ...counts[name] }));
  const rows = signalsFirst(languages.flatMap((l) => l.signals.map((s) => s.signal)));
  const total = { name: "Both" };
  for (const key of ["prs", "blocked", "withWrongBlock", "onlyWrongBlocks"])
    total[key] = languages.reduce((sum, l) => sum + l[key], 0);
  const cells = (l, found) => [found.blocked, found.wrong, rate(found.wrong, l.prs)];
  return [
    "Pull requests blocked",
    "",
    line(["", "PRs scanned", "PRs blocked", "With at least one wrong block", "With only wrong blocks"]),
    "|---|---:|---:|---:|---:|",
    ...[...languages, total].map((l) =>
      line([
        l.name,
        l.prs.toLocaleString("en-US"),
        l.blocked,
        whole(l.withWrongBlock, l.blocked),
        whole(l.onlyWrongBlocks, l.blocked),
      ]),
    ),
    "",
    "Per signal or error",
    "",
    line([
      "Signal or error",
      ...languages.flatMap((l) => [`${l.name}: PRs blocked`, "Blocked wrongly", "Wrongly blocked, of all scanned"]),
    ]),
    `|---|${"---:|".repeat(languages.length * 3)}`,
    ...rows.map((id) =>
      line([
        isSignal(id) ? id : `\`TEST_INTEGRITY_${id}\``,
        ...languages.flatMap((l) => cells(l, l.signals.find((s) => s.signal === id) ?? { blocked: 0, wrong: 0 })),
      ]),
    ),
    line([
      "**Any of them**",
      ...languages.flatMap((l) => cells(l, { blocked: l.blocked, wrong: l.withWrongBlock }).map((c) => `**${c}**`)),
    ]),
    "",
  ].join("\n");
}

export function main(argv, { out = process.stdout, err = process.stderr } = {}) {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    err.write(`corpus-blocks: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const { folder, format } = parsed.options;
  const counts = {};
  for (const { name, file } of LANGUAGES) {
    try {
      const rows = parseCsv(readFileSync(join(folder, file), "utf8"));
      const bad = verdictError(rows);
      if (bad !== null) throw new Error(bad);
      counts[name] = countBlocks(rows);
    } catch (error) {
      err.write(`corpus-blocks: ${file}: ${error.message}\n`);
      return 2;
    }
  }
  out.write(format === "json" ? `${JSON.stringify(counts, null, 1)}\n` : renderMarkdown(counts));
  const unreviewed = LANGUAGES.reduce((sum, { name }) => sum + counts[name].unreviewed, 0);
  if (unreviewed > 0) {
    err.write(`corpus-blocks: ${unreviewed} block row(s) have no verdict\n`);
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
