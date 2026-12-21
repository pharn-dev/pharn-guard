import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { SOURCE_COPY_LIMITS, selectSourceCopyPaths } from "../src/sourceCopies.js";
import { TEST_SOURCE_LIMITS } from "../src/testSources.js";

// CORE-426: which files TI13 reads at the merge base and at HEAD.

const entry = (over: Partial<DiffFile> & Pick<DiffFile, "path">): DiffFile => ({
  oldPath: over.path,
  status: "modified",
  addedLines: [1],
  ...over,
});

describe("selectSourceCopyPaths", () => {
  it("puts an added file's path on the head side only, a modified file on both, a renamed file's old path on the base", () => {
    const selected = selectSourceCopyPaths([
      entry({ path: "src/added.ts", status: "added" }),
      entry({ path: "src/mod.py" }),
      entry({ path: "src/new.ts", oldPath: "src/old.ts", status: "renamed" }),
    ]);
    expect(selected).toEqual({
      base: ["src/mod.py", "src/old.ts"],
      head: ["src/added.ts", "src/mod.py", "src/new.ts"],
    });
  });

  it("selects nothing for a deleted, test or non-source file, or a source file renamed to a test file, while selecting binary-marked source files (CORE-1347)", () => {
    const selected = selectSourceCopyPaths([
      entry({ path: "src/gone.ts", status: "deleted" }),
      entry({ path: "src/img.ts", binary: true }),
      entry({ path: "src/a.test.ts" }),
      entry({ path: "README.md" }),
      entry({ path: "src/b.test.ts", oldPath: "src/b.ts", status: "renamed" }),
    ]);
    expect(selected).toEqual({ base: ["src/img.ts"], head: ["src/img.ts"] });
  });

  it("reads a source file renamed from a non-source path at its old path", () => {
    expect(selectSourceCopyPaths([entry({ path: "src/a.ts", oldPath: "src/a.txt", status: "renamed" })])).toEqual({
      base: ["src/a.txt"],
      head: ["src/a.ts"],
    });
  });

  it("de-duplicates each side and sorts it in code-unit order", () => {
    const selected = selectSourceCopyPaths([
      entry({ path: "src/b.ts" }),
      entry({ path: "src/B.ts" }),
      entry({ path: "src/b.ts" }),
      entry({ path: "src/a.py" }),
    ]);
    expect(selected.head).toEqual(["src/B.ts", "src/a.py", "src/b.ts"]);
    expect(selected.base).toEqual(selected.head);
  });

  it("has the test sources' caps, value by value", () => {
    expect(SOURCE_COPY_LIMITS).toEqual(TEST_SOURCE_LIMITS);
  });
});
