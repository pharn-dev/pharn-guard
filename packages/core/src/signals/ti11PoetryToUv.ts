import {
  parseTomlDocument,
  type TomlOrigin,
  type TomlTableValue,
  type TomlValue,
  valueAt,
} from "../dependencies/toml.js";
import type { DiffFile } from "../diff/unified.js";
import { isPythonGatePath, isRootPythonModule } from "./ti11InPlace.js";

/**
 * The one exception to TI11's Python gate (`touchesPythonGate`): a change that moves the project from Poetry to uv and
 * turns a step's `poetry run pytest <args>` into `uv run pytest <args>`. Such a change always touches the project files,
 * so the gate alone blocks every one of them. Every reader here answers "is it plain?": what it does not know is not
 * plain, and then the finding stays. What is compared or refused:
 *
 * - the command, token for token (`ti11SameRun.ts`), and any argument that names a changed path (`ti11Arguments.ts`);
 * - the text beside the command at the merge base and at HEAD: the step outside its `run:`, its job outside the steps,
 *   and the workflow's `env:` and `defaults:` (`ti11Settings.ts`);
 * - the changed paths, the names at the root of the tree, the root `pyproject.toml` and the workflow's whole text (here).
 *
 * What is not read: the other steps and the actions of the job, which can plant a program or set a variable for the
 * steps after them; the content of `uv.lock`; the packages the project installs; a file that an unchanged `conftest.py`
 * or an unchanged config loads.
 *
 * `uv run <name>` looks for a directory or an archive of that name in the working directory before the environment's
 * programs, and reads its own settings (`[tool.uv]`, `uv.toml`, `UV_*`), so those are refused wherever they show. An
 * unchanged `poetry run pytest` is open to a twin of each thing that is not read (docs/LIMITS.md, What TI11 misses).
 */

/** Whether every character is a printable ASCII one, so that no file system reads the path as another name. */
const isAscii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);

/** A path segment as a file system that ignores case reads it (Windows drops the dots and spaces at its end too). */
export function foldSegment(segment: string): string {
  let end = segment.length;
  while (end > 0 && (segment[end - 1] === "." || segment[end - 1] === " ")) end--;
  return segment.slice(0, end).toLowerCase();
}

const foldPath = (path: string): string => path.split("/").map(foldSegment).join("/");

/** Whether a path, or a string that may be one, has a segment that is `pytest` or its own package, `_pytest`. */
const namesPytest = (text: string): boolean =>
  text.split(/[\\/]/).some((segment) => ["pytest", "_pytest"].includes(foldSegment(segment)));

/** The files besides `pyproject.toml` and `setup.cfg` that tell pytest which tests to run and how, at any depth. */
const PYTEST_FILES = /(?:^|\/)(?:\.?pytest\.(?:ini|toml)|tox\.ini|conftest\.py)$/;

/**
 * Whether a changed path opens the Python gate or configures pytest, read as written and as a file system that ignores
 * case reads it.
 */
function opensGate(path: string, deleted: boolean): boolean {
  if (!isAscii(path) || namesPytest(path) || PYTEST_FILES.test(foldPath(path))) return true;
  return [path, foldPath(path)].some((name) => isPythonGatePath(name) || (!deleted && isRootPythonModule(name)));
}

/**
 * Whether the diff is a move from Poetry to uv and touches no other file of the Python gate: the root `poetry.lock` is
 * deleted and the root `uv.lock` added (or git shows the two as one rename), the root `pyproject.toml` is modified, and a
 * root `poetry.toml` may be deleted. Any other gate path, a pytest config file or `conftest.py`, a path with a segment
 * `pytest` and a path that is not plain ASCII refuse.
 */
