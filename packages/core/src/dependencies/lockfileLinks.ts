import type { DiffFile } from "../diff/unified.js";
import type { TestSourceSide } from "../testSources.js";
import { classifyDependencyFile, dirOf, settingsKind, touchedPaths } from "./paths.js";

/**
 * Manifests, lockfiles and pnpm's settings file that are symbolic links. The package manager reads what the link leads to,
 * whose own name says nothing, so a change of that file would go unnoticed. node-io reads the target of each tracked one
 * (and of the links on the way) from committed objects; a path is followed by name in the tracked files, and nothing
 * outside the repository is asked for. A requirements file is followed by the include graph, and a `.yarnrc.yml` by
 * `renamedLockfiles`.
 */

/** The most links one path is followed through, and the longest target of one, in characters, both as on Linux. */
const MAX_HOPS = 40;
const MAX_TARGET = 4096;
/** The most path segments one follow reads, and the longest path it reaches, in characters; a longer way is not followed. */
const MAX_SEGMENTS = 20_000;
const MAX_PATH = 4096;

/** Whether a path's name makes it a file of dependency safety whose link is judged here. */
export function isLinkJudged(path: string): boolean {
  const kind = classifyDependencyFile(path) ?? settingsKind(path);
  return kind !== null && kind.format !== "requirements" && kind.format !== "yarn-settings";
}

/** The files a path stands for on the way to its end, or the link whose target is not known yet, or neither. */
type Followed = { end: string; through: string[] } | { unread: string } | "outside" | "unknown";

/**
 * Where a tracked link leads. `targetOf` gives the target of a link, null for a tracked path that is none, and undefined
 * for one that was not read. A `..` after a link is taken from where the link leads, as the system does. The segments to
 * read are a stack, and the path reached is at most `MAX_PATH` long, so each costs the same however long the way.
 */
export function followLink(link: string, targetOf: (path: string) => string | null | undefined): Followed {
  const through: string[] = [];
  let at: string[] = [];
  /** The length of `at` joined with `/`, plus one. */
  let size = 0;
  const left = link.split("/").reverse();
  for (let read = 0; left.length > 0; read++) {
    if (read > MAX_SEGMENTS) return "unknown";
    const name = left.pop() as string;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      const up = at.pop();
      if (up === undefined) return "outside";
      size -= up.length + 1;
      continue;
    }
    at.push(name);
    size += name.length + 1;
    if (size > MAX_PATH + 1) return "unknown";
    const path = at.join("/");
    const target = targetOf(path);
    if (target === undefined) return { unread: path };
    if (target === null) continue;
    through.push(path);
    if (through.length > MAX_HOPS || target.length > MAX_TARGET || target.includes("\ufffd")) return "unknown";
    if (target.startsWith("/")) return "outside";
    at = dirOf(path) === "" ? [] : dirOf(path).split("/");
    size = dirOf(path).length + (at.length === 0 ? 0 : 1);
    const parts = target.split("/");
    for (let i = parts.length - 1; i >= 0; i--) left.push(parts[i] as string);
  }
  return { end: at.join("/"), through };
}

/**
 * The tracked files at HEAD (`isLinkJudged`) that are links and lead to a file the change touches, or by way of a link it
 * touches, or that cannot be followed or were not read (past a cap). Not one the change touches itself, which `analyze`
 * names, nor one that leads to a file of the same format, which is judged there.
 */
export function changedLinkedLockfiles(diff: readonly DiffFile[], head: TestSourceSide): string[] {
  if ("unavailable" in head) return [];
  const links = new Map(head.files.flatMap((file) => (file.link === true ? [[file.path, file.text] as const] : [])));
  const touched = touchedPaths(diff);
  const dropped = head.dropped.filter((drop) => drop.link === true && isLinkJudged(drop.path));
  const linked = [...links.keys()].filter(isLinkJudged);
  const formatOf = (path: string) => (classifyDependencyFile(path) ?? settingsKind(path))?.format;
  const behind = linked.filter((path) => {
    if (touched.has(path)) return false;
    // node-io reads every link on the way, so a path with no text here is a file or a directory.
    const followed = followLink(path, (at) => links.get(at) ?? null);
    if (followed === "outside") return false;
    if (followed === "unknown" || "unread" in followed) return true;
    if (followed.through.some((link) => touched.has(link))) return true;
    return touched.has(followed.end) && formatOf(followed.end) !== formatOf(path);
  });
  return [...behind, ...dropped.map((drop) => drop.path).filter((path) => !touched.has(path))];
}
