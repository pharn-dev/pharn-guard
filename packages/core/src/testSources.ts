import type { DiffFile } from "./diff/unified.js";
import { rootCoverageFilesBySide } from "./testConfig/rootCoverage.js";
import { isSnapFile, isTestFile } from "./testFiles.js";
import { byCodeUnit } from "./text.js";

/** Why a selected test or test-config file has no text in the sources. */
export type TestSourceDropReason =
  | "too-large"
  | "over-file-cap"
  | "over-total-cap"
  | "binary"
  | "missing"
  | "unsafe-path";

/** The drop reasons, in the order the read plan tries them. */
export const TEST_SOURCE_DROP_REASONS: readonly TestSourceDropReason[] = [
  "too-large",
  "over-file-cap",
  "over-total-cap",
  "binary",
  "missing",
  "unsafe-path",
];

/** The text of one test or test-config file at one revision. */
export interface TestSourceFile {
  path: string;
  text: string;
  /** Set only for a file the dependency check reads at HEAD that is a symbolic link: the text is then its target. */
  link?: true;
}

/** A selected file whose text was not kept, and why. */
export interface TestSourceDrop {
  path: string;
  reason: TestSourceDropReason;
  /** Set only for a path the dependency check reads at HEAD that is a submodule, which has no text there. */
  submodule?: true;
  /** Set only for a path the dependency check reads at HEAD that is a symbolic link. */
  link?: true;
}

/** One side (base or head) of the test sources: why it could not be read, or the files kept and the files dropped. */
export type TestSourceSide = { unavailable: string } | { files: TestSourceFile[]; dropped: TestSourceDrop[] };

/**
 * The text of the test and test-config files a change touches, at the merge base and at HEAD. `files` and `dropped`
 * are each sorted by path in code-unit order, and a path is in exactly one of them.
 */
export interface TestSources {
  base: TestSourceSide;
  head: TestSourceSide;
}

/** At most this many files are read per side. */
export const MAX_TEST_SOURCE_FILES = 200;
/** A file larger than this many bytes is not read. */
export const MAX_TEST_SOURCE_FILE_BYTES = 524288;
/** At most this many bytes are read per side, counting the files that turn out to be binary. */
export const MAX_TEST_SOURCE_TOTAL_BYTES = 16777216;

/** The caps of one read plan: files per side, bytes per file and bytes per side. */
export interface TestSourceReadLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}

/** The caps of the test sources (and of the P13 sources, which use the same reader). */
export const TEST_SOURCE_LIMITS: TestSourceReadLimits = {
  files: MAX_TEST_SOURCE_FILES,
  fileBytes: MAX_TEST_SOURCE_FILE_BYTES,
  totalBytes: MAX_TEST_SOURCE_TOTAL_BYTES,
};

/**
 * The caps of the dependency sources (A13): lockfiles are large, so one file may be as large as a whole side, 32 MiB,
 * with at most 100 files and 32 MiB per side. A file past a cap is not read, is named in `dependencies.unread` and makes
 * `DEPENDENCY_CHECK_INCOMPLETE` an error (CORE-100).
 */
export const DEPENDENCY_SOURCE_LIMITS: TestSourceReadLimits = {
  files: 100,
  fileBytes: 33_554_432,
  totalBytes: 33_554_432,
};

/**
 * The caps of the files the dependency check reads beside the touched ones, whatever the change touches (`.yarnrc.yml`
 * files, and the package.json beside a yarn.lock): small files, apart so that they take no room from the touched ones. A
 * `.yarnrc.yml` past one is named in `dependencies.unread`, an error.
 */
export const DEPENDENCY_BESIDE_LIMITS: TestSourceReadLimits = {
  files: 1000,
  fileBytes: 1_048_576,
  totalBytes: 8_388_608,
};

/**
 * The caps of the files the dependency check reads for what requirements files include: the untouched requirements files at
 * HEAD, read to see what they include, and the included files. They are small, and a repository of samples has a few
 * thousand.
 */
