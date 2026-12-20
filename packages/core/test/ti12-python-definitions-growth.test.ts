import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { detectTI12 } from "../src/signals/ti12.js";
import type { PythonSourceDefinition, PythonSourceIndexFile } from "../src/testIndex/pythonTypes.js";
import type { TestModuleMock } from "../src/testIndex/types.js";
import { measureGrowth } from "./growth.js";

// CORE-643: the lookup grows linearly with its input. Each case runs detectTI12 at N and 4N and the ratio of the CPU
// times stays below 8 (linear work gives about 4, quadratic about 16). A warm-up run of each size is checked first, so
// a run that does nothing cannot pass. No wall-clock ceiling is asserted.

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
describe("TI12's Python lookup grows linearly", { timeout: 300_000 }, () => {
  it("with the number of distinct mocks of one changed file", async () => {
    await expectLinear(
      (n) => {
        const mocks = Array.from({ length: n }, (_, i) => `pkg.mod.total.attr${i}`);
        const sources: PythonSourceIndexFile[] = [
          {
            path: "pkg/mod.py",
            result: {
              parsed: true,
              definitions: [{ name: "total", kind: "def", line: 1, endLine: 5, parent: null }],
              bindings: [],
              starImport: false,
              rebound: [],
              reboundAttrs: [],
            },
          },
        ];
        const diff = [changed("pkg/mod.py", 2, 3)];
        return () => call(mocks, diff, sources);
      },
      () => 1,
    );
  });

  it("with the size of the source index (definitions and members of one class)", async () => {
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
        return () => call(["pkg.mod.C.m"], diff, sources);
      },
      () => 0,
    );
  });

  it("with one long specifier whose module search walks every part", async () => {
    await expectLinear(
      (n) => {
        const parts = Array.from({ length: n }, (_, i) => `p${i}`);
        const sources: PythonSourceIndexFile[] = [];
        const diff = [changed(`${parts.slice(0, n - 1).join("/")}.py`, 1, 1)];
        const specifier = `${parts.join(".")}.x`;
        return () => call([specifier], diff, sources);
      },
      () => 1,
      1000,
    );
  });

  it("with the same name bound by many imports across three chained changed files", async () => {
    await expectLinear(
      (n) => {
        const names = ["a", "b", "c"];
        const sources: PythonSourceIndexFile[] = names.map((name, index) => ({
          path: `pkg/${name}.py`,
          result: {
            parsed: true,
            definitions: [],
            bindings: Array.from({ length: n }, (_, i) => ({
              name: "X",
              level: 1,
              module: index < 2 ? `${names[index + 1]}${i % 7}` : `z${i}`,
              attr: "X",
              plain: false,
            })),
            starImport: false,
            rebound: [],
            reboundAttrs: [],
          },
        }));
        const diff = names.map((name) => changed(`pkg/${name}.py`, 1, 1));
        return () => call(["pkg.a.X"], diff, sources);
      },
      // every binding goes to a module that is no changed file, so none counts
      () => 0,
      200,
    );
  });

  it("with one long changed path that many lookups reach", async () => {
    await expectLinear(
      (n) => {
        const dir = Array.from({ length: n }, (_, i) => `d${i}`).join("/");
        const path = `${dir}/mod.py`;
        const sources: PythonSourceIndexFile[] = [
          {
            path,
            result: {
              parsed: true,
              definitions: [{ name: "total", kind: "def", line: 1, endLine: 5, parent: null }],
              bindings: [{ name: "x", level: 1, module: "y", attr: "x", plain: false }],
              starImport: false,
              rebound: [],
              reboundAttrs: [],
            },
          },
        ];
        const diff = [changed(path, 2, 3)];
        const mocks = Array.from({ length: 200 }, (_, i) => `${dir.split("/").join(".")}.mod.total.attr${i}`);
        return () => call(mocks, diff, sources);
      },
      () => 1,
      200,
    );
  });
});
