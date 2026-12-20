import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { detectTI12 } from "../src/signals/ti12.js";
import type {
  PythonSourceBinding,
  PythonSourceDefinition,
  PythonSourceIndexFile,
} from "../src/testIndex/pythonTypes.js";
import type { TestModuleMock } from "../src/testIndex/types.js";
import { measureGrowth } from "./growth.js";

// CORE-643 review fixes: the new lookup work grows linearly with its input. R2: many non-member patches of one class with
// many members (the class's own-lines answer is kept after the first scan). R1: many unresolvable bindings against many
// long changed paths (one bounded suffix query each). Each case runs detectTI12 at N and 4N and the ratio of the CPU
// times stays below 8 (linear work gives about 4, quadratic about 16). A warm-up run of each size is checked first, so
// a run that does nothing cannot pass.

const LIMIT = 8;

const changed = (path: string, first: number, last: number): DiffFile => ({
  path,
  oldPath: path,
  status: "modified",
  addedLines: [],
  newRanges: [{ start: first, count: last - first + 1 }],
});

function call(mocks: string[], diff: DiffFile[], sources: PythonSourceIndexFile[]): ReturnType<typeof detectTI12> {
  const headMocks: TestModuleMock[] = mocks.map((specifier, i) => ({ callee: "mocker.patch", specifier, line: i + 1 }));
  const touched = {
    pairs: [{ basePath: "t/a.py", headPath: "t/a.py", base: [], head: [], baseMocks: [], headMocks }],
    added: [],
  };
  return detectTI12(touched, diff, sources);
}

async function expectLinear(
  make: (n: number) => () => ReturnType<typeof detectTI12>,
  expectedFindings: (n: number) => number,
  small = 500,
): Promise<void> {
  const a = make(small);
  const b = make(small * 4);
  expect(a()).toHaveLength(expectedFindings(small));
  expect(b()).toHaveLength(expectedFindings(small * 4));
  const growth = await measureGrowth(a, b);
  expect(growth.ratio, growth.detail).toBeLessThan(LIMIT);
}

// The default 5000 ms test timeout is a hang ceiling here, not a measure: the growth clock is this thread's CPU time, so a
// loaded host waits longer in wall time for the same CPU time (the Release verify run 50665231363 timed out a sibling
// file with all test files running). The other growth tests set the same ceiling.
describe("TI12's Python lookup keeps linear growth with the review fixes", { timeout: 300_000 }, () => {
  it("with the number of non-member patches of one class that has as many members, the last gap holding the change", async () => {
    await expectLinear(
      (n) => {
        const definitions: PythonSourceDefinition[] = [
          { name: "C", kind: "class", line: 1, endLine: n * 2 + 2, parent: null, hasBases: false, rebound: [] },
        ];
        for (let i = 0; i < n; i++) {
          definitions.push({ name: "m", kind: "def", line: 2 + i * 2, endLine: 3 + i * 2, parent: 0 });
        }
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions, bindings: [], starImport: false, rebound: [], reboundAttrs: [] },
          },
        ];
        const diff = [changed("pkg/mod.py", n * 2 + 2, n * 2 + 2)];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.C.attr${i}`);
        return () => call(mocks, diff, sources);
      },
      // every target is the same file: one finding, at the first mock
      () => 1,
    );
  });

  it("with the number of unresolvable bindings followed against as many long changed paths", async () => {
    await expectLinear(
      (n) => {
        const bindings: PythonSourceBinding[] = Array.from({ length: n }, (_, i) => ({
          name: `X${i}`,
          level: 0,
          module: `zz${i}.sub`,
          attr: `X${i}`,
          plain: false,
        }));
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions: [], bindings, starImport: false, rebound: [], reboundAttrs: [] },
          },
        ];
        const longPath = (i: number) => `${Array.from({ length: 12 }, (_, j) => `d${j}x${i % 50}`).join("/")}/f${i}.py`;
        const diff = [changed("pkg/mod.py", 1, 1), ...Array.from({ length: n }, (_, i) => changed(longPath(i), 1, 1))];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.X${i}`);
        return () => call(mocks, diff, sources);
      },
      // no changed path ends with any followed module, so no mock counts
      () => 0,
    );
  });
});
