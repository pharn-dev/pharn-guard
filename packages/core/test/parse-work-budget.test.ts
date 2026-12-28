import { describe, expect, it } from "vitest";
import { readJs } from "../src/testConfig/readJs.js";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import { ParserWorkExceeded, parseTestFile } from "../src/testIndex/parse.js";
import { checkTree, modifiedFile, signalsOf } from "./tree-fixtures.js";

// TypeScript's parser reads some nestings again at every level and looks ahead over long runs, so a few hundred bytes, or
// one long run, would keep it busy for minutes. A parse is stopped once it has read far more than its text accounts for.

/** Enough levels to pass the budget many times over, and few enough that a parse with no budget ends within seconds. */
const asyncCalls = (levels: number) => `x = ${"async(a=".repeat(levels)}1${")".repeat(levels)};`;
const HOSTILE: ReadonlyArray<[label: string, text: string]> = [
  ["async calls", asyncCalls(16)],
  ["async calls with type parameters", `x = ${"async<T>(a=".repeat(16)}1${")".repeat(16)};`],
  ["comparisons with object keys", `x = ${"a<{[".repeat(11)}1;`],
  ["comparisons with parameters", `x = ${"(a=a<".repeat(11)}1;`],
  ["a run of modifiers", "export\n".repeat(5_000)],
  [
    "a long comment read again at every level",
    `x = ${"async(a=".repeat(8)}/*${"c".repeat(20_000)}*/1${")".repeat(8)};`,
  ],
];

describe("a text the parser would read over and over", () => {
  it.each(HOSTILE)("is refused as too-large: %s", (_label, text) => {
    const parsed = parseTestFile("ts", text);
    expect(!parsed.ok && parsed.threw).toBeInstanceOf(ParserWorkExceeded);
    expect(indexTestFile("test/a.test.ts", text)).toEqual({ parsed: false, reason: "too-large" });
    expect(readJs("vitest.config.ts", `export default {};\n${text}\n`)).toEqual({ ok: false, reason: "too-large" });
  });

  it("fails the check in a modified test file and in a changed config", () => {
    const hostile = `let x;\n${asyncCalls(16)}\n`;
    const test = 'it("adds", () => {\n  expect(1 + 1).toBe(2);\n});\n';
    const report = checkTree(modifiedFile("test/a.test.ts", test, `${test}${hostile}`));
    expect(report.messages.find((m) => m.code === "TEST_INTEGRITY_INDEX_UNAVAILABLE")?.level).toBe("error");
    expect(report.verdict).toBe("fail");

    const config = "export default { test: { allowOnly: false } };\n";
    const changed = checkTree(modifiedFile("vitest.config.ts", config, `${hostile}export default { test: {} };\n`));
    expect(signalsOf(changed, "TI09")).toEqual([expect.stringMatching(/^block vitest\.config\.ts:\S+ \(config\)/)]);
    expect(changed.verdict).toBe("fail");
  });
});

describe("a text that was read", () => {
  it("is on the tree as the plain string it was, not as the counted one", () => {
    const text = 'it("adds", () => {});\n';
    const parsed = parseTestFile("ts", text);
    expect(parsed.ok && parsed.sourceFile.text).toBe(text);
  });
});

describe("a text that only looks like one", () => {
  const nest = (open: string, middle: string, close: string, levels: number) =>
    `${open.repeat(levels)}${middle}${close.repeat(levels)}`;

  it.each([
    ["nested async callbacks", nest("await f(async (a, b) => {", "g();", "});", 40)],
    ["nested typed callbacks", nest("f(async <T,>(a: T, b?: number): Promise<T> => {", "g();", "});", 40)],
    ["nested callbacks as values", nest("f((a, b = 1) => ", "g()", ")", 40)],
    ["nested conditionals", nest("a ? (b) : ", "c", "", 40)],
    ["nested generic calls", nest("f<A, B<C>>(", "1", ")", 40)],
    ["the densest text", "a+".repeat(200_000).concat("a")],
    ["the densest statements", "a;".repeat(200_000)],
    ["calls of a function named async", nest("async(function () {", "g(1, 2, 3);\n".repeat(1_000), "});", 4)],
  ])("is read: %s", (_label, text) => {
    expect(parseTestFile("ts", text)).toMatchObject({ ok: true, syntaxErrors: 0 });
  });
});

describe("the file after one the parser threw on", () => {
  // Both texts hold a parenthesis at the same position: a call's in the first, an arrow function's in the second.
  const base = 'it("adds", (a, b) => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n';
  const before = `${" ".repeat(base.indexOf("(a, b)"))}(a, b);\n`;
  const texts: ReadonlyArray<[label: string, text: string]> = [
    ["stopped", `${before}${asyncCalls(16)}\n`],
    ["out of stack", `${before}${"[\n".repeat(20_000)}`],
  ];

  it.each(texts)("is read as if it came first: %s", (_label, text) => {
    expect(parseTestFile("ts", text).ok).toBe(false);
    expect(parseTestFile("ts", base)).toMatchObject({ ok: true, syntaxErrors: 0 });
  });

  it.each(texts)("keeps its finding when a file unreadable at base changes too: %s", (_label, text) => {
    const unreadable = modifiedFile("test/a.test.ts", text, `${text}\n`);
    const weakened = modifiedFile("test/z.test.ts", base, base.replace("  expect(b).toBe(2);\n", ""));
    const report = checkTree({
      diff: `${unreadable.diff}${weakened.diff}`,
      base: [...unreadable.base, ...weakened.base],
      head: [...unreadable.head, ...weakened.head],
    });
    expect(signalsOf(report, "TI05")).toEqual([expect.stringContaining("test/z.test.ts")]);
  });
});
