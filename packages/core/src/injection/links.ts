import type { DiffFile, DiffLinkMode } from "../diff/unified.js";
import type { InjectionSignalId } from "../policy/types.js";
import {
  foldCase,
  hasMarkdownExtension,
  instructionKindOf,
  isAgentLoaded,
  isInLoadAllRulesDir,
  isInSkillDir,
} from "./paths.js";
import {
  isAgentDirectory,
  isInScope,
  isUnnamedAgentFile,
  missingSignals,
  type PathRules,
  signalsAt,
  TEXT_SIGNALS,
} from "./scope.js";

/**
 * Symbolic links and submodules a change puts where an agent reads instructions. The diff shows a link's target path or
 * a submodule's commit id, never the text an agent then reads. Decided from the link's target, the tracked paths and
 * their modes: no file is read and no link is followed on disk.
 */

/** Most files below linked directories one run looks at; a link past it counts as one the scan cannot judge. */
export const MAX_LINKED_FILES = 200_000;
/** Most characters of their paths, where they stand and as the link shows them; a link past it counts the same way. */
export const MAX_LINKED_CHARS = 20_000_000;
/** Most links of one change, one behind the other, that are followed by their targets; a longer chain counts as hidden. */
export const MAX_LINK_CHAIN = 8;

/** What the judge knows of the repository and of the change. Every path is repo-relative. */
export interface LinkContext {
  /** The tracked paths at the head, the changed ones included. */
  files: readonly string[];
  /** The links and submodules this change adds, edits or renames, by path: the added line of a link is its target. */
  changed?: ReadonlyMap<string, DiffFile>;
  /** The mode of each tracked link and submodule, when it is known. */
  modes?: ReadonlyMap<string, DiffLinkMode>;
  /** Whether this change hides what an agent reads in the file. */
  hides?: (path: string) => boolean;
}

/** One name on the way to a link, for `isBehindExemptLink`. */
interface LinkName {
  isLink: boolean;
  below: Map<string, LinkName>;
}

/** Where a link's target leads: a repo-relative path, or, when the text alone does not say, its last name (or null). */
type Target = { path: string } | { path: null; name: string | null };

/**
 * The repo-relative path a link's target names. The text alone does not say it for an absolute target, one that leaves
 * the repository, and a `..` after a name (the name may itself be a link, and then `..` leads elsewhere).
 */
function resolveTarget(link: string, target: string): Target {
  const unknown: Target = { path: null, name: null };
  if (target === "" || target.includes("\0") || target.includes("\uFFFD")) return unknown;
  const segments = link.split("/").slice(0, -1);
  let outside = target.startsWith("/");
  let name: string | null = null;
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (name !== null) return unknown;
      if (segments.length === 0) outside = true;
      segments.pop();
      continue;
    }
    name = segment;
    segments.push(segment);
  }
  return outside ? { path: null, name } : { path: segments.join("/") };
}

/**
 * Whether an agent opens the file only when another file names it: one below a skill directory that is not Markdown (a
 * script, data), not an agent file by its own name (`.goosehints`) and not in a rules directory loaded whole.
 */
function isReadOnDemand(path: string): boolean {
  const segments = foldCase(path).split("/");
  const name = segments.pop() ?? "";
  return (
    (segments.includes("skills") || isInSkillDir(path)) &&
    !hasMarkdownExtension(path) &&
    instructionKindOf(name) === null &&
    !isInLoadAllRulesDir(path)
  );
}

