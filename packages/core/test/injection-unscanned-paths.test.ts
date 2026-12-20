import { describe, expect, it } from "vitest";
import { isDefaultExemptPath, isUnscannedReportedPath } from "../src/injection/paths.js";

// Which files INJECTION_TEXT_UNSCANNED names when the scan could not read the text a change adds to them, by path only:
// an agent instruction or Markdown file in any letter case (macOS and Windows open `.CursorRules` as `.cursorrules`),
// and every file of a rules directory that Roo Code or Cline loads whatever the file's name.

const REPORTED = [
  "AGENTS.md",
  "agents.MD",
  "docs/a.mkd",
  ".CursorRules",
  // U+017F (long s): a case-insensitive file system opens the name as `.cursorrules`.
  ".cur\u017Forrules",
  ".claude/skills/x/run.sh",
  ".Claude/skills/x/run.sh",
  ".ClineRules/x",
  "Vendor/x/.CursorRules",
  // A skill's script below a `node_modules`, in another letter case: an instruction file of vendored code.
  "Node_Modules/x/.claude/skills/a/b/c/d/e/f/run.sh",
  ".roo/rules/README",
  ".roo/rules/.hidden",
  ".roo/rules/logo.png",
  ".roo/rules-code/x.pdf",
  "packages/a/.roo/rules/x.bin",
  ".Roo/Rules/x.png",
  ".clinerules/notes.png",
  "packages/a/.clinerules/x",
  ".clinerules/skills/x/run.sh",
  // Cline leaves out `skills/` and both tools leave out `.DS_Store`, spelled exactly so: in another case they load them.
  ".clinerules/Skills/x.png",
  ".clinerules/SKILLS/a/README",
  ".roo/rules/.ds_store",
  // A README, a file called only `.md` and a root-only directory in a package: the tools load them too.
  ".claude/rules/README.md",
  ".claude/rules/.md",
  "packages/a/.windsurf/rules/notes",
];

const NOT_REPORTED = [
  "src/a.ts",
  "notes.txt",
  "img/logo.png",
  ".roo/rules/.DS_Store",
  ".clinerules/.DS_Store",
  ".clinerules/skills/x/logo.png",
  ".roo/mcp.json",
  ".roo/rulesets/a.txt",
  "my.clinerules/x.txt",
  ".claude/skills/x/README",
  ".cursor/rules/.notes",
  ".claude/skills/x/logo.png",
];

describe("isUnscannedReportedPath", () => {
  it.each(REPORTED)("is true for %s", (path) => {
    expect(isUnscannedReportedPath(path)).toBe(true);
  });

  it.each(NOT_REPORTED)("is false for %s", (path) => {
    expect(isUnscannedReportedPath(path)).toBe(false);
  });
});

// The test-file names (`*.test.*`, `*.spec.*`) leave a file out of the whole scan, but never a file an agent loads.
describe("isDefaultExemptPath", () => {
  it.each([
    ".claude/commands/x.spec.md",
    ".Claude/commands/x.spec.md",
    ".clinerules/README.test.txt",
    ".roo/rules/.a.spec.md",
    ".roo/rules-code/README.test.png",
    // Roo Code loads the files below its rules directory too, so a `testdata/` there does not leave one out.
    ".roo/rules/testdata/a.md",
  ])("is false for %s", (path) => {
    expect(isDefaultExemptPath(path)).toBe(false);
  });

  it.each(["src/a.test.ts", "docs/x.test.md", "fixtures/.clinerules/a"])("is true for %s", (path) => {
    expect(isDefaultExemptPath(path)).toBe(true);
  });
});
