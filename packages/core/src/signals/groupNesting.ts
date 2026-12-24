import type { TestBlock } from "../testIndex/types.js";

/** The `describe` blocks (Python test classes) of one side of a file, and how they nest, by their line ranges. */
export interface GroupNesting {
  /** By line, and then by end line from the last, so a group comes after the one that holds it. */
  groups: readonly TestBlock[];
  /** The index of the innermost group that holds each group, or -1. */
  parent: Int32Array;
}

const contains = (outer: TestBlock, inner: TestBlock) => outer.line <= inner.line && inner.endLine <= outer.endLine;

/** Nests the groups of one side of a file, in one pass over them in line order. */
export function nestGroups(groups: readonly TestBlock[]): GroupNesting {
  const sorted = [...groups].sort((a, b) => a.line - b.line || b.endLine - a.endLine);
  const parent = new Int32Array(sorted.length).fill(-1);
  const open: number[] = [];
  sorted.forEach((group, index) => {
    while (open.length > 0 && !contains(sorted[open[open.length - 1] as number] as TestBlock, group)) open.pop();
    parent[index] = open.length > 0 ? (open[open.length - 1] as number) : -1;
    open.push(index);
  });
  return { groups: sorted, parent };
}

/** The index of the innermost group whose line range holds `block`, or -1. */
export function innermostGroup(nesting: GroupNesting, block: TestBlock): number {
  let lo = 0;
  let hi = nesting.groups.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((nesting.groups[mid] as TestBlock).line <= block.line) lo = mid + 1;
    else hi = mid;
  }
  let at = lo - 1;
  while (at !== -1 && !contains(nesting.groups[at] as TestBlock, block)) at = nesting.parent[at] as number;
  return at;
}
