import type { DiffFile } from "../diff/unified.js";
import type { TestSourceSide } from "../testSources.js";
import { classifyDependencyFile, dirOf, touchedPaths } from "./paths.js";

/**
 * Lockfiles that are symbolic links. The package manager reads what the link leads to, whose own name says nothing, so a
 * change of that file would go unnoticed. node-io reads the target of each tracked one (and of the links on the way) from
 * committed objects; a path is followed by name in the tracked files, and nothing outside the repository is asked for.
 */

/** The most links one path is followed through, and the longest target of one, in characters, both as on Linux. */
const MAX_HOPS = 40;
const MAX_TARGET = 4096;

/** Whether a path's name makes it a lockfile. */
export const isLockfile = (path: string): boolean => classifyDependencyFile(path)?.role === "lock";

/** The files a path stands for on the way to its end, or the link whose target is not known yet, or neither. */
type Followed = { end: string; through: string[] } | { unread: string } | "outside" | "unknown";

/**
 * Where a tracked link leads. `targetOf` gives the target of a link, null for a tracked path that is none, and undefined
 * for one that was not read. A `..` after a link is taken from where the link leads, as the system does.
 */
export function followLink(link: string, targetOf: (path: string) => string | null | undefined): Followed {
  const through: string[] = [];
  let at: string[] = [];
  let left = link.split("/");
  while (left.length > 0) {
    const name = left[0] as string;
    left = left.slice(1);
    if (name === "" || name === ".") continue;
    if (name === "..") {
      if (at.pop() === undefined) return "outside";
      continue;
    }
    at.push(name);
    const path = at.join("/");
    const target = targetOf(path);
    if (target === undefined) return { unread: path };
    if (target === null) continue;
    through.push(path);
    if (through.length > MAX_HOPS || target.length > MAX_TARGET || target.includes("\ufffd")) return "unknown";
    if (target.startsWith("/")) return "outside";
    at = dirOf(path) === "" ? [] : dirOf(path).split("/");
    left = [...target.split("/"), ...left];
  }
  return { end: at.join("/"), through };
}

/**
 * The tracked lockfiles at HEAD that are links and lead to a file the change touches, or by way of a link it touches, or
 * that cannot be followed. Not one the change touches itself, which is judged by its name, nor one that leads to another
 * lockfile of the same format, which is judged there.
 */
export function changedLinkedLockfiles(diff: readonly DiffFile[], head: TestSourceSide): string[] {
  if ("unavailable" in head) return [];
  const links = new Map(head.files.flatMap((file) => (file.link === true ? [[file.path, file.text] as const] : [])));
  const lockfiles = [...links.keys()].filter(isLockfile);
  if (lockfiles.length === 0) return [];
  const touched = touchedPaths(diff);
  return lockfiles.filter((path) => {
    if (touched.has(path)) return false;
    // node-io reads every link on the way, so a path with no text here is a file or a directory.
    const followed = followLink(path, (at) => links.get(at) ?? null);
    if (followed === "outside") return false;
    if (followed === "unknown" || "unread" in followed) return true;
    if (followed.through.some((link) => touched.has(link))) return true;
    const isJudged = classifyDependencyFile(followed.end)?.format === classifyDependencyFile(path)?.format;
    return touched.has(followed.end) && !isJudged;
  });
}
