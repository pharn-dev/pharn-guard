import type { DiffFile } from "../diff/unified.js";
import { byCodeUnit } from "../text.js";
import type { DependencyEcosystem } from "./types.js";

/** What a manifest or lockfile path is, by name only. */
export type DependencyFileKind =
  | { ecosystem: "npm"; role: "manifest"; format: "package-json" }
  | { ecosystem: "npm"; role: "lock"; format: "package-lock" | "pnpm" | "yarn" }
  | { ecosystem: "npm"; role: "manifest"; format: "yarn-settings" | "pnpm-settings" }
  | { ecosystem: "pypi"; role: "manifest"; format: "requirements" | "pyproject" }
  | { ecosystem: "pypi"; role: "lock"; format: "poetry" | "uv" };

/** The npm lockfile names, in the order a directory's lockfile is looked for. */
export const NPM_LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"] as const;
/** The Python lockfile names read next to a pyproject.toml. */
export const PYTHON_LOCKFILES = ["poetry.lock", "uv.lock"] as const;

/** pnpm's lockfile. With its `git-branch-lockfile` setting a branch has one of its own, `pnpm-lock.<branch>.yaml`. */
export const PNPM_LOCKFILE = "pnpm-lock.yaml";
const isPnpmBranchLockfile = (base: string) => /^pnpm-lock\..+\.yaml$/s.test(base);

/** The directory of a repo-relative path, `""` for the root. */
export function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** A repo-relative path of a file in a directory (`""` for the root). */
export const joinPath = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);

/**
 * The kind of a manifest or lockfile, by basename at any depth, case-sensitive; never under a `node_modules` directory.
 * npm: `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, also of a branch, `yarn.lock`. Python:
 * `pyproject.toml`, `poetry.lock`, `uv.lock`, and a requirements file: a `.txt` basename that starts with
 * `requirements`, or any `.txt` file in a directory named `requirements`.
 */
export function classifyDependencyFile(path: string): DependencyFileKind | null {
  const segments = path.split("/");
  if (segments.includes("node_modules")) return null;
  const base = segments[segments.length - 1] as string;
  switch (base) {
    case "package.json":
      return { ecosystem: "npm", role: "manifest", format: "package-json" };
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return { ecosystem: "npm", role: "lock", format: "package-lock" };
    case "pnpm-lock.yaml":
      return { ecosystem: "npm", role: "lock", format: "pnpm" };
    case "yarn.lock":
      return { ecosystem: "npm", role: "lock", format: "yarn" };
    case "pyproject.toml":
      return { ecosystem: "pypi", role: "manifest", format: "pyproject" };
    case "poetry.lock":
      return { ecosystem: "pypi", role: "lock", format: "poetry" };
    case "uv.lock":
      return { ecosystem: "pypi", role: "lock", format: "uv" };
    default:
      break;
  }
  if (isPnpmBranchLockfile(base)) return { ecosystem: "npm", role: "lock", format: "pnpm" };
  const parent = segments.length >= 2 ? segments[segments.length - 2] : undefined;
  if (base.endsWith(".txt") && (base.startsWith("requirements") || parent === "requirements")) {
    return { ecosystem: "pypi", role: "manifest", format: "requirements" };
  }
  return null;
}

/**
 * The tracked lockfiles that may govern a manifest, nearest directory first: for package.json, the lockfiles of the
 * nearest directory (its own or an ancestor) that has one, and above a directory whose lockfiles are all new with the
 * change (`isNew`) those of the next one too, since the new ones do not show that no other governs it; for pyproject.toml, the poetry.lock and uv.lock beside it; a
 * requirements file has none.
 */
export function candidateLockfiles(
  manifest: string,
  ecosystem: DependencyEcosystem,
  format: string,
  tracked: ReadonlySet<string>,
  isNew: (path: string) => boolean = () => false,
): string[] {
  if (ecosystem === "pypi") {
    if (format !== "pyproject") return [];
    return PYTHON_LOCKFILES.map((name) => joinPath(dirOf(manifest), name)).filter((path) => tracked.has(path));
  }
  const found: string[] = [];
  let dir: string | null = dirOf(manifest);
  while (dir !== null) {
    const here = NPM_LOCKFILES.map((name) => joinPath(dir as string, name)).filter((path) => tracked.has(path));
    found.push(...here);
    if (!here.every(isNew)) return found;
    dir = dir === "" ? null : dirOf(dir);
  }
  return found;
}

/** Every tracked lockfile of an ecosystem in a manifest's directory or above it, nearest first. */
export function lockfilesAbove(
  manifest: string,
  ecosystem: DependencyEcosystem,
  tracked: ReadonlySet<string>,
): string[] {
  const names = ecosystem === "npm" ? NPM_LOCKFILES : PYTHON_LOCKFILES;
  const found: string[] = [];
  let dir: string | null = dirOf(manifest);
  while (dir !== null) {
    for (const name of names) if (tracked.has(joinPath(dir, name))) found.push(joinPath(dir, name));
    dir = dir === "" ? null : dirOf(dir);
  }
  return found;
}

