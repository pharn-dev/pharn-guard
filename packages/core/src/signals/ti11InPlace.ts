import type { DiffFile, DiffHunk, DiffLineText } from "../diff/unified.js";
import type { TestSources } from "../testSources.js";
import { readPackageScripts } from "./packageScripts.js";
import { type ChangedPaths, changedPaths, pytestNamesChangedPath } from "./ti11Arguments.js";
import {
  foldSegment,
  isPlainTree,
  isPlainUvProject,
  isPlainUvWorkflow,
  leavesBlockAlone,
  migratesPoetryToUv,
} from "./ti11PoetryToUv.js";
import type { InPlaceContext, ScriptTable } from "./ti11SameRun.js";
import { keyValue, stripComment } from "./yamlLines.js";

/**
 * What TI11's in-place rule reads besides the pair of lines: the pairing of removed and added lines, the one-line `run:`
 * reader, and the gates that withdraw an excuse (package-manager config, the workflow's own text, Python project files and
 * their one exception, `ti11PoetryToUv.ts`).
 */

/**
 * The root package-manager config files. A pull request that touches one changes what `npm run`, `pnpm run` or
 * `yarn run` executes (an npm `script-shell`, yarn's `yarnPath` and plugins, a pnpm hook or setting), so no script is
 * resolved. Exact membership of the root path.
 */
export const PACKAGE_MANAGER_CONFIG: ReadonlySet<string> = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmfile.cjs",
  "pnpm-workspace.yaml",
]);

/** The directory of yarn's own files (releases, plugins); a path under it is a package-manager config file too. */
export const PACKAGE_MANAGER_CONFIG_DIR = ".yarn/";

/**
 * The environment settings a workflow's text may name to change a package manager: an `env:` key or a `$GITHUB_ENV`
 * write such as `npm_config_script_shell`. Matched case-insensitively as text.
 */
export const PACKAGE_MANAGER_ENV: readonly string[] = ["npm_config_", "yarn_", "pnpm_config_"];

/**
 * The Python project files: they declare the project's console scripts (`[project.scripts]`,
 * `[tool.poetry.scripts]`, `entry_points`), and `uv run` and `poetry run` build and run the project's own environment,
 * where such a script can take the name `pytest`. The lock and tool config files of uv and poetry are here too: they
 * decide what that environment installs. Matched on the last path segment, at any depth, whatever the diff did to it.
 */
export const PYTHON_PROJECT_FILES: ReadonlySet<string> = new Set([
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "uv.lock",
  "uv.toml",
  "poetry.lock",
  "poetry.toml",
]);

/**
 * The suffixes of a root-level file `python` can import as a module (source, bytecode, extension). `python -m` puts the
 * working directory first on `sys.path`, so such a file added, modified or renamed in shadows any import of its name,
 * pytest's own and its plugins' included. Matched on a path with no `/`.
 */
export const ROOT_PYTHON_MODULE_SUFFIXES: readonly string[] = [".py", ".pyc", ".so", ".pyd"];

/**
 * The module names `python -m` imports, which a file of the pull request can shadow because `python -m` puts the
 * working directory first on `sys.path`: a last segment `<name>.py` or a directory segment `<name>`, at any depth.
 */
export const PYTHON_MODULE_SHADOWS: ReadonlySet<string> = new Set(["pytest", "unittest"]);

/** A removed line and the added line at its position, and the file-wide index of their changed block. */
export interface InPlacePartner {
  partner: DiffLineText;
  block: number;
}

/**
 * The in-place pairs of a file's hunks. Inside one hunk, a changed block is the removed lines and the added lines that
 * have the same number of unchanged lines before them in the hunk: `line - oldStart - (index among removed)` for a
 * removed line and `line - newStart - (index among added)` for an added one. Lines of one block pair n-th removed to
 * n-th added; lines of different hunks or blocks never pair, and a removed line with no added line at its position is
 * not in `partners`. `partners` is keyed by the removed entry object and `blocks[i]` holds the added lines of block `i`
 * (a block that has both removed and added lines). One pass per hunk; a hunk whose block number goes negative or down
 * for a later line pairs nothing.
 */
