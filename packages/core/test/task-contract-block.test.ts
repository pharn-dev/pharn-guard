import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readDescriptionContract } from "../src/spec/block.js";
import { FIXTURES, fixture } from "./helpers.js";

// CORE-473 (L4.2): the block of a pull request description. The author writes the whole description, so a block that a
// reviewer may not see as it is read is refused. fixtures/task-contract/descriptions/<outcome>/ names each outcome.

const DIR = "task-contract/descriptions";
const cases = readdirSync(new URL(`${DIR}/`, `file://${FIXTURES}`)).flatMap((outcome) =>
  readdirSync(new URL(`${DIR}/${outcome}/`, `file://${FIXTURES}`)).map((name) => [outcome, name] as const),
);
function outcomeOf(description: string): string {
  const read = readDescriptionContract(description);
  return read.kind === "document" ? "used" : read.kind === "none" ? "none" : read.problem.reason;
}
const WHOLE = fixture(`${DIR}/used/plain.md`).slice("Adds the check.\n\n".length, -"\nMore text.\n".length);
const REFERENCE = '```pharn-task-contract\n{"schema":"task-contract.v1","task":{"id":"T-1"}}\n```\n';

describe("the task contract block", () => {
  it("has a fixture for each outcome", () => {
    expect(new Set(cases.map(([outcome]) => outcome))).toEqual(
      new Set([
        "used",
        "none",
        "not-visible",
        "nested",
        "several-blocks",
        "not-closed",
        "hidden-text",
        "not-json",
        "duplicate-key",
        "invalid",
      ]),
    );
  });

  it.each(cases)("%s: %s, with LF, CRLF and CR line endings", (outcome, name) => {
    const text = fixture(`${DIR}/${outcome}/${name}`);
    expect(outcomeOf(text)).toBe(outcome);
    expect(outcomeOf(text.replaceAll("\n", "\r\n"))).toBe(outcome);
    expect(outcomeOf(text.replaceAll("\n", "\r"))).toBe(outcome);
  });

  it("reads the document the block holds", () => {
    const read = readDescriptionContract(WHOLE);
    if (read.kind !== "document" || read.document.form !== "whole") throw new Error(JSON.stringify(read));
    expect(read.document.contract).toEqual({
      taskId: "CORE-1234",
      criteria: [
        {
          id: "AC1",
          text: "An expired token gives 401.",
          tests: ["src/auth.test.ts::auth > rejects an expired token"],
        },
      ],
      testsDeclaredBy: "agent",
      allowedPaths: ["src/auth/**", "src/auth.test.ts"],
      protectedPaths: [".github/**"],
    });
  });

  it("takes spaces after the fences, and no other text", () => {
    const spaced = REFERENCE.replace("contract\n", "contract  \n").replace(/```\n$/, "```  \n");
    expect(outcomeOf(spaced)).toBe("used");
    expect(outcomeOf(REFERENCE.replace("contract\n", "contract\t\n"))).toBe("none");
  });

  it("caps the text between the fences at 32 KiB of UTF-8", () => {
    const big = (units: number) => `\`\`\`pharn-task-contract\n${"é".repeat(units)}\n\`\`\`\n`;
    // Over the cap by bytes, not by characters; under it, the text is read and is no JSON.
    expect(outcomeOf(big(16_383))).toBe("not-json");
    expect(outcomeOf(big(16_384))).toBe("too-large");
  });

  it("refuses characters a reviewer cannot see, anywhere in the block", () => {
    const [opening, ...rest] = REFERENCE.split("\n");
    for (const code of [0xad, 0x200b, 0x202e, 0xfe0f, 0xfeff]) {
      const char = String.fromCodePoint(code);
      expect(outcomeOf(WHOLE.replace("An expired", `An${char} expired`))).toBe("hidden-text");
      expect(outcomeOf(`${opening}\n${char}${rest.join("\n")}`)).toBe("hidden-text");
    }
  });

  it("takes an escaped backslash before a u, and 40 spaces", () => {
    const text = WHOLE.replace("An expired token", "A \\\\u0065 path");
    expect(outcomeOf(text)).toBe("used");
    expect(outcomeOf(WHOLE.replace('"id": "AC1"', `"id":${" ".repeat(40)}"AC1"`))).toBe("used");
  });

  it("refuses a long gap of any white space, and takes one of 40", () => {
    // No-break, em, figure, thin and ideographic space, and the Braille blank.
    for (const code of [0x20, 0xa0, 0x2003, 0x2007, 0x2009, 0x3000, 0x2800]) {
      const gap = (n: number) => WHOLE.replace("An expired", `An${String.fromCodePoint(code).repeat(n)}expired`);
      expect(outcomeOf(gap(40))).toBe("used");
      expect(outcomeOf(gap(41))).toBe("hidden-text");
    }
  });

  // GitHub drops the rest of a description below about 256 nested elements: seen on 2026-12-21 with 260 quotes.
  it.each<[string, string]>([
    ["quotes", `${"> ".repeat(260)}x`],
    ["quotes without spaces", `${">".repeat(260)}x`],
    ["lists", `${"- ".repeat(130)}x`],
    ["lists over lines", Array.from({ length: 130 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n")],
    ["HTML", `${"<div>".repeat(260)}${"</div>".repeat(260)}`],
    ["inline tags", `x ${"<b>".repeat(260)}y${"</b>".repeat(260)}`],
    ["tags of no element", "x <foo> ".repeat(260)],
    ["emphasis", `${"*a ".repeat(260)}${"b* ".repeat(260)}`],
    ["emphasis over empty bullets", "*a *b *c\n+ \n".repeat(90)],
  ])("refuses a block under deep nesting: %s", (_name, above) => {
    expect(outcomeOf(`${above}\n\n${REFERENCE}`)).toBe("not-visible");
  });

  it("is not put off by ordinary amounts of the same", () => {
    const bullets = Array.from({ length: 300 }, (_, i) => `- **Bold ${i}** and _some_ \`code\``).join("\n");
    const nested = "- a\n  - b\n    - c\n      - d\n\n> > quoted";
    const html = "<table>\n<tr><td>a</td><td><b>b</b></td></tr>\n</table>\n\n".repeat(60);
    const table = `| a | b |\n|---|---|\n${"| **x** | _y_ |\n".repeat(200)}`;
    const spans = `- Core\n${"  - **`Item`** text\n".repeat(200)}`;
    const items = `- Core\n${"  - **Item** text\n".repeat(200)}`;
    for (const above of [bullets, nested, html, table, items, spans])
      expect(outcomeOf(`${above}\n\n${REFERENCE}`)).toBe("used");
  });

  // White space next to an emphasis mark stops it from opening or closing, and there are more kinds than a space and a tab.
  it.each([0xa0, 0x2003, 0x0c])("counts emphasis beside the white space %i towards the nesting", (code) => {
    const space = String.fromCodePoint(code);
    for (const mark of ["*", "~~"]) {
      const nested = `${`${mark}a${space}${mark} `.repeat(300)}x${` ${mark}${space}b${mark}`.repeat(300)}`;
      expect(outcomeOf(`${nested}\n\n${REFERENCE}`)).toBe("not-visible");
    }
  });

  it("refuses a tag whose attribute could hold a closing tag, with white space only GitHub counts as such", () => {
    const [feed, nbsp] = [String.fromCodePoint(0x0c), String.fromCodePoint(0xa0)];
    for (const tag of [`<foo${feed}a='\nq</s>'>`, `<foo a=${nbsp} b='\nq</s>'>`, `<foo${feed}a='</s>'> z`]) {
      expect(outcomeOf(`x <s> y\n\nx ${tag}\n\n${REFERENCE}`)).toBe("not-visible");
    }
  });

  it("sees a comment end at --!> also behind a line separator, which a pattern's dot does not match", () => {
    for (const code of [0x2028, 0x2029]) {
      const separator = String.fromCodePoint(code);
      expect(outcomeOf(`<!-- ${separator} --!> <details>\n-->\n\n${REFERENCE}`)).toBe("not-visible");
    }
  });

  it("refuses a block under a byte order mark, which GitHub reads past", () => {
    const mark = String.fromCodePoint(0xfeff);
    expect(outcomeOf(`${mark}~~~\n~~~\n<details>\n~~~\n\n${REFERENCE}`)).toBe("not-visible");
  });

  it("reads white space as HTML and Markdown do: a no-break space ends no HTML block and closes no tag", () => {
    const nbsp = String.fromCodePoint(0xa0);
    expect(outcomeOf(`<div></div>\n${nbsp}\n${REFERENCE}`)).toBe("not-visible");
    expect(outcomeOf(`<details>\n\n</details${nbsp}>\n\n${REFERENCE}`)).toBe("not-visible");
    expect(outcomeOf(`<div></div>\n \t\n${REFERENCE}`)).toBe("used");
  });

  it("sees a decoy contract whose type or fence is broken up by characters that do not show", () => {
    for (const code of [0x01, 0xad, 0x200b, 0x2060, 0xfe0f, 0xe0041]) {
      const char = String.fromCodePoint(code);
      const decoy = REFERENCE.replace("```pharn-task-contract", "```json");
      const type = decoy.replace("contract.v1", `contract.${char}v1`);
      const fence = `~~~pharn-${char}task-contract\n{}\n~~~\n`;
      const behindName = `~~~pharn-task-contract${char}x\n{}\n~~~\n`;
      for (const text of [type, fence, behindName]) {
        expect(outcomeOf(`${text}\n${REFERENCE}`)).toBe("several-blocks");
        expect(outcomeOf(`${REFERENCE}\n${text}`)).toBe("several-blocks");
      }
    }
  });

  it("refuses a block in any list or quote, and takes an indented one outside of them for none", () => {
    const behind = (first: string, rest: string) => first + REFERENCE.trimEnd().split("\n").join(`\n${rest}`);
    for (const nested of [
      behind("> ", "> "),
      behind(">", ">"),
      behind("- ", "  "),
      behind("12) ", "    "),
      behind("> - ", ">   "),
      `1. a\n${behind("   ", "   ")}`,
      `- a\nlazy\n\n${behind("  ", "  ")}`,
    ]) {
      expect(outcomeOf(nested)).toBe("nested");
    }
    for (const plain of [behind(" ", " "), `- a\n\nText.\n\n${behind("  ", "  ")}`]) {
      expect(outcomeOf(plain)).toBe("none");
    }
  });

  it("takes a list's example of a block inside another fence for none", () => {
    expect(outcomeOf(`- a\n\n  ~~~md\n  ${REFERENCE.trimEnd().replaceAll("\n", "\n  ")}\n  ~~~\n`)).toBe("none");
  });

  it("refuses a description far longer than GitHub allows", () => {
    expect(outcomeOf(`${"x".repeat(262_144)}\n${REFERENCE}`)).toBe("too-large");
  });

  it("stays fast on hostile text", { timeout: 60_000 }, () => {
    const hostile = [
      Array.from({ length: 360 }, (_, i) => "`".repeat(i + 1)).join(" "),
      "<".repeat(200_000),
      "<a ".repeat(60_000),
      `<a ${"b ".repeat(90_000)}`,
      `<a${" ".repeat(200_000)}x`,
      `${"<a b='<a b=' ".repeat(18_000)}!`,
      `${"</foo b='</foo b=' ".repeat(12_000)}!`,
      "**a ".repeat(60_000),
      `*${"a".repeat(200_000)}`,
      "```pharn-task-contract\n".repeat(10_000),
      "<!-- ".repeat(40_000),
      "` ".repeat(90_000),
      "<b>".repeat(60_000),
      "://".repeat(60_000),
      "www.".repeat(50_000),
      "mailto:".repeat(30_000),
      `${"[^".repeat(100_000)}]`,
      "](".repeat(100_000),
      "][".repeat(100_000),
    ];
    for (const text of hostile) {
      const started = performance.now();
      readDescriptionContract(`${text}\n\n${REFERENCE}`);
      // Milliseconds each; a quadratic scan takes minutes. Loose for a loaded CI host.
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });
});
