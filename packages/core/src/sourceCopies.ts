import type { DiffFile } from "./diff/unified.js";
import { coverageSourceLanguage } from "./signals/signalFiles.js";
import { isTestFile } from "./testFiles.js";
import type { TestSourceReadLimits } from "./testSources.js";
import { byCodeUnit } from "./text.js";

/**
 * The caps of the TI13 read of the changed source files: at most 200 files per side, 524,288 bytes per file and
 * 16,777,216 bytes per side, the test sources' three values. The read is one of its own, so no source byte counts against
 * the test files, and no cap here is larger than theirs. A file past a cap is not read and TI13 judges it from its diff
 * lines.
 */
export const SOURCE_COPY_LIMITS: TestSourceReadLimits = {
  files: 200,
  fileBytes: 524288,
  totalBytes: 16777216,
};

/**
 * The paths whose text TI13 reads, at the merge base and at HEAD: every JavaScript, TypeScript or Python source file the
 * change adds, modifies or renames, including files git shows as binary (CORE-1347, so an attribute such as `-diff`
 * cannot hide an ignore comment; real binaries with NUL bytes or invalid UTF-8 are dropped by the reader as `binary`).
 * An entry that is deleted, or whose new path is a test file, or has no source language, selects nothing. An added entry
 * puts its `path` on the head side; a modified or renamed entry puts its `oldPath` on the base side and its `path` on
 * the head side (a file renamed from a path that is not a source file is still compared with the text at its old path).
 * Each side is de-duplicated and in code-unit order, so when a side passes a cap the paths last in code-unit order are
 * dropped first. Core decides only what is read; node-io reads it, and the read plan decides from object types and sizes
 * alone. It reads no file.
 */
export function selectSourceCopyPaths(diff: readonly DiffFile[]): { base: string[]; head: string[] } {
  const base = new Set<string>();
  const head = new Set<string>();
  for (const file of diff) {
    if (file.status === "deleted") continue;
    if (isTestFile(file.path) || coverageSourceLanguage(file.path) === null) continue;
    if (file.status !== "added") base.add(file.oldPath);
    head.add(file.path);
  }
  return { base: [...base].sort(byCodeUnit), head: [...head].sort(byCodeUnit) };
}
