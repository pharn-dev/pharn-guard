import { CODEOWNERS_PATHS, decodeTestSourceText, linkModeOf } from "@pharn-guard/core";
import { batchRead, firstLine, type GitBatchDeps, OBJECT_ID, StepFailed } from "./gitBlobs.js";

/** The largest CODEOWNERS file read from git objects, in bytes, judged by the blob's size before it is read. */
export const CODEOWNERS_FILE_MAX_BYTES = 1_048_576;

/** The CODEOWNERS file of a commit: its text, `absent` when the commit has none, or why it could not be used. */
export type CodeownersAt = { text: string } | { absent: true } | { unreadable: string };

/** One `git ls-tree -l` record: `<mode> <type> <oid> <size>`, a tab and the path; the size is padded, `-` for no blob. */
const TREE_RECORD = /^([0-7]{6}) ([a-z]+) ([0-9a-f]{40}(?:[0-9a-f]{24})?) +([0-9]+|-)\t([\s\S]+)$/;

interface TreeRecord {
  mode: string;
  type: string;
  oid: string;
  size: number;
}

/** The records of `git ls-tree -l -z` by path, or null when one cannot be read. */
function treeRecords(out: string): Map<string, TreeRecord> | null {
  const records = new Map<string, TreeRecord>();
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const match = TREE_RECORD.exec(record);
    if (match === null) return null;
    const [, mode, type, oid, size, path] = match as unknown as [string, string, string, string, string, string];
    records.set(path, { mode, type, oid, size: Number(size) });
  }
  return records;
}

/**
 * The CODEOWNERS file GitHub uses at `commit`, read from that commit's git objects, never the working tree: the first
 * of `CODEOWNERS_PATHS` that is there (a directory of that name is not a file). When that one is a symbolic link, a
 * submodule, over 1 MiB or not UTF-8 text it is `unreadable`, and the next place is not tried, since GitHub would not use
 * it either. No link is followed. Never rejects; a reason is fixed words, or the first line of git's own error.
 */
export async function readCodeownersAt(
  deps: GitBatchDeps & { git(args: string[]): Promise<string> },
  commit: string,
): Promise<CodeownersAt> {
  try {
    if (!OBJECT_ID.test(commit)) return { unreadable: "the pushed commit is not a full commit id" };
    let out: string;
    try {
      out = await deps.git(["ls-tree", "-l", "-z", "--full-tree", commit, "--", ...CODEOWNERS_PATHS]);
    } catch (err) {
      return { unreadable: `git ls-tree failed: ${firstLine(err)}` };
    }
    const records = treeRecords(out);
    if (records === null) return { unreadable: "git ls-tree output could not be read" };
    const file = CODEOWNERS_PATHS.map((path) => records.get(path)).find(
      (record) => record !== undefined && record.type !== "tree",
    );
    if (file === undefined) return { absent: true };
    const link = linkModeOf(file.mode);
    if (link !== undefined) return { unreadable: `it is a ${link === "symlink" ? "symbolic link" : "submodule"}` };
    if (file.type !== "blob") return { unreadable: "it is not a file" };
    if (!(file.size <= CODEOWNERS_FILE_MAX_BYTES)) return { unreadable: "it is over 1 MiB" };
    const bytes = (await batchRead(deps, [file.oid])).get(file.oid);
    const text = bytes === undefined ? null : decodeTestSourceText(bytes);
    return text === null ? { unreadable: "it is not UTF-8 text" } : { text };
  } catch (err) {
    return { unreadable: err instanceof StepFailed ? err.message : `git could not be read: ${firstLine(err)}` };
  }
}
