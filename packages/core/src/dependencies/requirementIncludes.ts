import type { DiffFile } from "../diff/unified.js";
import { MAX_INCLUDE_DEPTH, type TestSourceDropReason, type TestSourceSide, type TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { classifyDependencyFile } from "./paths.js";
import { canHideIncludes, includeIdentity, includesOf, setuptoolsIncludes } from "./pythonManifest.js";
import type { RequirementInclude } from "./types.js";

/**
 * The files a requirements file includes with `-r` or `-c`, which pip and uv read whatever they are called. A file whose
 * own name makes it a requirements file is judged by that name; one called anything else (`deps.in`) is judged here, when
 * a requirements file at HEAD reaches it. So is one with the name of another manifest or a lockfile: that name's reader
 * looks for other things in it. The lists a pyproject.toml has setuptools read (`setuptoolsIncludes`) count as files it
 * includes. Pure: node-io reads the files `requirementGraph` asks for, from committed
 * objects, and puts them beside the touched manifests; the check then builds the same graph from the same texts.
 *
 * A path is followed in the tree of the tracked files as the system follows it on disk, symbolic links included, so it
 * can only end at a committed file or be reported: nothing outside the repository is asked for. Whatever ends the search
 * before it has an answer (a bound, a file without its text, a name that cannot be matched) leaves a file in `unread`, and
 * the check fails: it never counts as a path at which there is nothing.
 */

/** The most parts of include paths one graph follows. Links can make a few files lead to any number of places. */
const MAX_STEPS = 4_000_000;

/** The most links one path is followed through, and the longest target of one, in characters, both as on Linux. */
const MAX_HOPS = 40;
const MAX_TARGET = 4096;

/** What stands for bytes that are no UTF-8, in the list of the tracked files and in a text alike. */
const UNKNOWN_BYTES = "\ufffd";

/** Whether a path's name makes it a requirements file. */
export function isRequirementsFile(path: string): boolean {
  return classifyDependencyFile(path)?.format === "requirements";
}

/** Whether a path's name makes it a pyproject.toml, which can have setuptools read lists of requirements. */
const isPyproject = (path: string): boolean => classifyDependencyFile(path)?.format === "pyproject";

/** The reader of a file's includes. */
type ReadAs = "requirements" | "pyproject";

/** A directory of the repository, or a tracked path in it: a file, a symbolic link or a submodule. */
interface Entry {
  id: number;
  name: string;
  up: Entry | null;
  /** The whole path of a tracked one, and empty for a directory. */
  path: string;
  /** What a directory holds; null for a tracked path. */
  entries: Map<string, Entry> | null;
  /** The same by `looseName`, with `unknown` for a name two of them have; built when a name is not found. */
  loose?: Map<string, Entry | "unknown">;
}

/**
 * Where a path leads: an entry that is no link, `outside` the repository, or `absent`, at nothing that is tracked. The
 * other two are no answers: a file on the way has no text (`unread`, where that file is noted), or the search ended at a
 * bound or at a name that cannot be matched (`unknown`, for which the file with the include is noted).
 */
type Place = Entry | "outside" | "absent" | "unread" | "unknown";

/**
 * A directory by its path as text, with no link in it looked up: `l/..` is the directory `l` is in, also when `l` is a
 * link to another one. Where it leads is kept beside it.
 */
interface TextPath {
  id: number;
  up: TextPath;
  place: Place;
  next: Map<string, TextPath>;
}

function treeOf(paths: Iterable<string>): Entry {
  let count = 0;
  const root: Entry = { id: count++, name: "", up: null, path: "", entries: new Map() };
  for (const path of paths) {
    const names = path.split("/");
    const last = names.length - 1;
    let at = root;
    names.forEach((name, i) => {
      const known = at.entries?.get(name);
      const next = known ?? {
        id: count++,
        name,
        up: at,
        path: i === last ? path : "",
        entries: i === last ? null : new Map(),
      };
      if (known === undefined) at.entries?.set(name, next);
      at = next;
    });
  }
  return root;
}

/** A name as a system compares it for which letter case and the way an accent is written do not count (macOS, Windows). */
const looseName = (name: string) => name.normalize("NFC").toLowerCase();

/** The entry of a directory that has the name on such a system only. */
function looselyNamed(directory: Entry, name: string): Entry | "unknown" | undefined {
  if (directory.loose === undefined) {
    directory.loose = new Map();
    for (const [known, entry] of directory.entries ?? []) {
      const key = looseName(known);
      directory.loose.set(key, directory.loose.has(key) ? "unknown" : entry);
    }
  }
  return directory.loose.get(looseName(name));
}

/** Whether a path names a place no directory of the repository leads to: an absolute one, or a `file:` URL. */
const isElsewhere = (path: string) => /^(?:[/\\]|[A-Za-z]:[/\\]|file:)/i.test(path);

/**
 * What is known of one tracked path: its text and whether that is the target of a link, that it is a submodule, or why it
 * has no text.
 */
type Read = { text: string; link: boolean } | "submodule" | { dropped: TestSourceDropReason } | undefined;

/** What the includes of one side come to. */
interface Reached {
  /** The included files, each with whether every include of it is a `-c`. */
  files: Map<string, boolean>;
  /** The includes that lead outside the repository, by `outsideKey`, with the file and the line each is in. */
  outside: Map<string, { path: string; line: number }>;
  /** The requirements files, by name, that are a link to nothing in the repository. */
  strayLinks: Set<string>;
  /**
   * The files that were asked for and have no text: why, or null when nobody has read them yet. And the files with an
   * include that cannot be followed for certain.
   */
  unread: Map<string, UnreadReason | null>;
}

type UnreadReason = TestSourceDropReason | "unparsable";

const outsideKey = (path: string, include: RequirementInclude) => `${path}\u0000${includeIdentity(include)}`;

/**
 * Follows the includes of one side from its requirements files and the pyproject.toml files. pip 26 opens an include by its path as text with the `..`
 * taken out, older pips and uv by the path itself, so where the two lead to different places both are followed. A file
 * opened from two directories is read for its includes from each.
 */
function reach(
  tree: Entry,
  roots: readonly string[],
  read: (path: string) => Read,
  includesIn: (text: string, as: ReadAs) => readonly RequirementInclude[] | null,
): Reached {
  const out: Reached = { files: new Map(), outside: new Map(), strayLinks: new Set(), unread: new Map() };
  let steps = 0;

  /** The text of a file, or undefined, noted as unread. */
  const textOf = (path: string): { text: string; link: boolean } | undefined => {
    const got = read(path);
    if (typeof got === "object" && "text" in got) return got;
    if (!out.unread.has(path)) out.unread.set(path, typeof got === "object" ? got.dropped : null);
    return undefined;
  };

  const linked = new Map<Entry, Place>();
  /** What the system opens at an entry: the entry, or where its link leads. */
  const opened = (entry: Entry, hops: number): Place => {
    if (entry.entries !== null) return entry;
    const known = linked.get(entry);
    if (known !== undefined) return known;
    // The files of a submodule are in another repository.
    if (read(entry.path) === "submodule") return "outside";
    const got = textOf(entry.path);
    if (got === undefined) return "unread";
    if (!got.link) return entry;
    if (hops >= MAX_HOPS || got.text.length > MAX_TARGET) return "unknown";
    let place: Place = got.text.startsWith("/") ? "outside" : (entry.up as Entry);
    for (const name of got.text.split("/")) place = step(place, name, hops + 1);
    // Only an answer is kept: from another link the same one can be within the bound.
    if (place !== "unread" && place !== "unknown") linked.set(entry, place);
    return place;
  };
  /** One more name of a path, as the system takes it. */
  const step = (place: Place, name: string, hops = 0): Place => {
    steps++;
    if (typeof place === "string" || name === "" || name === ".") return place;
    if (place.entries === null) return "absent";
    if (name === "..") return place.up ?? "outside";
    if (name.includes(UNKNOWN_BYTES)) return "unknown";
    const next = place.entries.get(name) ?? looselyNamed(place, name) ?? "absent";
    return typeof next === "string" ? next : opened(next, hops);
  };

  let count = 0;
  const above = { id: count++, place: "outside" as const, next: new Map() } as unknown as TextPath;
  above.up = above;
  const top: TextPath = { id: count++, up: above, place: tree, next: new Map() };
  /** One more name of a path as text. */
  const beside = (at: TextPath, name: string): TextPath => {
    steps++;
    if (name === "" || name === ".") return at;
    if (name === "..") return at.up;
    const known = at.next.get(name);
    if (known !== undefined) return known;
    const next: TextPath = { id: count++, up: at, place: step(at.place, name), next: new Map() };
    at.next.set(name, next);
    return next;
  };
  const texts = new Map<Entry, TextPath>([[tree, top]]);
  const textPathOf = (directory: Entry): TextPath => {
    const missing: Entry[] = [];
    let at = directory;
    while (!texts.has(at)) {
      missing.push(at);
      at = at.up as Entry;
    }
    for (const each of missing.reverse()) texts.set(each, beside(texts.get(each.up as Entry) as TextPath, each.name));
    return texts.get(directory) as TextPath;
  };

  /** A file as it was opened: from a directory by its path as text, as the system has it, or both when they agree. */
  interface Opened {
    file: Entry;
    as: ReadAs;
    text: TextPath | null;
    place: Entry | null;
    depth: number;
  }
  const queue: Opened[] = [];
  const seen = new Set<string>();
  const open = (next: Opened) => {
    const key = `${next.as}:${next.file.id}:${next.text?.id ?? ""}:${next.place?.id ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (next.depth <= MAX_INCLUDE_DEPTH) queue.push(next);
    else out.unread.set(next.file.path, "over-file-cap");
  };

  /** Where an include of an opened file leads, and from where the file there is opened. */
  const lead = (from: Opened, file: string): Array<Omit<Opened, "file" | "as" | "depth"> & { to: Place }> => {
    if (isElsewhere(file)) return [{ to: "outside", text: null, place: null }];
    const names = file.split("/");
    while (names.length > 0 && (names.at(-1) === "" || names.at(-1) === ".")) names.pop();
    const name = names.pop();
    if (name === undefined || name === "..") return [];
    let text = from.text;
    let place: Place | null = from.place;
    for (const each of names) {
      if (text !== null) text = beside(text, each);
      if (place !== null) place = step(place, each);
    }
    const byText = text === null ? null : step(text.place, name);
    const byPlace = place === null ? null : step(place, name);
    const at = place === null || typeof place === "string" ? null : place;
    if (byText !== null && byText === byPlace && text?.place === place) return [{ to: byText, text, place: at }];
    return [
      ...(byText === null ? [] : [{ to: byText, text, place: null }]),
      ...(byPlace === null ? [] : [{ to: byPlace, text: null, place: at }]),
    ];
  };

  for (const path of roots) {
    const as: ReadAs = isPyproject(path) ? "pyproject" : "requirements";
    // One that is no text holds no table; one past a cap may.
    const got = as === "pyproject" ? read(path) : undefined;
    if (got === "submodule" || (typeof got === "object" && "dropped" in got && !got.dropped.startsWith("over-")))
      continue;
    let entry = tree;
    for (const name of path.split("/")) entry = entry.entries?.get(name) ?? entry;
    const to = entry.path === path ? opened(entry, 0) : "unknown";
    if (to === "unknown") out.unread.set(path, "unsafe-path");
    if (to === "unknown" || to === "unread") continue;
    if (typeof to === "string" || to.entries !== null) {
      if (as === "requirements") out.strayLinks.add(path);
      continue;
    }
    if (to !== entry && as === "requirements" && !isRequirementsFile(to.path)) out.files.set(to.path, false);
    const directory = entry.up as Entry;
    open({ file: to, as, text: textPathOf(directory), place: directory, depth: 0 });
  }
  for (let i = 0; i < queue.length; i++) {
    const from = queue[i] as Opened;
    const { path } = from.file;
    const got = textOf(path);
    if (got === undefined) continue;
    const includes = includesIn(got.text, from.as);
    if (includes === null) out.unread.set(path, "unparsable");
    for (const include of includes ?? []) {
      if (steps > MAX_STEPS) {
        out.unread.set(path, "over-total-cap");
        return out;
      }
      let leads = lead(from, include.file);
      // A `\` separates directories on Windows, and only there: where nothing has the name with it.
      if (include.file.includes("\\") && leads.every(({ to }) => to === "absent")) {
        leads = lead(from, include.file.replaceAll("\\", "/"));
      }
      for (const { to, text, place } of leads) {
        if (to === "outside") out.outside.set(outsideKey(path, include), { path, line: include.line });
        if (to === "unknown") out.unread.set(path, "unsafe-path");
        if (typeof to === "string" || to.entries !== null) continue;
        if (!isRequirementsFile(to.path)) {
          out.files.set(to.path, (out.files.get(to.path) ?? true) && include.include === "constraints");
        }
        open({ file: to, as: "requirements", text, place, depth: from.depth + 1 });
      }
    }
  }
  return out;
}

/** An included file the change touches or newly includes, judged like a requirements file. */
export interface IncludedRequirements {
  path: string;
  /** Its path at the merge base when it was installed there too; null when every entry is new to the install. */
  basePath: string | null;
  /** Whether it is only ever included with `-c`: its entries then install nothing by themselves. */
  constraint: boolean;
}

/** What the includes of a change come to, as far as the sources hold the files. */
export interface RequirementGraph {
  included: IncludedRequirements[];
  /** The includes that lead outside the repository and did not at the merge base. */
  outside: Array<{ path: string; line: number }>;
  /**
   * The files reached at HEAD, touched or not, that have no text, so what they include is not known, and the requirements
   * files that became a link to nothing in the repository. `unparsable` for one whose text does not show what it includes.
   */
  unread: Array<{ path: string; reason: UnreadReason }>;
  /** The files whose text is not in the sources yet, by side. */
  base: string[];
  head: string[];
}

/** What stays the same when a graph is built again with more texts: the trees, and the includes of each text. */
export interface RequirementGraphMemo {
  trees?: { base: Entry; head: Entry };
  includes: Map<string, readonly RequirementInclude[] | null>;
  /** The same for the texts of pyproject.toml files. */
  projects?: Map<string, readonly RequirementInclude[] | null>;
}

const EMPTY: RequirementGraph = { included: [], outside: [], unread: [], base: [], head: [] };

/**
 * The included files of a change. A side's graph starts at its requirements files and pyproject.toml files, by name, and follows the includes of
 * every file reached. A file counts as a constraint only when every include of it is a `-c`: pip goes by the last
 * include, so an `-r` in a constraints file installs. The untouched requirements files matter only to a change that
 * touches a path that is no requirements file by name, or a link, or whose own requirements files include one; an
 * untouched file has the same text on both sides.
 */
export function requirementGraph(
  diff: readonly DiffFile[],
  repoFiles: readonly string[],
  sources: TestSources,
  memo: RequirementGraphMemo = { includes: new Map() },
): RequirementGraph {
  if ("unavailable" in sources.base || "unavailable" in sources.head) return EMPTY;
  const touched = new Map(diff.filter((file) => file.status !== "deleted").map((file) => [file.path, file]));
  const before = new Map(diff.filter((file) => file.status !== "added").map((file) => [file.oldPath, file]));
  const known = { base: readsOf(sources.base), head: readsOf(sources.head) };
  const readAtHead = (path: string): Read => {
    const mode = touched.get(path)?.linkMode;
    if (mode === "submodule") return mode;
    const got = known.head.get(path);
    return typeof got === "object" && "text" in got && mode === "symlink" ? { text: got.text, link: true } : got;
  };
  // A file the change does not touch was the same at the merge base, and a submodule it moves to another commit was one.
  const readAtBase = (path: string): Read => {
    const change = before.get(path);
    if (change === undefined) return readAtHead(path);
    return change.linkMode === "submodule" && change.status === "modified" ? "submodule" : known.base.get(path);
  };
  memo.projects ??= new Map();
  const { includes, projects } = memo;
  const includesIn = (text: string, as: ReadAs) => {
    const kept = as === "pyproject" ? projects : includes;
    const parsed = kept.get(text);
    if (parsed !== undefined) return parsed;
    const listed = as === "pyproject" ? setuptoolsIncludes(text) : canHideIncludes(text) ? null : includesOf(text);
    const found = listed && [...new Map(listed.map((include) => [includeIdentity(include), include])).values()];
    kept.set(text, found);
    return found;
  };

  const isRelevant = diff.some((file) => {
    if (file.status === "deleted") return false;
    if (!isRequirementsFile(file.path) || file.linkMode !== undefined) return true;
    const got = readAtHead(file.path);
    return typeof got === "object" && "text" in got && (got.link || includesIn(got.text, "requirements")?.length !== 0);
  });
  if (!isRelevant) return EMPTY;

  const wasThere = repoFiles.filter((path) => !touched.has(path));
  memo.trees ??= { base: treeOf([...wasThere, ...before.keys()]), head: treeOf(repoFiles) };
  const isRoot = (path: string) => isRequirementsFile(path) || isPyproject(path);
  const baseRoots = [...wasThere, ...before.keys()].filter(isRoot);
  const base = reach(memo.trees.base, baseRoots, readAtBase, includesIn);
  const head = reach(memo.trees.head, repoFiles.filter(isRoot), readAtHead, includesIn);

  const oldPath = (path: string) => touched.get(path)?.oldPath ?? path;
  const included: IncludedRequirements[] = [];
  for (const [path, constraint] of head.files) {
    const change = touched.get(path);
    const old = change?.status === "added" ? null : oldPath(path);
    const was = old === null ? undefined : isRequirementsFile(old) ? false : base.files.get(old);
    const installed = was === false || (was === true && constraint);
    if (change === undefined && installed) continue;
    included.push({ path, basePath: installed ? old : null, constraint });
  }
  const outside: RequirementGraph["outside"] = [];
  for (const [key, at] of head.outside) {
    const identity = key.slice(key.indexOf("\u0000") + 1);
    const was = (of: string) => base.outside.has(`${oldPath(at.path)}\u0000${of}`);
    // An `-r` that became a `-c` brings in less than before.
    if (!was(identity) && !was(identity.replace(/^constraints:/, "requirements:"))) outside.push(at);
  }
  const unread = new Map<string, UnreadReason>();
  for (const [path, reason] of head.unread) {
    // Most repositories with an untouched pyproject.toml have no such table: one nobody read yet is only asked for, and one
    // that is no TOML (a template) builds nothing, so setuptools reads no list from it either.
    if ((reason === null || reason === "unparsable") && isPyproject(path) && !touched.has(path)) continue;
    unread.set(path, reason ?? "missing");
  }
  for (const path of head.strayLinks) if (!base.strayLinks.has(path)) unread.set(path, "unsafe-path");
  const wanted = { base: new Set<string>(), head: new Set<string>() };
  for (const [path, reason] of head.unread) if (reason === null) wanted.head.add(path);
  for (const [path, reason] of base.unread) if (reason === null) wanted[before.has(path) ? "base" : "head"].add(path);
  const inOrder = (a: { path: string }, b: { path: string }) => byCodeUnit(a.path, b.path);
  return {
    included: included.sort(inOrder),
    outside: outside.sort(inOrder),
    unread: [...unread].map(([path, reason]) => ({ path, reason })).sort(inOrder),
    base: [...wanted.base].sort(byCodeUnit),
    head: [...wanted.head].sort(byCodeUnit),
  };
}

function readsOf(side: Exclude<TestSourceSide, { unavailable: string }>): Map<string, Read> {
  return new Map<string, Read>([
    ...side.files.map((file) => [file.path, { text: file.text, link: file.link === true }] as const),
    ...side.dropped.map((drop) => [drop.path, drop.submodule ? "submodule" : { dropped: drop.reason }] as const),
  ]);
}
