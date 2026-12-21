import { describe, expect, it } from "vitest";
import { pythonIndexFromRaw } from "../src/testIndex/pythonRaw.js";

// CORE-643: the source part of the interpreter's output is validated strictly: every format break is `bad-output`.

const parsedBind = (over: Record<string, unknown> = {}) => ({
  name: "a",
  level: 0,
  module: "a.b",
  attr: null,
  plain: false,
  ...over,
});
const parsedDef = (over: Record<string, unknown> = {}) => ({
  name: "f",
  kind: "def",
  line: 1,
  endLine: 2,
  parent: null,
  ...over,
});
const parsedEntry = (over: Record<string, unknown> = {}) => ({
  id: 0,
  parsed: true,
  defs: [parsedDef()],
  binds: [parsedBind()],
  star: false,
  rebound: [],
  reboundAttrs: [],
  ...over,
});

/** One source entry, as the whole output of a run with no test file and one source. */
const run = (entry: unknown) => pythonIndexFromRaw(JSON.stringify([entry]), 0, 1);

function omit(object: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _gone, ...rest } = object;
  return rest;
}

describe("pythonIndexFromRaw with a source part", () => {
  it("maps a parsed and a refused source entry, after the test entries", () => {
    const refused = { id: 1, parsed: false, reason: "syntax-error" };
    const output = JSON.stringify([
      { id: 0, parsed: false, reason: "too-large" },
      refused,
      parsedEntry({ id: 2, binds: [parsedBind({ name: "a", module: "a.b", plain: true })] }),
    ]);
    const result = pythonIndexFromRaw(output, 1, 2);
    expect(result).toMatchObject({ available: true });
    if (!result.available) return;
    expect(result.results).toEqual([{ parsed: false, reason: "too-large" }]);
    expect(result.sources).toEqual([
      { parsed: false, reason: "syntax-error" },
      {
        parsed: true,
        definitions: [{ name: "f", kind: "def", line: 1, endLine: 2, parent: null }],
        bindings: [{ name: "a", level: 0, module: "a.b", attr: null, plain: true }],
        starImport: false,
        rebound: [],
        reboundAttrs: [],
      },
    ]);
  });

  it("keeps today's result shape when no source is expected", () => {
    const result = pythonIndexFromRaw("[]", 0);
    expect(result).toEqual({ available: true, results: [], imports: [], aliases: [], selfComparisons: [] });
    expect("sources" in result).toBe(false);
  });

  const BAD: [string, unknown][] = [
    ["a bind with a key missing", parsedEntry({ binds: [omit(parsedBind(), "attr")] })],
    ["a bind with an extra key", parsedEntry({ binds: [parsedBind({ extra: 1 })] })],
    ["a bind without plain", parsedEntry({ binds: [omit(parsedBind(), "plain")] })],
    ["an empty module at level 0", parsedEntry({ binds: [parsedBind({ module: "" })] })],
    ["a module with an empty part", parsedEntry({ binds: [parsedBind({ module: "a..b" })] })],
    ["a module with a trailing dot", parsedEntry({ binds: [parsedBind({ module: "a." })] })],
    ["an empty attr", parsedEntry({ binds: [parsedBind({ attr: "" })] })],
    ["a null attr at level 1", parsedEntry({ binds: [parsedBind({ level: 1, module: "x" })] })],
    ["plain at level 1", parsedEntry({ binds: [parsedBind({ level: 1, attr: "n", plain: true })] })],
    ["plain with an attr", parsedEntry({ binds: [parsedBind({ attr: "n", plain: true, name: "a" })] })],
    ["plain with a name that is not the first part", parsedEntry({ binds: [parsedBind({ name: "z", plain: true })] })],
    ["a level over 500", parsedEntry({ binds: [parsedBind({ level: 501, attr: "n" })] })],
    ["a def name of 501 units", parsedEntry({ defs: [parsedDef({ name: "x".repeat(501) })] })],
    ["a def with an endLine before its line", parsedEntry({ defs: [parsedDef({ line: 5, endLine: 4 })] })],
    ["a parent that is not an earlier def", parsedEntry({ defs: [parsedDef({ parent: 0 })] })],
    ["a parent that is not a class", parsedEntry({ defs: [parsedDef(), parsedDef({ name: "g", parent: 0 })] })],
    ["a refused entry with an unknown reason", { id: 0, parsed: false, reason: "nope" }],
    ["a refused entry with an extra key", { id: 0, parsed: false, reason: "too-large", extra: 1 }],
    ["an id that is not its position", parsedEntry({ id: 3 })],
    ["star that is not a boolean", parsedEntry({ star: 1 })],
  ];
  for (const [title, entry] of BAD) {
    it(`is bad-output for ${title}`, () => {
      expect(run(entry)).toMatchObject({ available: false, reason: "bad-output" });
    });
  }

  it("accepts a name of 250 non-BMP characters (500 UTF-16 units) and refuses one of 501 units", () => {
    const name = "\u{1D4D0}".repeat(250);
    expect(name.length).toBe(500);
    expect(run(parsedEntry({ defs: [parsedDef({ name })] }))).toMatchObject({ available: true });
    expect(run(parsedEntry({ defs: [parsedDef({ name: `${name}x` })] }))).toMatchObject({ available: false });
  });

  it("accepts a class with a member, a relative import and `from . import n`", () => {
    const entry = parsedEntry({
      defs: [
        parsedDef({ name: "C", kind: "class", hasBases: false, rebound: [] }),
        parsedDef({ name: "m", parent: 0 }),
      ],
      binds: [
        parsedBind({ level: 1, module: "", attr: "n", name: "n" }),
        parsedBind({ level: 2, module: "x.y", attr: "z", name: "z" }),
      ],
    });
    expect(run(entry)).toMatchObject({ available: true });
  });

  it("names the entry and the field in the detail, never a value", () => {
    const result = run(parsedEntry({ defs: [parsedDef({ name: "SECRET".repeat(100) })] }));
    expect(result).toMatchObject({ available: false });
    if (result.available) return;
    expect(result.detail).toContain("source entry 0");
    expect(result.detail).not.toContain("SECRET");
  });
});
