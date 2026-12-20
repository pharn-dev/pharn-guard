import { describe, expect, it } from "vitest";
import { CODEOWNERS_PATHS, parseCodeowners } from "../src/codeowners.js";

// The CODEOWNERS parser rule P13 and the upload share. The comparison of P13 has its own tests (policy-p13-*).

describe("parseCodeowners", () => {
  it("names the three places in the order GitHub looks", () => {
    expect(CODEOWNERS_PATHS).toEqual([".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]);
  });

  it("gives the owners as written and in order, repeated ones too", () => {
    expect(parseCodeowners("*.ts @Octo-Cat @org/Team @octo-cat\n")).toEqual([
      {
        pattern: "*.ts",
        owners: ["@Octo-Cat", "@org/Team", "@octo-cat"],
        raw: "*.ts @Octo-Cat @org/Team @octo-cat",
        opaque: false,
      },
    ]);
  });

  it("drops comments and blank lines, and splits at CR, LF and CRLF", () => {
    const text = "# head\r\n\r\n/a @a # why\n   \t\n/b\t@b\r/c\n";
    expect(parseCodeowners(text).map(({ pattern, owners }) => ({ pattern, owners }))).toEqual([
      { pattern: "/a", owners: ["@a"] },
      { pattern: "/b", owners: ["@b"] },
      { pattern: "/c", owners: [] },
    ]);
  });

  it("keeps an escaped space and an escaped # in the pattern", () => {
    expect(parseCodeowners("/my\\ dir/\\#a @a\n")[0]).toMatchObject({ pattern: "/my\\ dir/\\#a", owners: ["@a"] });
  });

  it("marks a line with other white space or another line break opaque, a comment with one too", () => {
    const rules = parseCodeowners("/a\u00a0@a\n# note\u2028/b @b\n/c @c\u0085\n/d @d\n");
    expect(rules.map((r) => r.opaque)).toEqual([true, true, true, false]);
    expect(rules[1]).toMatchObject({ pattern: "", owners: [], raw: "# note\u2028/b @b" });
  });
});