export const REQUIREMENT_FILE_LIMITS: TestSourceReadLimits = {
  files: 10_000,
  fileBytes: 33_554_432,
  totalBytes: 33_554_432,
};

/**
 * The caps of the targets of earlier symbolic links, read when a change adds or edits one: a target longer than Linux
 * follows is not read, and one that is not read leaves only the link's mode known.
 */
export const LINK_TARGET_LIMITS: TestSourceReadLimits = {
  files: 10_000,
  fileBytes: 4096,
  totalBytes: 8_388_608,
};

/** How many includes deep the files requirements files include are read; one below that is named unread. */
export const MAX_INCLUDE_DEPTH = 10;

/**
 * The caps of the workspace package manifests the dependency lookups ask for (`siblingManifests`): a package.json or
 * pyproject.toml is small, and one that is not read only means its package is looked up.
 */
export const SIBLING_MANIFEST_LIMITS: TestSourceReadLimits = {
  files: 100,
  fileBytes: 1_048_576,
  totalBytes: 8_388_608,
};

const TEST_CONFIG_PREFIXES: readonly string[] = [
  "vitest.config.",
  "vite.config.",
  "vitest.workspace.",
  "jest.config.",
  "playwright.config.",
];
const TEST_CONFIG_NAMES: ReadonlySet<string> = new Set([
  "pytest.ini",
  "pyproject.toml",
  "setup.cfg",
  "tox.ini",
  "conftest.py",
  "package.json",
  ".coveragerc",
]);

/**
 * Whether a path is a test-config file, by basename at any depth, case-sensitive: a basename that starts with
 * `vitest.config.`, `vite.config.`, `vitest.workspace.`, `jest.config.` or `playwright.config.` and has at least one
 * more character,
 * or starts with `.mocharc`, or is exactly `pytest.ini`, `pyproject.toml`, `setup.cfg`, `tox.ini`, `conftest.py`,
 * `package.json` or `.coveragerc`. By name only: it reads no file.
 */
export function isTestConfigFile(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  if (TEST_CONFIG_NAMES.has(basename)) return true;
  if (basename.startsWith(".mocharc")) return true;
  return TEST_CONFIG_PREFIXES.some((prefix) => basename.length > prefix.length && basename.startsWith(prefix));
}

const isTestSource = (path: string) => !isSnapFile(path) && (isTestFile(path) || isTestConfigFile(path));

/**
 * The paths whose text is read on each side. The base side gets the old path of a modified, deleted or renamed entry,
 * the head side the path of an added, modified or renamed entry, each only when that path itself is a test file or a
 * test-config file, and never a snapshot (`.snap`) file: no signal reads one. Each side is de-duplicated and sorted in
 * code-unit order, so the entry order never matters. With `repoFiles` given and the diff touching a root coverage.py file
 * (`rootCoverageFilesBySide`), the root coverage.py files of each side join the selection, touched or not: TI09 needs
 * all five to know which one coverage.py reads. Without `repoFiles` the result is the one above.
 */
export function selectTestSourcePaths(
  diff: readonly DiffFile[],
  repoFiles?: readonly string[],
): { base: string[]; head: string[] } {
  const base = new Set<string>();
  const head = new Set<string>();
  const root = repoFiles === undefined ? null : rootCoverageFilesBySide(diff, repoFiles);
  for (const path of root?.base ?? []) base.add(path);
  for (const path of root?.head ?? []) head.add(path);
  for (const file of diff) {
    if (
      (file.status === "modified" || file.status === "deleted" || file.status === "renamed") &&
      isTestSource(file.oldPath)
    ) {
      base.add(file.oldPath);
    }
    if (
      (file.status === "added" || file.status === "modified" || file.status === "renamed") &&
      isTestSource(file.path)
    ) {
      head.add(file.path);
    }
  }
  return { base: [...base].sort(byCodeUnit), head: [...head].sort(byCodeUnit) };
}