export function inPlacePairs(hunks: readonly DiffHunk[]): {
  partners: Map<DiffLineText, InPlacePartner>;
  blocks: DiffLineText[][];
} {
  const partners = new Map<DiffLineText, InPlacePartner>();
  const blocks: DiffLineText[][] = [];
  for (const hunk of hunks) {
    const removedAt = blockNumbers(hunk.removed, hunk.oldStart);
    const addedAt = blockNumbers(hunk.added, hunk.newStart);
    if (removedAt === null || addedAt === null) continue;
    let r = 0;
    let a = 0;
    while (r < removedAt.length && a < addedAt.length) {
      const at = removedAt[r] as number;
      const other = addedAt[a] as number;
      if (at < other) {
        r++;
      } else if (at > other) {
        a++;
      } else {
        let rEnd = r;
        while (rEnd < removedAt.length && removedAt[rEnd] === at) rEnd++;
        let aEnd = a;
        while (aEnd < addedAt.length && addedAt[aEnd] === at) aEnd++;
        const block = blocks.length;
        blocks.push(hunk.added.slice(a, aEnd));
        for (let k = 0; k < Math.min(rEnd - r, aEnd - a); k++) {
          partners.set(hunk.removed[r + k] as DiffLineText, { partner: hunk.added[a + k] as DiffLineText, block });
        }
        r = rEnd;
        a = aEnd;
      }
    }
  }
  return { partners, blocks };
}

/** The number of unchanged lines before each line of one side of a hunk, or null when it is negative or goes down. */
export function blockNumbers(lines: readonly DiffLineText[], start: number): number[] | null {
  const numbers: number[] = [];
  let previous = 0;
  for (const [index, entry] of lines.entries()) {
    const number = entry.line - start - index;
    if (!Number.isInteger(number) || number < previous) return null;
    numbers.push(number);
    previous = number;
  }
  return numbers;
}

/** A block-scalar header (`|`, `>-`, `|2`): the `run:` value is on the following lines, not on this one. */
const BLOCK_SCALAR = /^[|>][+-]?\d*[+-]?$/;

/** Whether a value is a block-scalar header (see `BLOCK_SCALAR`). */
export function isBlockScalarHeader(value: string): boolean {
  return BLOCK_SCALAR.test(value);
}

/** The value of a one-line `run:` step (`run: npm test` or `- run: npm test`), or null for anything else. */
export function oneLineRunCommand(text: string): string | null {
  const match = /^(?:-\s+)?run\s*:\s*(.+)$/.exec(stripComment(text));
  if (match === null) return null;
  const value = (match[1] as string).trim();
  return value === "" || isBlockScalarHeader(value) ? null : value;
}

/** Whether the diff touches a root package-manager config file (any status, binary included). */
function touchesPackageManagerConfig(diff: readonly DiffFile[]): boolean {
  const isConfig = (path: string) => PACKAGE_MANAGER_CONFIG.has(path) || path.startsWith(PACKAGE_MANAGER_CONFIG_DIR);
  return diff.some((file) => isConfig(file.path) || isConfig(file.oldPath));
}

/** Whether a path is a Python project file or can shadow the module `python -m` imports. */
export function isPythonGatePath(path: string): boolean {
  const segments = path.split("/");
  const last = segments[segments.length - 1] as string;
  if (PYTHON_PROJECT_FILES.has(last)) return true;
  if (last.endsWith(".py") && PYTHON_MODULE_SHADOWS.has(last.slice(0, -3))) return true;
  return segments.slice(0, -1).some((segment) => PYTHON_MODULE_SHADOWS.has(segment));
}

