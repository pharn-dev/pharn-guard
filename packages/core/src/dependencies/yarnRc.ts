import type { DiffFile } from "../diff/unified.js";
import type { TestSourceDropReason, TestSourceSide } from "../testSources.js";
import { dirOf, isWithin, isYarnRc, touchedPaths } from "./paths.js";
import { parseYamlTree } from "./pnpmLock.js";
import { UNICODE_BLANK } from "./yarnLock.js";

const SETTING = "lockfileFilename";
const LOCKFILE = "yarn.lock";

const basename = (path: string) => (path.split(/[/\\]/).pop() as string).toLowerCase();

/** The escapes of a double-quoted text that can hide a letter: of a character by its number, and of a line's end. */
const SPELLS_LETTERS = /\\[xuU\r\n]/;

/** The content lines of a document that is empty, or an empty mapping: yarn runs with its defaults. */
const EMPTY = new Set(["", "---", "{}", "---\n{}", "--- {}", "null", "~"]);

/**
 * What a `.yarnrc.yml` calls yarn's lockfile (yarn 2 and 3): null for `yarn.lock`, also when it sets nothing, else the file
 * name in lower case, or `unknown` when the text may set one this reader cannot tell. A YAML key spells the setting's name
 * in one piece or with an escape, so a text with neither sets nothing, however it is written. One with content and no
 * colon is no mapping (see `linkTarget`), and yarn takes a setting under a `__proto__` key as the file's own. After a
 * `yarn lockfile v1` comment yarn reads the file by another grammar, and a blank only `trim()` cuts is part of the name.
 */
export function yarnLockfileName(text: string): { name: string } | "unknown" | null {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!body.includes(SETTING) && !SPELLS_LETTERS.test(body)) {
    if (body.includes(":")) return null;
    const lines = body.split(/[\r\n]/).map((line) => line.trim());
    return EMPTY.has(lines.filter((line) => line !== "" && !line.startsWith("#")).join("\n")) ? null : "unknown";
  }
  if (UNICODE_BLANK.test(body) || /#\s+yarn\s+lockfile\s+v1/i.test(body)) return "unknown";
  const root = parseYamlTree(body);
  const keys = [...(root?.children?.keys() ?? [])];
  if (root === null || keys.some((key) => key.includes("\\") || key === "__proto__")) return "unknown";
  const node = root.children?.get(SETTING);
  if (node === undefined) return null;
  const { value } = node;
  if (node.children === null && value === LOCKFILE) return null;
  // `${NAME:-…}` takes the name from the environment.
  const name = basename(value);
  return node.children !== null || value.includes("$") || ["", ".", ".."].includes(name) ? "unknown" : { name };
}

/** The longest target of a symbolic link, in characters. */
const MAX_LINK = 4096;

/** The files of the repository, and the directories they are in. */
interface Tracked {
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

function trackedEntries(paths: Iterable<string>): Tracked {
  const files = new Set(paths);
  const dirs = new Set<string>();
  for (const path of files) for (let dir = dirOf(path); dir !== "" && !dirs.has(dir); dir = dirOf(dir)) dirs.add(dir);
  return { files, dirs };
}

/**
 * Where a file's text leads when the file may be a symbolic link, whose text in git is its target: a path in the
 * repository, or null for one that cannot be told. Undefined for a text that is no target. The settings a text starts with
 * have a colon, and a comment a `#`, before any `/`; a target has one there only when a file or directory of that name is
 * beside the link.
 */
function linkTarget(text: string, from: string, tracked: Tracked): string | null | undefined {
  if (text.length > MAX_LINK) return undefined;
  const parts = from === "" ? [] : from.split("/");
  const segments = text.split("/");
  const first = segments[0] as string;
  const beside = [...parts, first].join("/");
  if (segments.length === 1 || /[:#]/.test(first)) {
    if (!tracked.files.has(beside) && !tracked.dirs.has(beside)) return undefined;
  }
  let next = 0;
  for (; segments[next] === ".." || segments[next] === "."; next++) {
    if (segments[next] === ".." && parts.pop() === undefined) return null;
  }
  const rest = segments.slice(next);
  if (rest.some((part) => part === "" || part === "." || part === "..")) return null;
  const target = [...parts, ...rest].join("/");
  // A path through a file goes through another link.
  for (let dir = dirOf(target); dir !== ""; dir = dirOf(dir)) if (tracked.files.has(dir)) return null;
  return target;
}

/** A `.yarnrc.yml` at HEAD that gives yarn's lockfile another name, or that may, and why the lockfile goes unread. */
export interface RenamedLockfile {
  path: string;
  reason: TestSourceDropReason | "unavailable" | "unparsable";
  /** Whether the change itself touches the settings file or the lockfile it names. */
  touched: boolean;
}

/**
 * The `.yarnrc.yml` files at HEAD that point yarn at a lockfile the check does not read. `touched` is set when the diff
 * changes the settings file, or any file of the name it gives (in any directory: yarn resolves it from the project it runs
 * in), and always when the name cannot be told, as for a file that was not read. One that is not at HEAD sets nothing, and
 * one that is a symbolic link to another sets what that one does.
 */
export function renamedLockfiles(
  diff: readonly DiffFile[],
  head: TestSourceSide,
  repoFiles: readonly string[],
): RenamedLockfile[] {
  const changed = new Set(diff.filter((file) => file.status !== "deleted").map((file) => file.path));
  const paths = [...new Set([...repoFiles, ...changed])].filter(isYarnRc);
  if (paths.length === 0 || diff.length === 0) return [];
  const tracked = trackedEntries([...repoFiles, ...changed]);
  if ("unavailable" in head) {
    return paths
      .filter((path) => changed.has(path))
      .map((path) => ({ path, reason: "unavailable" as const, touched: true }));
  }
  const texts = new Map(head.files.map((file) => [file.path, file.text]));
  const dropped = new Map(head.dropped.map((drop) => [drop.path, drop.reason]));
  const names = new Set([...touchedPaths(diff)].map(basename));
  const nameIn = (path: string, text: string) => {
    const target = linkTarget(text, dirOf(path), tracked);
    if (target === undefined) return yarnLockfileName(text);
    const linked = target === null || !isYarnRc(target) ? undefined : texts.get(target);
    if (linked === undefined || linkTarget(linked, dirOf(target as string), tracked) !== undefined) return "unknown";
    return yarnLockfileName(linked);
  };
  const found: RenamedLockfile[] = [];
  for (const path of paths) {
    const text = texts.get(path);
    if (text === undefined) {
      const reason = dropped.get(path) ?? "missing";
      if (reason !== "missing") found.push({ path, reason, touched: true });
      continue;
    }
    const set = nameIn(path, text);
    if (set === null) continue;
    found.push({
      path,
      reason: "unparsable",
      touched: changed.has(path) || set === "unknown" || names.has(set.name),
    });
  }
  return found;
}

/** Whether a `.yarnrc.yml` is in a manifest's directory or above it, so yarn reads it there. */
export const appliesTo = (rc: string, manifest: string): boolean => isWithin(dirOf(manifest), dirOf(rc));
