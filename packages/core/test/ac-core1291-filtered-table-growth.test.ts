import { describe, expect, it } from "vitest";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import { measureGrowth } from "./growth.js";

// CORE-1291, second review of #447: the filtered-table check read the first argument of every call of a method chain,
// and the test index reads the chain again from each call in it, so a chain of calls that each carry a large array
// literal grew with the square of its length. Each `.each`/`.for` table is now read once, through a per-file cache.
const LIMIT = 8;
const ELEMENTS = 520;

/** A test file holding one chain of `links` calls, each passed an array literal of `ELEMENTS` numbers. */
function chainFile(links: number): string {
  const table = `[${Array.from({ length: ELEMENTS }, () => "0").join(",")}]`;
  return `x${`.a(${table})`.repeat(links)};\n`;
}

// The default 5000 ms test timeout is a hang ceiling here, not a measure; the other growth tests set the same ceiling.
describe("the test index stays linear in a method chain whose calls each carry an array literal", {
  timeout: 300_000,
}, () => {
  it("indexing a chain of 4N calls takes about four times as long as a chain of N calls", async () => {
    const small = chainFile(120);
    const large = chainFile(480);
    expect(indexTestFile("src/chain.test.ts", small).parsed).toBe(true);
    expect(indexTestFile("src/chain.test.ts", large).parsed).toBe(true);
    const growth = await measureGrowth(
      () => indexTestFile("src/chain.test.ts", small),
      () => indexTestFile("src/chain.test.ts", large),
    );
    expect(growth.ratio, growth.detail).toBeLessThan(LIMIT);
  });

  // CORE-1291, fourth review of #447: a helper holding `depth` nested filtered loops, called from `depth` nested
  // filtered loops, gave every helper loop its own stacked copy of the caller's chain, so the cost grew with the cube
  // of the depth; the copies are now shared link by link.
  it("indexing a helper with 4N nested filtered loops called from 4N nested filtered loops stays near-linear", async () => {
    const file = (depth: number) => {
      const loops = (name: string) =>
        Array.from({ length: depth }, (_, i) => `for (const ${name}${i} of [1].filter((x) => x > ${i})) {`).join("\n");
      const inner = Array.from(
        { length: depth },
        (_, i) => `for (const b${i} of [1].filter((x) => x > ${i})) { it("t${i}", () => {});`,
      ).join("\n");
      return `function reg() {\n${inner}\n${"}".repeat(depth)}\n}\n${loops("a")}\nreg();\n${"}".repeat(depth)}\n`;
    };
    const small = file(100);
    const large = file(400);
    expect(indexTestFile("src/nested.test.ts", small).parsed).toBe(true);
    expect(indexTestFile("src/nested.test.ts", large).parsed).toBe(true);
    const growth = await measureGrowth(
      () => indexTestFile("src/nested.test.ts", small),
      () => indexTestFile("src/nested.test.ts", large),
    );
    expect(growth.ratio, growth.detail).toBeLessThan(LIMIT);
  });
});