/**
 * Whether a path must never be written to git's stdin as `<oid>:<path>`: it has a control character (U+0000 to
 * U+001F, U+007F, U+0080 to U+009F), is empty, starts with `/`, or has an empty, `.` or `..` segment. A real git diff
 * names no such path except through a control character; the segment rule keeps `<oid>:./x` and `<oid>:../x`, which git
 * resolves against the working directory, from reaching a blob the name does not say.
 */
export function isUnsafeTestSourcePath(path: string): boolean {
  if (path === "" || path.startsWith("/")) return true;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

/** The type and size in bytes of a git object, as `git cat-file --batch-check` reports them. */
export interface TestSourceObject {
  type: string;
  size: number;
}

const isSetList = (
  value: ReadonlySet<string> | readonly ReadonlySet<string>[],
): value is readonly ReadonlySet<string>[] => Array.isArray(value);

/**
 * Decides from object types and sizes alone which files are read. `objects` maps each safe path to its object, or to
 * null when it is absent at that revision. Paths are taken in code-unit order and each gets the first outcome that
 * applies: `unsafe-path`; `missing` (no entry, null, or not a blob); `too-large`; `over-file-cap` once
 * `MAX_TEST_SOURCE_FILES` files are planned; `over-total-cap` when the running total is tripped or this file would
 * take it past `MAX_TEST_SOURCE_TOTAL_BYTES`, which trips it for every later path. Otherwise the file is read and its
 * size is added to the total. Paths are taken in code-unit order, except that the paths in `first` (when given) are
 * taken before all others, each group in code-unit order, so the other paths cannot use up the caps ahead of them.
 * `first` is one set, or an array of sets taken as tiers in order: a path takes the first tier that holds it, each tier
 * in code-unit order, then the rest. `read` and `dropped` are each returned in path order whatever the order they were
 * planned in.
 */
export function planTestSourceReads(
  paths: readonly string[],
  objects: ReadonlyMap<string, TestSourceObject | null>,
  limits: TestSourceReadLimits = TEST_SOURCE_LIMITS,
  first?: ReadonlySet<string> | readonly ReadonlySet<string>[],
): { read: string[]; dropped: TestSourceDrop[] } {
  const read: string[] = [];
  const dropped: TestSourceDrop[] = [];
  let total = 0;
  let tripped = false;
  const unique = [...new Set(paths)].sort(byCodeUnit);
  const tiers: readonly ReadonlySet<string>[] = first === undefined ? [] : isSetList(first) ? first : [first];
  const ordered = tiers.every((tier) => tier.size === 0)
    ? unique
    : [
        ...tiers.flatMap((tier, i) =>
          unique.filter((path) => tier.has(path) && !tiers.slice(0, i).some((t) => t.has(path))),
        ),
        ...unique.filter((path) => !tiers.some((tier) => tier.has(path))),
      ];
  for (const path of ordered) {
    if (isUnsafeTestSourcePath(path)) {
      dropped.push({ path, reason: "unsafe-path" });
      continue;
    }
    const object = objects.get(path);
    if (object === undefined || object === null || object.type !== "blob") {
      dropped.push({ path, reason: "missing" });
    } else if (object.size > limits.fileBytes) {
      dropped.push({ path, reason: "too-large" });
    } else if (read.length >= limits.files) {
      dropped.push({ path, reason: "over-file-cap" });
    } else if (tripped || total + object.size > limits.totalBytes) {
      tripped = true;
      dropped.push({ path, reason: "over-total-cap" });
    } else {
      total += object.size;
      read.push(path);
    }
  }
  if (ordered !== unique) {
    read.sort(byCodeUnit);
    dropped.sort((a, b) => byCodeUnit(a.path, b.path));
  }
  return { read, dropped };
}

/** Both sides unavailable for one reason. */
export function unavailableTestSources(reason: string): TestSources {
  return { base: { unavailable: reason }, head: { unavailable: reason } };
}