/**
 * Whether a path is a `.yarnrc.yml`, the settings file of yarn 2 and later, at any depth, never under a `node_modules`
 * directory. yarn reads the one in the directory it runs in and in every directory above, so one at any depth can apply.
 */
export function isYarnRc(path: string): boolean {
  const segments = path.split("/");
  return segments[segments.length - 1] === ".yarnrc.yml" && !segments.includes("node_modules");
}

/** Whether a path is a `pnpm-workspace.yaml`, the settings file of pnpm, at any depth, never under a `node_modules`. */
function isPnpmWorkspace(path: string): boolean {
  const segments = path.split("/");
  return segments[segments.length - 1] === "pnpm-workspace.yaml" && !segments.includes("node_modules");
}

/** The kind of a settings file that can declare dependencies (settingsFiles.ts), or null. */
export function settingsKind(path: string): DependencyFileKind | null {
  if (isYarnRc(path)) return { ecosystem: "npm", role: "manifest", format: "yarn-settings" };
  return isPnpmWorkspace(path) ? { ecosystem: "npm", role: "manifest", format: "pnpm-settings" } : null;
}

/** Whether directory `dir` is `above` or below it. */
export const isWithin = (dir: string, above: string): boolean =>
  above === "" || dir === above || dir.startsWith(`${above}/`);

/** Whether a change puts a file at a path where the merge base had none: it adds the file, or renames one to it. */
export function newPaths(diff: readonly DiffFile[]): (path: string) => boolean {
  const added = new Set(
    diff.filter(({ status }) => status === "added" || status === "renamed").map(({ path }) => path),
  );
  return (path) => added.has(path);
}

/** Every path a diff touches, as a new or an old path. */
export function touchedPaths(diff: readonly DiffFile[]): Set<string> {
  const touched = new Set<string>();
  for (const file of diff) {
    touched.add(file.path);
    touched.add(file.oldPath);
  }
  return touched;
}

/**
 * The manifest and lockfile paths read on each side. The base side gets the old path of a modified, deleted or renamed
 * manifest or lockfile; the head side the path of an added, modified or renamed one, and the lockfiles in an ancestor
 * directory of a changed package.json (to see whether that lockfile governs it). A changed settings file (`settingsKind`)
 * is read on both sides too. `beside`, read at HEAD under caps of
 * their own (`DEPENDENCY_BESIDE_LIMITS`), are the untouched package.json beside a changed yarn.lock (its `resolutions`)
 * and every `.yarnrc.yml` of the repository, whatever the diff touches: one can give yarn's lockfile a name no other file
 * shows (see yarnRc.ts), and every tracked manifest, lockfile and `pnpm-workspace.yaml` that is a symbolic link (`isLink`),
 * whose text is then its target (see lockfileLinks.ts). Absent when none. Each list is de-duplicated and sorted.
 */
export function selectDependencyPaths(
  diff: readonly DiffFile[],
  repoFiles: readonly string[],
  isLink: (path: string) => boolean = () => false,
): { base: string[]; head: string[]; beside?: string[] } {
  const base = new Set<string>();
  const head = new Set<string>();
  const isBeside = (path: string) => {
    const kind = classifyDependencyFile(path) ?? settingsKind(path);
    return isYarnRc(path) || (isLink(path) && kind !== null && kind.format !== "requirements");
  };
  const beside = new Set<string>(diff.length === 0 ? [] : repoFiles.filter(isBeside));
  const tracked = new Set(repoFiles);
  const isNew = newPaths(diff);
  for (const file of diff) {
    if (file.status !== "deleted" && isYarnRc(file.path)) beside.add(file.path);
    if (
      (file.status === "modified" || file.status === "deleted" || file.status === "renamed") &&
      (classifyDependencyFile(file.oldPath) ?? settingsKind(file.oldPath)) !== null
    ) {
      base.add(file.oldPath);
    }
    if (file.status === "added" || file.status === "modified" || file.status === "renamed") {
      if (isPnpmWorkspace(file.path)) head.add(file.path);
      const kind = classifyDependencyFile(file.path);
      if (kind === null) continue;
      head.add(file.path);
      const manifest = joinPath(dirOf(file.path), "package.json");
      if (kind.format === "yarn" && tracked.has(manifest)) beside.add(manifest);
      if (kind.format === "pnpm" && file.status === "added") {
        const main = joinPath(dirOf(file.path), PNPM_LOCKFILE);
        if (main !== file.path && tracked.has(main)) base.add(main);
      }
      if (kind.role === "manifest" && kind.ecosystem === "npm") {
        for (const lock of candidateLockfiles(file.path, "npm", kind.format, tracked, isNew)) {
          if (dirOf(lock) !== dirOf(file.path)) head.add(lock);
        }
      }
    }
  }
  const more = [...beside].filter((path) => !head.has(path)).sort(byCodeUnit);
  return {
    base: [...base].sort(byCodeUnit),
    head: [...head].sort(byCodeUnit),
    ...(more.length === 0 ? {} : { beside: more }),
  };
}