/** The directory of a path, without its slash. */
function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * A judge of the links of one run: the signals that would read what an agent finds at the link and that never read it
 * where it stands; none when the link is fine.
 *
 * - A submodule is never fine at a path an agent reads (`signalsAt`).
 * - A link to a tracked file is fine when every signal that reads the link's path reads the target's path too, so
 *   `CLAUDE.md` may lead to `AGENTS.md`, and not to `notes.txt` or a file under `fixtures/`. A file a skill reads on
 *   demand (a script) needs only the signals that read every kind of file, unless this change hides it.
 * - A link to a tracked directory is judged by the agent files it makes: each tracked file below the target, under the
 *   link's path, by the same rules, so `.claude/skills/x` may lead to `.agents/skills/x`. A link with a Markdown name must
 *   lead to a file: a link to it counts as one to a page.
 * - A link or a submodule below or at the target is judged where the link shows it. This change's own links are followed
 *   by their targets. Of an earlier one only the mode is known: it counts where an agent loads a file or a directory,
 *   and not inside a skill. A link to an earlier submodule counts wherever that stands, and so does one to an earlier
 *   link that no run judged by its name (`PathRules.before`).
 * - A link to anything else (nothing tracked, a path in a submodule, outside the repository) is judged like a submodule.
 *   At a path that is no agent's it counts when it may lead to an agent file the scan leaves out (`fixtures/x/AGENTS.md`),
 *   and so does one that leads to an earlier link in an exempt directory, which no run judged.
 */
