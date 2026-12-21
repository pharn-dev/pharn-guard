import {
  byCodeUnit,
  DEPENDENCY_BESIDE_LIMITS,
  type DiffLinkMode,
  followLink,
  isLinkJudged,
  type TestSources,
} from "@pharn-guard/core";
import type { GitBatchDeps } from "./gitBlobs.js";
import type { RunRevisions } from "./revisions.js";
import { readTestSources } from "./testSources.js";

/** The most reads: one for each link on the way from a lockfile, as many as the system follows. */
const MAX_READS = 40;
/** A target no path can have: the check then names the lockfile unread. */
const NOT_KNOWN = "\ufffd";

/**
 * The dependency sources with the targets of the links a linked lockfile leads through (`followLink`), read at HEAD from
 * committed objects. A lockfile's own target is there already. A link past the reads, or one a git call failed for, gets
 * a target that cannot be followed.
 */
export async function readLockfileLinks(
  deps: GitBatchDeps,
  options: { revisions: RunRevisions; links: ReadonlyMap<string, DiffLinkMode> | null; sources: TestSources },
): Promise<TestSources> {
  const { links, revisions, sources } = options;
  if (links === null || "unavailable" in sources.head) return sources;
  const known = new Map(sources.head.files.flatMap((file) => (file.link ? [[file.path, file.text] as const] : [])));
  const lockfiles = [...known.keys()].filter(isLinkJudged);
  const targets = new Map(known);
  const targetOf = (path: string) => (links.get(path) === "symlink" ? targets.get(path) : null);
  // Each round follows only the files whose way was not known to its end in the one before.
  let open = lockfiles;
  const missing = () => {
    const wanted = new Map<string, string>();
    for (const path of open) {
      const to = followLink(path, targetOf);
      if (typeof to === "object" && "unread" in to) wanted.set(path, to.unread);
    }
    open = [...wanted.keys()];
    return [...new Set(wanted.values())];
  };
  let wanted = missing();
  for (let reads = 0; wanted.length > 0 && reads < MAX_READS; reads++) {
    const head = wanted.sort(byCodeUnit);
    const more = await readTestSources(deps, {
      revisions,
      diff: [],
      select: () => ({ base: [], head }),
      limits: DEPENDENCY_BESIDE_LIMITS,
      decode: (bytes) => Buffer.from(bytes).toString("utf8"),
    });
    const read = new Map("unavailable" in more.head ? [] : more.head.files.map((file) => [file.path, file.text]));
    for (const path of head) targets.set(path, read.get(path) ?? NOT_KNOWN);
    wanted = missing();
  }
  for (const path of wanted) targets.set(path, NOT_KNOWN);
  const added = [...targets].filter(([path]) => !known.has(path));
  if (added.length === 0) return sources;
  const files = [...sources.head.files, ...added.map(([path, text]) => ({ path, text, link: true as const }))];
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return { base: sources.base, head: { files, dropped: sources.head.dropped } };
}
