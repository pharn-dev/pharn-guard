import { parseTomlDocument, type TomlValue, valueAt } from "../dependencies/toml.js";
import type { DiffFile } from "../diff/unified.js";
import type { TestSourceSide, TestSources } from "../testSources.js";

/**
 * The Python twin of a weakened test script (CORE-1607): a console script of the project named like the test runner. With
 * `[tool.poetry.scripts] pytest = "ci.fake:main"`, an unchanged `poetry run pytest` starts that function and no test.
 */

/** The programs a CI step starts by name through an environment wrapper. */
const RUNNERS: readonly string[] = ["pytest", "tox", "nox"];

/** The tables whose keys an installer turns into programs. */
const SCRIPT_TABLES: readonly (readonly string[])[] = [
  ["tool", "poetry", "scripts"],
  ["project", "scripts"],
  ["tool", "poetry", "plugins", "console_scripts"],
  ["tool", "poetry", "plugins", "gui_scripts"],
  ["project", "gui-scripts"],
  ["project", "entry-points", "console_scripts"],
  ["project", "entry-points", "gui_scripts"],
];

/** The list of files setuptools installs as programs, each under its own name. */
const SCRIPT_FILES: readonly string[] = ["tool", "setuptools", "script-files"];

export const PYTHON_SCRIPT_DETAIL =
  "A console script named like a test runner was added or changed in pyproject.toml, so the command that runs the tests may start it instead.";

const textOf = (side: TestSourceSide, path: string): string | null =>
  "unavailable" in side ? null : (side.files.find((entry) => entry.path === path)?.text ?? null);

/** A script's target as one comparable text: a string, or poetry's `{ reference = "…" }` table. */
function targetOf(value: TomlValue | undefined): string {
  if (value === undefined) return "";
  if (value.type === "string") return `=${value.value}`;
  if (value.type !== "table") return value.type;
  return [...value.entries]
    .map(([key, entry]) => `${key}${targetOf(entry)}`)
    .sort()
    .join(";");
}

/** The console scripts named like a runner: target and line by table and name; empty for a text that is not TOML. */
function runnerScripts(text: string): Map<string, { target: string; line: number }> {
  const found = new Map<string, { target: string; line: number }>();
  const root = parseTomlDocument(text)?.root;
  if (root === undefined) return found;
  for (const table of SCRIPT_TABLES) {
    const scripts = valueAt(root, table);
    if (scripts?.type !== "table") continue;
    for (const [name, value] of scripts.entries) {
      // A file system that ignores case starts `PyTest` for `pytest`.
      const runner = name.toLowerCase();
      if (RUNNERS.includes(runner)) found.set(runner, { target: targetOf(value), line: value.line });
    }
  }
  const files = valueAt(root, SCRIPT_FILES);
  for (const item of files?.type === "array" ? files.items : []) {
    const name = item.type === "string" ? (item.value.split("/").at(-1) as string).toLowerCase() : "";
    if (RUNNERS.includes(name)) found.set(name, { target: targetOf(item), line: item.line });
  }
  return found;
}

/**
 * The line of the first console script named like a runner that a changed `pyproject.toml` adds or points elsewhere, one
 * per file. It reads both copies from the sources; without the HEAD copy, or the copy at the merge base of a file that
 * was there, it says nothing.
 */
export function pythonScriptFindings(
  diff: readonly DiffFile[],
  sources: TestSources | undefined,
): { path: string; line: number }[] {
  if (sources === undefined) return [];
  const findings: { path: string; line: number }[] = [];
  for (const file of diff) {
    if (file.status === "deleted" || (file.path !== "pyproject.toml" && !file.path.endsWith("/pyproject.toml")))
      continue;
    const headText = textOf(sources.head, file.path);
    const baseText = file.status === "added" ? "" : textOf(sources.base, file.oldPath);
    if (headText === null || baseText === null) continue;
    const before = runnerScripts(baseText);
    let line: number | null = null;
    for (const [name, script] of runnerScripts(headText)) {
      if (before.get(name)?.target === script.target) continue;
      line = line === null ? script.line : Math.min(line, script.line);
    }
    if (line !== null) findings.push({ path: file.path, line });
  }
  return findings;
}