export function createLinkJudge(
  { files, changed = new Map(), modes = new Map(), hides = () => false }: LinkContext,
  rules: PathRules,
): (file: DiffFile, mode: DiffLinkMode) => readonly InjectionSignalId[] {
  let tracked: { set: ReadonlySet<string>; sorted: readonly string[] } | undefined;
  let leftOut: { any: boolean; directories: ReadonlySet<string> } | undefined;
  const agentDirectories = new Map<string, boolean>();
  let exemptLinks: LinkName | undefined;
  let visits = 0;
  let characters = 0;

  /** The index of the first tracked path at or after `prefix`, in code-unit order. */
  const lowerBound = (sorted: readonly string[], prefix: string): number => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((sorted[middle] as string) < prefix) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  /** What counts for a link that leads nowhere known from a path that is no agent's; `name` is its target's last name. */
  const leadsToLeftOut = (name: string | null): readonly InjectionSignalId[] => {
    if (leftOut === undefined) {
      const paths = files.filter((path) =>
        [rules, rules.before].some((each) => isAgentLoaded(path, each.known) && !isInScope(path, each)),
      );
      const directories = new Set(paths.flatMap((path) => foldCase(path).split("/").slice(0, -1)));
      leftOut = { any: paths.length > 0, directories };
    }
    return (name === null ? leftOut.any : leftOut.directories.has(foldCase(name))) ? TEXT_SIGNALS : [];
  };

  /** What counts for an earlier link, of which only the mode is known, where no agent reads: none if a run judged it. */
  const leadsFromExempt = (path: string): readonly InjectionSignalId[] =>
    modes.get(path) === "symlink" && rules.before.exemptTree(path) ? leadsToLeftOut(null) : [];

  /**
   * Whether a link in an exempt directory, new or earlier, stands above the path, so that the tracked paths do not say
   * what is there. Any other link was judged by itself. One walk down a tree of their names, whatever their number.
   */
  const isBehindExemptLink = (path: string): boolean => {
    if (exemptLinks === undefined) {
      exemptLinks = { isLink: false, below: new Map() };
      const newer = [...changed].filter(([, file]) => file.linkMode === "symlink").map(([link]) => link);
      const older = [...modes].filter(([link, mode]) => mode === "symlink" && !changed.has(link)).map(([link]) => link);
      for (const link of [...newer, ...older]) {
        if (!rules.before.exemptTree(link)) continue;
        let name = exemptLinks;
        for (const segment of link.split("/")) {
          const next = name.below.get(segment) ?? { isLink: false, below: new Map() };
          name.below.set(segment, next);
          name = next;
        }
        name.isLink = true;
      }
    }
    let name: LinkName | undefined = exemptLinks;
    for (const segment of path.split("/")) {
      name = name.below.get(segment);
      if (name === undefined) return false;
      if (name.isLink) return true;
    }
    return false;
  };

  /** Whether an agent may load the file as instructions, a README of an agent directory included. */
  const mayLoad = (path: string): boolean => {
    if (isAgentLoaded(path)) return true;
    if (!hasMarkdownExtension(path)) return false;
    const parent = parentOf(path);
    let found = agentDirectories.get(parent);
    if (found === undefined) {
      found = isAgentDirectory(parent);
      agentDirectories.set(parent, found);
    }
    return found;
  };

  /** The signals that read a regular file at `seen` and not at `path`, where it stands. */
  const missingAt = (path: string, seen: string): InjectionSignalId[] =>
    missingSignals(path, seen, rules, isReadOnDemand(seen) && !hides(path));

  /** The signals missing for the link `file` when an agent finds it at `seen`, behind the links of `before`. */
  const follow = (
    file: DiffFile,
    seen: string,
    mode: DiffLinkMode,
    before: readonly string[],
  ): readonly InjectionSignalId[] => {
    const all = signalsAt(seen, rules);
    if (mode === "submodule" || before.includes(file.path)) return all;
    const chain = [...before, file.path];
    const unknown = (name: string | null): readonly InjectionSignalId[] =>
      all.length > 0 ? all : leadsToLeftOut(name);
    if (before.length > MAX_LINK_CHAIN) return unknown(null);
    const [line] = file.addedText ?? [];
    if (line === undefined || file.addedText?.length !== 1 || file.addedTextCut === true) return unknown(null);
    const resolved = resolveTarget(file.path, line.text);
    if (resolved.path === null) return unknown(resolved.name);
    const target = resolved.path;

    tracked ??= { set: new Set(files), sorted: [...new Set(files)].sort() };
    const { set, sorted } = tracked;
    const isDirectory = (path: string): boolean =>
      path === "" || (sorted[lowerBound(sorted, `${path}/`)] ?? "").startsWith(`${path}/`);
    // The diff reader drops a line end and a carriage return before it, so a target that ends in one reads the same.
    if (["\n", "\r", "\r\n"].some((end) => set.has(target + end) || isDirectory(target + end))) return unknown(null);

    if (set.has(target)) {
      const next = changed.get(target);
      if (next?.linkMode !== undefined) return follow(next, seen, next.linkMode, chain);
      if (all.length === 0) return leadsFromExempt(target);
      // A link of an earlier change with a name in scope was judged by that name, so `a/CLAUDE.md` may lead to it.
      if (modes.get(target) === "submodule" || (modes.has(target) && !isInScope(target, rules.before))) return all;
      if (isInScope(seen, rules)) return missingAt(target, seen);
      return isUnnamedAgentFile(seen, rules) ? [] : all;
    }
    if (!isDirectory(target)) {
      return unknown(isBehindExemptLink(target) ? null : target.slice(target.lastIndexOf("/") + 1));
    }
    if (hasMarkdownExtension(seen)) return all;
    const prefix = target === "" ? "" : `${target}/`;
    const found = new Set<InjectionSignalId>();
    for (let i = lowerBound(sorted, prefix); i < sorted.length; i++) {
      const child = sorted[i] as string;
      if (!child.startsWith(prefix)) break;
      const path = `${seen}/${child.slice(prefix.length)}`;
      characters += child.length + path.length;
      if (++visits > MAX_LINKED_FILES || characters > MAX_LINKED_CHARS) return TEXT_SIGNALS;
      for (const id of below(child, path, chain)) found.add(id);
      if (found.size === TEXT_SIGNALS.length) break;
    }
    return TEXT_SIGNALS.filter((id) => found.has(id));
  };

  /** The signals missing for one tracked path below a linked directory, which an agent finds at `seen`. */
  const below = (child: string, seen: string, chain: readonly string[]): readonly InjectionSignalId[] => {
    const next = changed.get(child);
    const mode = next?.linkMode ?? modes.get(child);
    if (mode !== undefined) {
      if (next?.linkMode !== undefined) return follow(next, seen, next.linkMode, chain);
      if (signalsAt(seen, rules).length === 0) return leadsFromExempt(child);
      if (mode === "submodule") return TEXT_SIGNALS;
      if (!isInScope(child, rules.before)) return isReadOnDemand(seen) ? [] : TEXT_SIGNALS;
    }
    if (!isInScope(seen, rules)) return [];
    const missing = missingAt(child, seen);
    return missing.length > 0 && mayLoad(seen) ? missing : [];
  };

  return (file, mode) => follow(file, file.path, mode, []);
}