/**
 * Whether a path the diff leaves in the tree is a module the working directory supplies to any import: a root-level
 * file with a suffix of `ROOT_PYTHON_MODULE_SUFFIXES`, or the `__init__.py` of a root-level package (`<dir>/__init__.py`).
 */
export function isRootPythonModule(path: string): boolean {
  if (!path.includes("/")) return ROOT_PYTHON_MODULE_SUFFIXES.some((suffix) => path.endsWith(suffix));
  const segments = path.split("/");
  return segments.length === 2 && segments[1] === "__init__.py";
}

/**
 * Whether the diff opens the Python gate: it touches a path of `isPythonGatePath` (either side, any status), or adds,
 * modifies or renames into a root-level module (`isRootPythonModule`, the new path only; a deleted file shadows nothing).
 */
function touchesPythonGate(diff: readonly DiffFile[]): boolean {
  return diff.some(
    (entry) =>
      isPythonGatePath(entry.path) ||
      isPythonGatePath(entry.oldPath) ||
      (entry.status !== "deleted" && isRootPythonModule(entry.path)),
  );
}

/**
 * The programs a Python command names. `uv run <name>` starts a file or a directory of that name in the working directory
 * first. A directory named `python` is an ordinary folder of a repository, so for the interpreters only a file counts.
 */
const PYTHON_RUNNERS: ReadonlySet<string> = new Set(["pytest", "tox", "nox"]);
const PYTHON_INTERPRETERS: ReadonlySet<string> = new Set(["python", "python3"]);

/**
 * Whether the root of the repository holds a file or directory named like a program a respelled Python command starts,
 * added by this change or there before it (CORE-1607). A name is read as a file system that ignores case reads it.
 */
function holdsRunnerFile(diff: readonly DiffFile[], repoFiles: readonly string[]): boolean {
  const names = (path: string) => {
    const slash = path.indexOf("/");
    const root = foldSegment(slash === -1 ? path : path.slice(0, slash));
    return PYTHON_RUNNERS.has(root) || (slash === -1 && PYTHON_INTERPRETERS.has(root));
  };
  return diff.some((entry) => entry.status !== "deleted" && names(entry.path)) || repoFiles.some(names);
}

/**
 * The context the in-place rule reads for each workflow file. Every part is computed lazily, on first need, and at
 * most once: the config gate and the root scripts once per call (the root `package.json` is the same for every file),
 * the file gate once per workflow file, the Python gate once per call.
 *
 * `scripts()` is null for every file when the diff touches a root package-manager config file, and null for a file
 * unless `sources.head` is readable and holds `package.json` (read by `readPackageScripts`) and the file's own head copy,
 * and that copy names no `working-directory` and, case-insensitively, no `npm_config_`, `yarn_` or `pnpm_config_`. The
 * script table, with its memos, is shared by every file of the call. `workingDirectoryChanged()` is true for a file whose
 * diff adds or removes a `working-directory:` line, and then no pair of it is the same run, a direct command included.
 * All these gates only withdraw an excuse.
 *
 * `poetryToUv()` is the one exception to the Python gate (`ti11PoetryToUv.ts`): the diff is a move from Poetry to uv, the
 * tree and the root `pyproject.toml` at HEAD are plain, and so is the file's own head copy. The first three are read once
 * per call, the last once per file. Without the sources or `repoFiles` it is false.
 *
 * `wholeDiff` is the change with the files the merge base marks `linguist-vendored`, which `diff` leaves out. Only what a
 * `run:` block and a move from Poetry to uv are held to reads it, so a marked `conftest.py` hides nothing there.
 */
