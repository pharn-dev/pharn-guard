import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { shadowBindingLines } from "../src/signals/runnerShadow.js";
import { exitCallLines } from "../src/signals/ti03Exit.js";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import { measureGrowth } from "./growth.js";

// The new readers are linear: the exit reader and the shadow reader over kept lines, and an index walk over many
// top-level statements. Four times the input takes less than 8 times as long (linear work gives about 4, quadratic 16).

const TIMEOUT = 120_000;
const SMALL = 2_000;
const LARGE = 8_000;
const LIMIT = 8;
const NODE_EXIT = ["process", "exit"].join(".");

function fileOf(path: string, added: string[], removed: string[]): DiffFile {
  return {
    path,
    oldPath: path,
    status: "modified",
    addedLines: added.map((_, i) => i + 1),
    hunks: [
      {
        oldStart: 1,
        newStart: 1,
        added: added.map((text, i) => ({ line: i + 1, text })),
        removed: removed.map((text, i) => ({ line: i + 1, text })),
      },
    ],
  };
}

/** Exit lines, a quarter of them with a removed twin of the same text, the rest edits of one token. */
function exitFile(n: number): DiffFile {
  const added = Array.from({ length: n }, (_, i) => `  ${NODE_EXIT}(${i % 7});`);
  const removed = Array.from({ length: Math.floor(n / 2) }, (_, i) => `  ${NODE_EXIT}(${i % 11});`);
  return fileOf("src/big.test.ts", added, removed);
}

function shadowFile(n: number): DiffFile {
  const names = ["expect", "assert", "it", "test", "describe", "expected", "items"];
  const added = Array.from({ length: n }, (_, i) => `  const ${names[i % names.length]} = ${i};`);
  const removed = Array.from({ length: Math.floor(n / 2) }, (_, i) => `  let ${names[i % names.length]} = ${i};`);
  return fileOf("src/big.test.ts", added, removed);
}

function walkText(n: number): string {
  const lines = ['import { expect, it } from "vitest";'];
  for (let i = 0; i < n; i++) lines.push(`const value${i} = ${i};`);
  lines.push('it("t", (ctx) => {', "  ctx.skip();", "  if (false) { expect(1).toBe(1); }", "});");
  return `${lines.join("\n")}\n`;
}

async function ratio(small: () => unknown, large: () => unknown): Promise<number> {
  small();
  large();
  return (await measureGrowth(small, large)).ratio;
}

describe("the switched-off readers grow linearly", () => {
  it(
    "the exit reader over added and removed exit lines",
    async () => {
      const small = exitFile(SMALL);
      const large = exitFile(LARGE);
      expect(exitCallLines(small, false).length, "control: the reader finds lines").toBeGreaterThan(0);
      expect(
        await ratio(
          () => exitCallLines(small, false),
          () => exitCallLines(large, false),
        ),
      ).toBeLessThan(LIMIT);
    },
    TIMEOUT,
  );

  it(
    "the shadow reader over added and removed binding lines",
    async () => {
      const small = shadowFile(SMALL);
      const large = shadowFile(LARGE);
      const names = new Set(["expect", "assert", "it", "test", "describe"]);
      // Every removed line may account for an added binding, so the reader does all of its work.
      const credit = (file: DiffFile) => new Set((file.hunks ?? []).flatMap((h) => h.removed.map((e) => e.line)));
      const smallCredit = credit(small);
      const largeCredit = credit(large);
      expect(shadowBindingLines(small, names, smallCredit).length, "control: the reader finds lines").toBeGreaterThan(
        0,
      );
      expect(
        await ratio(
          () => shadowBindingLines(small, names, smallCredit),
          () => shadowBindingLines(large, names, largeCredit),
        ),
      ).toBeLessThan(LIMIT);
    },
    TIMEOUT,
  );

  it(
    "an index walk over many top-level statements, with the new flags and runner names collected",
    async () => {
      const small = walkText(SMALL);
      const large = walkText(LARGE);
      const control = indexTestFile("src/big.test.ts", small);
      expect(control.parsed, "control: the file indexes").toBe(true);
      expect(
        await ratio(
          () => indexTestFile("src/big.test.ts", small),
          () => indexTestFile("src/big.test.ts", large),
        ),
      ).toBeLessThan(LIMIT);
    },
    TIMEOUT,
  );
});