export function migratesPoetryToUv(diff: readonly DiffFile[]): boolean {
  let poetryGone = false;
  let uvAdded = false;
  let project = false;
  for (const file of diff) {
    const { path, oldPath, status } = file;
    const regular = file.linkMode === undefined;
    if (path === "poetry.lock" && status === "deleted") poetryGone = true;
    else if (path === "uv.lock" && status === "added" && regular) uvAdded = true;
    else if (path === "uv.lock" && oldPath === "poetry.lock" && status === "renamed" && regular) {
      poetryGone = true;
      uvAdded = true;
    } else if (path === "pyproject.toml" && status === "modified" && regular) project = true;
    else if (path === "poetry.toml" && status === "deleted") continue;
    else if (opensGate(path, status === "deleted") || opensGate(oldPath, true)) return false;
  }
  return poetryGone && uvAdded && project;
}

/**
 * The names at the root of the repository that change what `uv run pytest` starts or installs: a `pytest` of its own, a
 * committed environment, uv's settings and Python request (`uv.*` is matched apart), and the files a build backend reads
 * besides `pyproject.toml`.
 */
const ROOT_NAMES: ReadonlySet<string> = new Set([
  "pytest",
  ".venv",
  ".python-version",
  ".python-versions",
  "setup.py",
  "setup.cfg",
  "hatch.toml",
]);

/**
 * Whether the tree at HEAD holds none of `ROOT_NAMES` and no `uv.*` but the lock file, whoever added it: a file an
 * earlier pull request left there is not in this diff. A list without the project's own two files says nothing.
 */
export function isPlainTree(repoFiles: readonly string[]): boolean {
  let project = false;
  let lock = false;
  for (const path of repoFiles) {
    if (path === "pyproject.toml") project = true;
    else if (path === "uv.lock") lock = true;
    else {
      const slash = path.indexOf("/");
      const root = slash === -1 ? path : path.slice(0, slash);
      const name = foldSegment(root);
      if (!isAscii(root) || ROOT_NAMES.has(name) || name.startsWith("uv.") || name === "pyproject.toml") return false;
    }
  }
  return project && lock;
}

/** The build backends whose settings are read here, all of them through the refused tables below. */
const BUILD_BACKENDS: ReadonlySet<string> = new Set([
  "setuptools.build_meta",
  "hatchling.build",
  "poetry.core.masonry.api",
  "uv_build",
]);
/** What `build-system.requires` may name: those backends. Anything else may be a plugin that adds files to the build. */
const BUILD_REQUIREMENTS: ReadonlySet<string> = new Set([
  "setuptools",
  "wheel",
  "hatchling",
  "poetry-core",
  "uv-build",
]);
/** The `[tool.*]` tables of uv and of those backends that may run code or install programs. */
const REFUSED_TOOLS: readonly string[] = ["uv", "hatch", "poetry", "distutils"];
/** The `[tool.setuptools]` keys that only say which packages and data files the project has. */
const SETUPTOOLS_KEYS: ReadonlySet<string> = new Set([
  "packages",
  "package-dir",
  "package-data",
  "exclude-package-data",
  "include-package-data",
  "py-modules",
  "zip-safe",
]);
/** A console script that would take the place of a program the step starts, its shell included. */
const RESERVED_SCRIPT = /^(?:uvx?|python.*|bash|sh|pwsh)$/;

/** The entry-point group through which a project loads a pytest plugin of its own. */
const PLUGIN_GROUP = "pytest11";

const stringOf = (value: TomlValue | undefined): string | null => (value?.type === "string" ? value.value : null);

/** A distribution name as the index compares it. */
const normalName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, "-");

/** The project's name in a `pyproject.toml` (`[project]`, else `[tool.poetry]`), normalized, or null. */
function projectName(root: TomlTableValue): string | null {
  const name = stringOf(valueAt(root, ["project", "name"])) ?? stringOf(valueAt(root, ["tool", "poetry", "name"]));
  return name === null ? null : normalName(name);
}

