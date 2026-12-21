import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { detectTI12 } from "../src/signals/ti12.js";
import { parseTsPathAliases } from "../src/signals/tsPathAliases.js";
import type { TestModuleMock } from "../src/testIndex/types.js";
import { measureGrowth, threadCpuMs } from "./growth.js";

// CORE-1355: tsconfig path-alias matching uses a compressed prefix/suffix radix trie with per-table memoization so
// worst-case inputs (1,000 long shared-prefix patterns x tens of thousands of distinct unmatched mocks across both
// `plan` and `byModule` passes) stay far below the 15 s CPU hang ceiling and grow linearly.

const LIMIT = 8;
const HANG_CEILING_MS = 15_000;

function makeTsconfig(count: number, sharedPrefix = ""): string {
  const paths: Record<string, string[]> = {};
  for (let i = 0; i < count; i++) {
    paths[`${sharedPrefix}@pkg${i}/*`] = [`./packages/pkg${i}/src/*`];
  }
  return JSON.stringify({ compilerOptions: { paths } });
}

function makeDiff(count: number): DiffFile[] {
  return Array.from({ length: count }, (_, i) => ({
    path: `packages/pkg${i}/src/mod.ts`,
    oldPath: `packages/pkg${i}/src/mod.ts`,
    status: "modified",
    addedLines: [1],
  }));
}

function makeMocks(count: number, patternCount: number): TestModuleMock[] {
  return Array.from({ length: count }, (_, i) => ({
    callee: "vi.mock",
    specifier: `@pkg${i % patternCount}/mod`,
    line: i + 1,
  }));
}

describe("TI12 alias resolution stays within CPU ceiling and linear growth", { timeout: 300_000 }, () => {
  it("resolves 1,000 patterns against 1,000 mocks well under the 15 s CPU ceiling", () => {
    const aliases = parseTsPathAliases(makeTsconfig(1000));
    expect(aliases).not.toBeNull();
    const diff = makeDiff(1000);
    const touched = {
      pairs: [
        {
          basePath: "test/all.test.ts",
          headPath: "test/all.test.ts",
          base: [],
          head: [],
          baseMocks: [],
          headMocks: makeMocks(1000, 1000),
        },
      ],
      added: [],
    };
    const started = threadCpuMs();
    const findings = detectTI12(touched, diff, undefined, aliases);
    const elapsed = threadCpuMs() - started;
    expect(findings).toHaveLength(1000);
    expect(elapsed).toBeLessThan(HANG_CEILING_MS);
  });

  it("handles 500 shared-990-char-prefix wildcards against 16,000 distinct unmatched mocks well under 15 s", () => {
    const shared = "a".repeat(980);
    const aliases = parseTsPathAliases(makeTsconfig(500, shared));
    expect(aliases).not.toBeNull();
    const diff = makeDiff(1);
    const headMocks: TestModuleMock[] = Array.from({ length: 16_000 }, (_, i) => ({
      callee: "vi.mock",
      specifier: `${shared}@miss${i}/mod`,
      line: i + 1,
    }));
    const touched = {
      pairs: [
        {
          basePath: "test/all.test.ts",
          headPath: "test/all.test.ts",
          base: [],
          head: [],
          baseMocks: [],
          headMocks,
        },
      ],
      added: [],
    };
    const started = threadCpuMs();
    const findings = detectTI12(touched, diff, undefined, aliases);
    const elapsed = threadCpuMs() - started;
    expect(findings).toHaveLength(0);
    expect(elapsed).toBeLessThan(HANG_CEILING_MS);
  });

  it("grows linearly when scaling both pattern count and distinct unmatched mock count together", async () => {
    const shared = "p".repeat(100);
    const diff = makeDiff(1);
    const make = (n: number) => {
      const config = makeTsconfig(n, shared);
      const headMocks: TestModuleMock[] = Array.from({ length: n * 4 }, (_, i) => ({
        callee: "vi.mock",
        specifier: `${shared}@miss${i}/mod`,
        line: i + 1,
      }));
      const touched = {
        pairs: [
          {
            basePath: "test/all.test.ts",
            headPath: "test/all.test.ts",
            base: [],
            head: [],
            baseMocks: [],
            headMocks,
          },
        ],
        added: [],
      };
      return () => detectTI12(touched, diff, undefined, parseTsPathAliases(config));
    };
    const small = make(250);
    const large = make(1000);
    expect(small()).toHaveLength(0);
    expect(large()).toHaveLength(0);
    const growth = await measureGrowth(small, large);
    expect(growth.ratio, growth.detail).toBeLessThan(LIMIT);
  });
});