export function inPlaceContexts(
  diff: readonly DiffFile[],
  sources: TestSources | undefined,
  repoFiles: readonly string[] = [],
  wholeDiff: readonly DiffFile[] = diff,
): (file: DiffFile) => InPlaceContext {
  let configTouched: boolean | undefined;
  let table: ScriptTable | null | undefined;
  let python: boolean | undefined;
  let configAnywhere: boolean | undefined;
  let pythonAnywhere: boolean | undefined;
  let migration: boolean | undefined;
  let changed: ChangedPaths | undefined;
  const blockGate = new Map<DiffFile, boolean>();
  const uvGate = new Map<DiffFile, boolean>();
  const fileGate = new Map<string, boolean>();
  const directoryGate = new Map<DiffFile, boolean>();
  const directoryChanged = (file: DiffFile): boolean => {
    let held = directoryGate.get(file);
    if (held === undefined) {
      const keyed = (entry: DiffLineText) => keyValue(entry.text)?.key === "working-directory";
      held = (file.hunks ?? []).some((hunk) => hunk.added.some(keyed) || hunk.removed.some(keyed));
      directoryGate.set(file, held);
    }
    return held;
  };

  const headFiles = () => (sources !== undefined && "files" in sources.head ? sources.head.files : null);
  const headText = (path: string) => headFiles()?.find((file) => file.path === path)?.text;
  const plainMigration = (): boolean => {
    if (!migratesPoetryToUv(wholeDiff) || !isPlainTree(repoFiles)) return false;
    const head = headText("pyproject.toml");
    const base =
      sources !== undefined && "files" in sources.base
        ? sources.base.files.find((file) => file.path === "pyproject.toml")?.text
        : undefined;
    return head !== undefined && base !== undefined && isPlainUvProject(head, base);
  };
  const rootTable = (): ScriptTable | null => {
    if (table !== undefined) return table;
    table = null;
    const text = headFiles()?.find((file) => file.path === "package.json")?.text;
    const scripts = text === undefined ? null : readPackageScripts(text);
    // Repeated `scripts` or script keys are ambiguous across runners (`node --run` vs npm/pnpm): fail closed.
    if (scripts !== null && !scripts.hasDuplicates) table = { scripts, step: new Map(), resolved: new Map() };
    return table;
  };
  const fileAllowed = (path: string): boolean => {
    const held = fileGate.get(path);
    if (held !== undefined) return held;
    const text = headFiles()?.find((file) => file.path === path)?.text;
    const lower = text?.toLowerCase();
    const allowed =
      text !== undefined &&
      lower !== undefined &&
      !text.includes("working-directory") &&
      !PACKAGE_MANAGER_ENV.some((name) => lower.includes(name));
    fileGate.set(path, allowed);
    return allowed;
  };

  const scriptsOf = (file: DiffFile): ScriptTable | null => {
    configTouched ??= touchesPackageManagerConfig(diff);
    if (configTouched || !fileAllowed(file.path)) return null;
    return rootTable();
  };

  return (file) => ({
    scripts: () => scriptsOf(file),
    blockScripts: () => {
      configAnywhere ??= touchesPackageManagerConfig(wholeDiff);
      return configAnywhere ? null : scriptsOf(file);
    },
    pythonTouched: () => {
      python ??= touchesPythonGate(diff) || holdsRunnerFile(diff, repoFiles);
      return python;
    },
    poetryToUv: () => {
      let held = uvGate.get(file);
      if (held === undefined) {
        migration ??= plainMigration();
        const text = migration ? headText(file.path) : undefined;
        held = text !== undefined && isPlainUvWorkflow(file, text);
        uvGate.set(file, held);
      }
      return held;
    },
    blockLeftAlone: () => {
      let held = blockGate.get(file);
      if (held === undefined) {
        held = leavesBlockAlone(wholeDiff, file);
        blockGate.set(file, held);
      }
      return held;
    },
    pythonTouchedAnywhere: () => {
      pythonAnywhere ??= touchesPythonGate(wholeDiff) || holdsRunnerFile(wholeDiff, repoFiles);
      return pythonAnywhere;
    },
    namesChangedPath: (command) => {
      changed ??= changedPaths(wholeDiff);
      return pytestNamesChangedPath(command, changed);
    },
    workingDirectoryChanged: () => directoryChanged(file),
  });
}