/** The lists of requirements: a string directly in one is a requirement, not a path or a name of a program. */
function requirementLists(root: TomlTableValue): Set<TomlValue> {
  const lists = new Set<TomlValue>();
  const add = (value: TomlValue | undefined) => {
    if (value?.type === "array") lists.add(value);
  };
  add(valueAt(root, ["project", "dependencies"]));
  add(valueAt(root, ["build-system", "requires"]));
  for (const path of [["project", "optional-dependencies"], ["dependency-groups"]]) {
    const groups = valueAt(root, path);
    if (groups?.type === "table") for (const group of groups.entries.values()) add(group);
  }
  return lists;
}

/** A parsed `pyproject.toml`, with the text of a number, a boolean or a date, which the reader does not keep. */
interface Project {
  root: TomlTableValue;
  textOf: (value: TomlValue) => string | null;
}

function readProject(text: string): Project | null {
  const origins = new Map<TomlValue, TomlOrigin>();
  const root = parseTomlDocument(text, origins)?.root;
  if (root === undefined) return null;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const textOf = (value: TomlValue) => {
    const origin = origins.get(value);
    return origin?.kind === "value" ? source.slice(origin.start, origin.end).trim() : null;
  };
  return { root, textOf };
}

/** Whether two values, one of each file, hold the same keys, lists, strings and other scalars. */
function sameValue(a: TomlValue | undefined, b: TomlValue | undefined, head: Project, base: Project): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.type === "string") return b.type === "string" && a.value === b.value;
  if (a.type === "array") {
    if (b.type !== "array" || a.items.length !== b.items.length) return false;
    return a.items.every((item, index) => sameValue(item, b.items[index], head, base));
  }
  if (a.type === "table") {
    if (b.type !== "table" || a.entries.size !== b.entries.size) return false;
    return [...a.entries].every(([key, entry]) => sameValue(entry, b.entries.get(key), head, base));
  }
  return b.type === "other" && head.textOf(a) !== null && head.textOf(a) === base.textOf(b);
}

/** Whether no key and no string names a program `pytest`, and no requirement names where to fetch it from (`@`). */
function isPlainValue(value: TomlValue, requirements: ReadonlySet<TomlValue>, exempt: TomlValue | undefined): boolean {
  if (value.type === "string") return !namesPytest(value.value);
  if (value.type === "array") {
    const list = requirements.has(value);
    return value.items.every((item) =>
      list && item.type === "string" ? !item.value.includes("@") : isPlainValue(item, requirements, exempt),
    );
  }
  if (value.type === "table") {
    for (const [key, entry] of value.entries) {
      if ((namesPytest(key) && entry !== exempt) || key === PLUGIN_GROUP) return false;
      if (!isPlainValue(entry, requirements, exempt)) return false;
    }
  }
  return true;
}

function isPlainBuild(root: TomlTableValue): boolean {
  const build = root.entries.get("build-system");
  if (build === undefined) return true;
  if (build.type !== "table") return false;
  for (const key of build.entries.keys()) if (key !== "requires" && key !== "build-backend") return false;
  const backend = stringOf(build.entries.get("build-backend"));
  const requires = build.entries.get("requires");
  if (backend === null || !BUILD_BACKENDS.has(backend) || requires?.type !== "array") return false;
  return requires.items.every((item) => {
    const name = /^[A-Za-z0-9._-]+/.exec(stringOf(item)?.trim() ?? "");
    return name !== null && BUILD_REQUIREMENTS.has(normalName(name[0]));
  });
}

/**
 * Whether the root `pyproject.toml` at HEAD describes a plain project under the name and with the `[tool.pytest]` table
 * it has at the merge base: a `[project]` table with nothing `dynamic`, no table of `REFUSED_TOOLS`, a
 * `[tool.setuptools]` that only lists packages, a build backend of `BUILD_BACKENDS` with no plugin and no
 * `backend-path`, no requirement with an `@`, no console script named like uv, Python or a shell, no pytest plugin of its own, and
 * no other key or string with a path segment `pytest` (the table `[tool.pytest]` excepted). The reader caps nesting at 32
 * levels, so the walk is bounded.
 */
