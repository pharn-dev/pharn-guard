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

// CORE-643 round 2: the new charged walks grow linearly with their input. S1: many followed bindings against many deep
// changed paths (the directory trie and one bounded walk per binding). S4: many attribute paths and many mocks (the
// attribute trie). S3: many names in a class's rebound set and many mocks of that class. Each case runs detectTI12 at N
// and 4N and the ratio of the CPU times stays below 8 (linear work gives about 4, quadratic about 16). The finding
// count of each size is checked first, so a run that does nothing cannot pass.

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

const klass = (endLine: number, rebound: string[]): PythonSourceDefinition => ({
  name: "C",
  kind: "class",
  line: 1,
  endLine,
  parent: null,
  hasBases: false,
  rebound,
});

// The test's own timeout is a hang ceiling, not a measure: the growth clock is this thread's CPU time, so on a loaded
// host a test waits longer in wall time for the same CPU time (the Release verify run 50665231363 hit the default 5000
// ms with all 1475 test files running, the same test passes in 0.4 s alone). The other growth tests set the same ceiling.
describe("TI12's Python lookup keeps linear growth with the round-2 walks", { timeout: 300_000 }, () => {
  it("with many followed bindings against many deep changed directories (S1)", async () => {
    await expectLinear(
      (n) => {
        const bindings: PythonSourceBinding[] = Array.from({ length: n }, (_, i) => ({
          name: `X${i}`,
          level: 0,
          module: `zz${i}.s1.s2.s3`,
          attr: `X${i}`,
          plain: false,
        }));
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions: [], bindings, starImport: false, rebound: [], reboundAttrs: [] },
          },
        ];
        const deep = (i: number) => `${Array.from({ length: 12 }, (_, j) => `d${j}x${i % 50}`).join("/")}/f${i}.py`;
        const diff = [changed("pkg/mod.py", 1, 1), ...Array.from({ length: n }, (_, i) => changed(deep(i), 1, 1))];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.X${i}`);
        return () => call(mocks, diff, sources);
      },
      // `pkg` holds the changed pkg/mod.py but no binding names it: every module is a zz directory no path has
      () => 0,
    );
  });

  it("with many attribute paths and many mocks that start with none of them (S4)", async () => {
    await expectLinear(
      (n) => {
        const definitions: PythonSourceDefinition[] = [klass(2, [])];
        const reboundAttrs = Array.from({ length: n }, (_, i) => `C.p${i}`);
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions, bindings: [], starImport: false, rebound: [], reboundAttrs },
          },
        ];
        const diff = [changed("pkg/mod.py", 9, 9)];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.C.m${i}`);
        return () => call(mocks, diff, sources);
      },
      () => 0,
    );
  });

  it("with many attribute paths and many mocks that start with one (S4)", async () => {
    await expectLinear(
      (n) => {
        const definitions: PythonSourceDefinition[] = [klass(2, [])];
        const reboundAttrs = Array.from({ length: n }, (_, i) => `C.p${i}`);
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions, bindings: [], starImport: false, rebound: [], reboundAttrs },
          },
        ];
        const diff = [changed("pkg/mod.py", 9, 9)];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.C.p${i}`);
        return () => call(mocks, diff, sources);
      },
      // every mock is the same file: one finding, at the first mock
      () => 1,
    );
  });

  it("with many names in a class's rebound set and many mocks of that class (S3)", async () => {
    await expectLinear(
      (n) => {
        const definitions: PythonSourceDefinition[] = [
          klass(
            2,
            Array.from({ length: n }, (_, i) => `y${i}`),
          ),
        ];
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: { parsed: true, definitions, bindings: [], starImport: false, rebound: [], reboundAttrs: [] },
          },
        ];
        const diff = [changed("pkg/mod.py", 9, 9)];
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.C.x${i}`);
        return () => call(mocks, diff, sources);
      },
      () => 0,
    );
  });
});
