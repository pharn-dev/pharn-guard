import { readFileSync } from "node:fs";
import { parseConfig } from "../src/config.js";
import { FIX_KINDS, SIGNAL_FIXES } from "../src/fix/table.js";
import { DEFAULT_INJECTION_SEVERITIES } from "../src/injection/policy.js";
import { POLICY_RULE_IDS } from "../src/policy/limits.js";
import { DEFAULT_SPEC_SEVERITIES } from "../src/spec/policy.js";
import { SWAP_OUTCOMES, SWAP_REASONS, SWAP_RESULTS } from "../src/swap/types.js";
import { messageCodes } from "./codeTable.js";

// The names the 1.0 contract freezes, read from the code and the documents, one fact per line in the form of
// fixtures/release/contract-names.txt. The CLI's lines are read by packages/cli/test/contract-cli.test.ts.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8").replace(/\r\n/g, "\n");

/** The inputs (`input <name> <default, or ->`) and outputs of an action.yml. */
export function actionNames(yml: string): string[] {
  const out: string[] = [];
  let section = "";
  for (const line of yml.split("\n")) {
    if (/^\S/.test(line)) section = line.replace(/:.*$/, "");
    const name = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line)?.[1];
    if (section === "inputs" && name !== undefined) out.push(`input ${name} -`);
    if (section === "outputs" && name !== undefined) out.push(`output ${name}`);
    const value = /^ {4}default:\s*(.*)$/.exec(line)?.[1];
    if (section === "inputs" && value !== undefined) {
      out.push(`${(out.pop() as string).slice(0, -1)}${value.replace(/^"(.*)"$/, "$1")}`);
    }
  }
  return out;
}

/** One `.pharn/ci.yml` per key the contract names; a key the parser no longer knows is a ConfigError. */
const CONFIG_KEYS: Readonly<Record<string, string>> = {
  "coverage.file": "coverage:\n  file: a.info\n",
  "coverage.format": "coverage:\n  format: lcov\n",
  "coverage.threshold": "coverage:\n  threshold: 80\n",
  "coverage.exclude": "coverage:\n  exclude:\n    - a/**\n",
  "coverage.root": "coverage:\n  root: a\n",
  "setup.require": "setup:\n  require: true\n",
  "setup.expect": "setup:\n  expect:\n    - cursor\n",
  "test_integrity.mode": "test_integrity:\n  mode: block\n",
  "dependencies.lookup": "dependencies:\n  lookup: true\n",
  "dependencies.min_age_days": "dependencies:\n  min_age_days: 30\n",
  "dependencies.min_weekly_downloads": "dependencies:\n  min_weekly_downloads: 100\n",
};

function configKeys(): string[] {
  return Object.entries(CONFIG_KEYS).flatMap(([key, text]) => {
    try {
      parseConfig(text);
      return [`config ${key}`];
    } catch {
      return [];
    }
  });
}

/** The default level of each signal and rule, from the table of the contract (docs/RELEASING.md). */
export function documentedLevels(markdown = read("docs/RELEASING.md")): Map<string, string> {
  const start = markdown.indexOf("| Default level |");
  const table = markdown.slice(start, markdown.indexOf("\n\n", start));
  const levels = new Map<string, string>();
  if (start === -1) return levels;
  for (const row of table.split("\n").slice(2)) {
    const [, level = "", ids = ""] = row.split("|").map((cell) => cell.trim());
    for (const [, family = "", first = "", last = first] of ids.matchAll(/\b([A-Z]+)(\d\d)(?: to [A-Z]+(\d\d))?/g)) {
      for (let n = Number(first); n <= Number(last); n++) {
        const id = `${family}${String(n).padStart(2, "0")}`;
        if (levels.has(id)) throw new Error(`docs/RELEASING.md gives ${id} two default levels`);
        levels.set(id, level.replace(/`/g, ""));
      }
    }
  }
  return levels;
}

/** Every id a report or a policy can name: the signals of every family, and the policy rules. */
export const signalIds = () => Object.keys(SIGNAL_FIXES).filter((id) => !/^P\d/.test(id));

/** The levels the code holds as constants; the others are decided per finding, and their own fixtures hold them. */
export const CONSTANT_LEVELS: Readonly<Record<string, string>> = {
  ...DEFAULT_INJECTION_SEVERITIES,
  ...DEFAULT_SPEC_SEVERITIES,
};

/** Every frozen name of today's tree but the CLI's. */
export function surface(): string[] {
  return [
    ...actionNames(read("action.yml")),
    ...configKeys(),
    ...messageCodes().map((code) => `code ${code}`),
    ...signalIds().map((id) => `signal ${id}`),
    ...POLICY_RULE_IDS.map((id) => `rule ${id}`),
    ...FIX_KINDS.map((kind) => `fix-kind ${kind}`),
    ...SWAP_RESULTS.map((result) => `swap-result ${result}`),
    ...SWAP_OUTCOMES.map((outcome) => `swap-outcome ${outcome}`),
    ...SWAP_REASONS.map((reason) => `swap-reason ${reason}`),
    ...[...documentedLevels()].map(([id, level]) => `level ${id} ${level}`),
  ];
}