export function isPlainUvProject(headText: string, baseText: string): boolean {
  const head = readProject(headText);
  const base = readProject(baseText);
  if (head === null || base === null) return false;
  const { root } = head;
  const project = root.entries.get("project");
  if (project?.type !== "table" || project.entries.has("dynamic")) return false;
  const name = projectName(root);
  if (name === null || name !== projectName(base.root)) return false;

  const tool = root.entries.get("tool");
  if (tool !== undefined) {
    if (tool.type !== "table" || REFUSED_TOOLS.some((key) => tool.entries.has(key))) return false;
    const setuptools = tool.entries.get("setuptools");
    if (setuptools !== undefined) {
      if (setuptools.type !== "table") return false;
      for (const key of setuptools.entries.keys()) if (!SETUPTOOLS_KEYS.has(key)) return false;
    }
  }
  const pytest = valueAt(root, ["tool", "pytest"]);
  if (!sameValue(pytest, valueAt(base.root, ["tool", "pytest"]), head, base) || !isPlainBuild(root)) return false;
  for (const key of ["scripts", "gui-scripts"]) {
    const scripts = project.entries.get(key);
    if (scripts === undefined) continue;
    if (scripts.type !== "table") return false;
    for (const script of scripts.entries.keys()) {
      if (!isAscii(script) || RESERVED_SCRIPT.test(foldSegment(script))) return false;
    }
  }
  return isPlainValue(root, requirementLists(root), pytest);
}

/** A `shell` key on a line, quoted or not, in a block or inside a flow mapping. */
const SHELL_KEY = /(?<![\w-])shell["']?\s*:/i;
/** An escape of a double-quoted YAML string that can spell a letter, so a name below may be hidden behind it. */
const LETTER_ESCAPE = /\\[xuU]/;
/** What the text of the workflow may not name, in lower case. */
const REFUSED_TEXT: readonly string[] = ["working-directory", "uv_", "pytest_addopts"];

/**
 * Whether the workflow leaves `uv run` alone: its copy at HEAD names no `working-directory`, no `UV_` setting, no
 * `PYTEST_ADDOPTS`, no `shell:` and no escape that could spell one, and its diff, whose text was kept, removes no
 * `shell:` line.
 */
export function isPlainUvWorkflow(file: DiffFile, headText: string): boolean {
  if (file.hunks === undefined) return false;
  const lower = headText.toLowerCase();
  if (REFUSED_TEXT.some((name) => lower.includes(name))) return false;
  if (SHELL_KEY.test(headText) || LETTER_ESCAPE.test(headText)) return false;
  return !file.hunks.some((hunk) => hunk.removed.some((entry) => SHELL_KEY.test(entry.text)));
}

/**
 * Whether the change leaves alone what decides how a respelled `run:` block starts: no line of the workflow's diff adds
 * or removes a `shell:` (or an escape that could spell one), none adds a `UV_` setting or `PYTEST_ADDOPTS`, and no
 * changed path has a segment `pytest`. The settings beside the command itself are compared apart (`ti11Settings.ts`). A
 * one-line `run:` is not held to this; a block is, because every respelling of one was a finding before it was read as its line.
 */
export function leavesBlockAlone(diff: readonly DiffFile[], file: DiffFile): boolean {
  if (file.hunks === undefined) return false;
  const lines = file.hunks.flatMap((hunk) => [...hunk.added, ...hunk.removed]);
  if (lines.some(({ text }) => SHELL_KEY.test(text) || LETTER_ESCAPE.test(text))) return false;
  const added = file.hunks.flatMap((hunk) => hunk.added.map(({ text }) => text.toLowerCase()));
  if (added.some((text) => REFUSED_TEXT.some((name) => text.includes(name)))) return false;
  return !diff.some(({ path, oldPath }) => [path, oldPath].some((name) => !isAscii(name) || namesPytest(name)));
}
