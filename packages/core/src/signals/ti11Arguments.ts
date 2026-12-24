import type { DiffFile } from "../diff/unified.js";
import { isReportFlag } from "./ti11SameRun.js";

/**
 * Whether a pytest command names a file or a directory the change touches: a config (`-c ci/p.cfg`), an argument file
 * (`@ci/args`), a root (`--rootdir=ci`, `--confcutdir=ci`), a plugin (`-p ci.plugin`) or a path to test. With the same
 * arguments on both sides the command still runs something else then. Read for a respelled `run:` block and for a move
 * from Poetry to uv. The value of a coverage or report flag (`--cov=src`) names what is measured and is not read.
 */

/** The changed paths as a tree of folded segments, so a lookup costs the length of what is looked up. */
interface PathTree {
  children: Map<string, PathTree>;
  /** A changed path ends here. */
  entry: boolean;
}

export interface ChangedPaths {
  tree: PathTree;
  /** Every segment of every changed path, folded: a plugin's module is looked up by its last name. */
  segments: ReadonlySet<string>;
}

export function changedPaths(diff: readonly DiffFile[]): ChangedPaths {
  const tree: PathTree = { children: new Map(), entry: false };
  const segments = new Set<string>();
  for (const file of diff) {
    for (const path of file.path === file.oldPath ? [file.path] : [file.path, file.oldPath]) {
      let node = tree;
      for (const segment of path.toLowerCase().split("/")) {
        segments.add(segment);
        let next = node.children.get(segment);
        if (next === undefined) {
          next = { children: new Map(), entry: false };
          node.children.set(segment, next);
        }
        node = next;
      }
      node.entry = true;
    }
  }
  return { tree, segments };
}

/**
 * Whether a path of the command is a changed file, holds one or leads through one. The root itself (`.`) is what pytest
 * reads with no path, so it names nothing; a path outside the repository, an absolute one or one on a Windows drive
 * (`C:/work/p.cfg`, `C:p.cfg`) cannot be compared and counts as changed.
 */
function isChanged(path: string, changed: ChangedPaths): boolean {
  if (/^(?:\/|[A-Za-z]:(?!:))/.test(path)) return true;
  /** The nodes from the root to where the path stands; undefined once it is on no changed path. */
  const nodes: (PathTree | undefined)[] = [changed.tree];
  for (const segment of (path.split("::")[0] as string).toLowerCase().split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      nodes.pop();
      if (nodes.length === 0) return true;
      continue;
    }
    const next = nodes[nodes.length - 1]?.children.get(segment);
    // A changed entry on the way is a symbolic link or a submodule, so what lies behind it, or above it, changed.
    if (next?.entry) return true;
    nodes.push(next);
  }
  return nodes.length > 1 && nodes[nodes.length - 1] !== undefined;
}

/** Whether a plugin's module may be a changed file: its last name is a changed module or a directory of a changed path. */
function isChangedModule(module: string, changed: ChangedPaths): boolean {
  const name = (module.toLowerCase().split(".").pop() as string).trim();
  return changed.segments.has(name) || changed.segments.has(`${name}.py`);
}

/**
 * Whether an argument after `pytest` in the command names a changed path, or the change touches a `conftest.py`. A command
 * without `pytest` names none.
 */
export function pytestNamesChangedPath(command: string, changed: ChangedPaths): boolean {
  const tokens = command.trim().split(/\s+/);
  const at = tokens.indexOf("pytest");
  if (at === -1) return false;
  // pytest loads a `conftest.py` whatever its arguments name.
  if (changed.segments.has("conftest.py")) return true;
  for (let i = at + 1; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (isReportFlag(token)) continue;
    if (token === "-p") {
      const module = tokens[i + 1];
      if (module !== undefined && isChangedModule(module, changed)) return true;
      continue;
    }
    if (/^-p[^-]/.test(token) && isChangedModule(token.slice(2), changed)) return true;
    const paths = [token];
    if (token.startsWith("@")) paths.push(token.slice(1));
    // `-cfile` and `--rootdir=dir`: the value stands in the token itself.
    if (/^-[A-Za-z]./.test(token)) paths.push(token.slice(2));
    const equals = token.indexOf("=");
    if (equals !== -1) paths.push(token.slice(equals + 1));
    if (paths.some((path) => isChanged(path, changed))) return true;
  }
  return false;
}
