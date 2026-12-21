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
    for (const code of [0xad, 0x200b, 0x202e, 0xfe0f, 0xfeff]) {
      const char = String.fromCodePoint(code);
      expect(outcomeOf(WHOLE.replace("An expired", `An${char} expired`))).toBe("hidden-text");
      expect(outcomeOf(REFERENCE.replace("{", `${char}{`))).toBe("hidden-text");
    }
  });

  it("takes an escaped backslash before a u, and 40 spaces", () => {
    const text = WHOLE.replace("An expired token", "A \\\\u0065 path");
    expect(outcomeOf(text)).toBe("used");
    expect(outcomeOf(WHOLE.replace('"id": "AC1"', `"id":${" ".repeat(40)}"AC1"`))).toBe("used");
  });

  it("reads white space as HTML and Markdown do: a no-break space ends no HTML block and closes no tag", () => {
    const nbsp = String.fromCodePoint(0xa0);
    expect(outcomeOf(`<div></div>\n${nbsp}\n${REFERENCE}`)).toBe("not-visible");
    expect(outcomeOf(`<details>\n\n</details${nbsp}>\n\n${REFERENCE}`)).toBe("not-visible");
    expect(outcomeOf(`<div></div>\n \t\n${REFERENCE}`)).toBe("used");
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
      "```pharn-task-contract\n".repeat(10_000),
      "<!-- ".repeat(40_000),
      "` ".repeat(90_000),
      "<b>".repeat(60_000),
    ];
    for (const text of hostile) {
      const started = performance.now();
      readDescriptionContract(`${text}\n\n${REFERENCE}`);
      // Milliseconds each; a quadratic scan takes minutes. Loose for a loaded CI host.
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });
});
