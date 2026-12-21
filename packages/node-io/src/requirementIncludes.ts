import {
  byCodeUnit,
  type DiffFile,
  type DiffLinkMode,
  decodeRequirementsText,
  MAX_INCLUDE_DEPTH,
  REQUIREMENT_FILE_LIMITS,
  type RequirementGraphMemo,
  requirementGraph,
  type TestSourceSide,
  type TestSources,
} from "@pharn-guard/core";
import type { GitBatchDeps } from "./gitBlobs.js";
import type { RunRevisions } from "./revisions.js";
import { readTestSources } from "./testSources.js";

/** The most reads: one for each level of includes, and as many again for links on the way. */
const MAX_READS = 4 * MAX_INCLUDE_DEPTH;

function joined(side: TestSourceSide, more: TestSourceSide): TestSourceSide {
  if ("unavailable" in side || "unavailable" in more) return side;
  const inOrder = (a: { path: string }, b: { path: string }) => byCodeUnit(a.path, b.path);
  return {
    files: [...side.files, ...more.files].sort(inOrder),
    dropped: [...side.dropped, ...more.dropped].sort(inOrder),
  };
}

const sizeOf = (side: TestSourceSide) =>
  "unavailable" in side
    ? { files: 0, bytes: 0 }
    : { files: side.files.length, bytes: side.files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) };

/**
 * The dependency sources with the requirements files the change reaches beside those it touches: the untouched
 * requirements files at HEAD, only when the change touches a path they could include, every file they or the touched ones
 * include with `-r` or `-c`, at the merge base and at HEAD, and the targets of the symbolic links on the way. All of it is
 * read from committed objects with the test-source reader. A link (`links`, those of HEAD) is read as its target and
 * followed by name in the tracked files (`requirementGraph`), so no path outside the repository is ever asked for; its
 * bytes are decoded as git's list of the tracked files is. The files share one budget, `REQUIREMENT_FILE_LIMITS`. One past
 * it, or one a git call failed for, is left without a text, and the check names it unread and fails. So is every one when
 * the links are not known (`links` is null): nothing would tell the target of a link from the text of a file.
 */
export async function readRequirementIncludes(
  deps: GitBatchDeps,
  options: {
    revisions: RunRevisions;
    diff: readonly DiffFile[];
    repoFiles: readonly string[];
    links: ReadonlyMap<string, DiffLinkMode> | null;
    sources: TestSources;
  },
): Promise<TestSources> {
  const { diff, repoFiles, revisions, links } = options;
  if (links === null) return options.sources;
  const isLink = (path: string) => links.get(path) === "symlink";
  const marked = (side: TestSourceSide): TestSourceSide =>
    "unavailable" in side
      ? side
      : {
          files: side.files.map((file) => (isLink(file.path) ? { ...file, link: true as const } : file)),
          dropped: side.dropped.map((drop) =>
            links.get(drop.path) === "submodule"
              ? { ...drop, submodule: true as const }
              : isLink(drop.path)
                ? { ...drop, link: true as const }
                : drop,
          ),
        };
  const decode = (bytes: Uint8Array, path: string) =>
    isLink(path) ? Buffer.from(bytes).toString("utf8") : decodeRequirementsText(bytes);
  const memo: RequirementGraphMemo = { includes: new Map() };
  let sources: TestSources = { base: options.sources.base, head: marked(options.sources.head) };
  const left = { files: REQUIREMENT_FILE_LIMITS.files, bytes: REQUIREMENT_FILE_LIMITS.totalBytes };
  for (let reads = 0; reads < MAX_READS; reads++) {
    const { base, head } = requirementGraph(diff, repoFiles, sources, memo);
    if (base.length + head.length === 0) break;
    const more = await readTestSources(deps, {
      revisions,
      diff: [],
      select: () => ({ base, head }),
      limits: { files: left.files, fileBytes: REQUIREMENT_FILE_LIMITS.fileBytes, totalBytes: left.bytes },
      decode,
    });
    if ("unavailable" in more.base || "unavailable" in more.head) break;
    const size = { base: sizeOf(more.base), head: sizeOf(more.head) };
    left.files -= Math.max(size.base.files, size.head.files);
    left.bytes -= Math.max(size.base.bytes, size.head.bytes);
    sources = { base: joined(sources.base, more.base), head: joined(sources.head, marked(more.head)) };
  }
  return sources;
}
