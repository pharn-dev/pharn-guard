import { describe, expect, it } from "vitest";
import { parseUnifiedDiff, unquote } from "../src/diff/unified.js";
import { fixture } from "./helpers.js";

// Policy rule P14 (agent PR size cap): an entry with removed lines now also carries `removedCount`, so the four
// expectations below that see removed lines gained that key on purpose; the added lines and paths are unchanged.
// CORE-466: every entry the reader builds also carries `hunkHeaders` (the four numbers of each hunk header, empty when
// the diff shows no hunk), so the five full-entry expectations below gained that key on purpose; nothing else changed.
describe("parseUnifiedDiff", () => {
  it("collects added lines across multiple hunks, ignoring removals", () => {
    expect(parseUnifiedDiff(fixture("diff/modified-multi-hunk.diff"))).toEqual([
      {
        path: "src/math.ts",
        oldPath: "src/math.ts",
        status: "modified",
        addedLines: [3, 4, 5, 10],
        removedCount: 3,
        hunkHeaders: [
          { oldStart: 2, oldLines: 0, newStart: 3, newLines: 3 },
          { oldStart: 7, oldLines: 1, newStart: 10, newLines: 1 },
          { oldStart: 20, oldLines: 2, newStart: 23, newLines: 0 },
        ],
      },
    ]);
  });

  it("treats every line of a new file as added", () => {
    expect(parseUnifiedDiff(fixture("diff/new-file.diff"))).toEqual([
      {
        path: "src/new.ts",
        oldPath: "src/new.ts",
        status: "added",
        addedLines: [1, 2, 3, 4],
        hunkHeaders: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 4 }],
      },
    ]);
  });

  it("reports deleted files with no added lines", () => {
    expect(parseUnifiedDiff(fixture("diff/deleted-file.diff"))).toEqual([
      {
        path: "src/legacy.ts",
        oldPath: "src/legacy.ts",
        status: "deleted",
        addedLines: [],
        removedCount: 3,
        hunkHeaders: [{ oldStart: 1, oldLines: 3, newStart: 0, newLines: 0 }],
      },
    ]);
  });

  it("uses the new path for renames, including pure renames", () => {
    expect(parseUnifiedDiff(fixture("diff/renamed.diff"))).toEqual([
      {
        path: "src/utils/new-name.ts",
        oldPath: "src/old-name.ts",
        status: "renamed",
        addedLines: [2],
        removedCount: 1,
        hunkHeaders: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }],
      },
      { path: "docs/b.md", oldPath: "docs/a.md", status: "renamed", addedLines: [], hunkHeaders: [] },
    ]);
  });

  it("returns nothing for an empty diff", () => {
    expect(parseUnifiedDiff(fixture("diff/empty.diff"))).toEqual([]);
    expect(parseUnifiedDiff("\n")).toEqual([]);
  });

  it("handles header-like content lines, quoted paths, binary files and context lines", () => {
    expect(parseUnifiedDiff(fixture("diff/tricky.diff"))).toEqual([
      {
        path: "src/dashes.ts",
        oldPath: "src/dashes.ts",
        status: "modified",
        addedLines: [4, 5],
        removedCount: 1,
        hunkHeaders: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 2 }],
      },
      {
        path: "src/café file.ts",
        oldPath: "src/café file.ts",
        status: "modified",
        addedLines: [1],
        hunkHeaders: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 }],
      },
      {
        path: "assets/logo.png",
        oldPath: "assets/logo.png",
        status: "modified",
        addedLines: [],
        binary: true,
        hunkHeaders: [],
      },
      {
        path: "src/context.ts",
        oldPath: "src/context.ts",
        status: "modified",
        addedLines: [11, 12],
        removedCount: 1,
        hunkHeaders: [{ oldStart: 10, oldLines: 4, newStart: 10, newLines: 5 }],
      },
    ]);
  });

  it("reads quoted paths with characters outside the BMP, as git writes them with core.quotePath=false", () => {
    expect(
      parseUnifiedDiff(fixture("diff/quoted-astral.diff")).map((f) => [f.path, f.oldPath, f.status, f.addedLines]),
    ).toEqual([
      ['src/say "hi" 🚀.ts', 'src/say "hi" 🚀.ts', "modified", [2]],
      ["src/tab\t𝒳.ts", "src/tab\t𝒳.ts", "added", [1]],
    ]);
  });

  it("parses plain unified diffs without git headers", () => {
    const text = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n--- a/y.ts\n+++ b/y.ts\n@@ -0,0 +5 @@\n+z\n";
    expect(parseUnifiedDiff(text).map((f) => [f.path, f.addedLines])).toEqual([
      ["x.ts", [1, 2]],
      ["y.ts", [5]],
    ]);
  });

  it("handles CRLF line endings", () => {
    const text = fixture("diff/new-file.diff").replace(/\n/g, "\r\n");
    expect(parseUnifiedDiff(text)[0]?.addedLines).toEqual([1, 2, 3, 4]);
  });
});

describe("unquote", () => {
  it("leaves unquoted paths alone", () => {
    expect(unquote("a/b c.ts")).toBe("a/b c.ts");
  });

  it("decodes C escapes and octal UTF-8", () => {
    expect(unquote('"a/tab\\there\\"q\\\\"')).toBe('a/tab\there"q\\');
    expect(unquote('"\\346\\227\\245.ts"')).toBe("日.ts");
  });

  it("keeps a character outside the BMP that git leaves as it is in a quoted path (core.quotePath=false)", () => {
    expect(unquote('"src/say \\"hi\\" 🚀.ts"')).toBe('src/say "hi" 🚀.ts');
    expect(unquote('"𝒳\\t🚀🚀\\\\é.ts"')).toBe("𝒳\t🚀🚀\\é.ts");
    // The same character as octal bytes, git's default spelling, gives the same path.
    expect(unquote('"src/say \\"hi\\" \\360\\237\\232\\200.ts"')).toBe('src/say "hi" 🚀.ts');
  });

  it("never throws: a lone surrogate becomes U+FFFD", () => {
    expect(unquote('"a\\t\ud83d.ts"')).toBe("a\t\ufffd.ts");
    expect(unquote('"a\\t\ude80\ud83d"')).toBe("a\t\ufffd\ufffd");
  });
});
