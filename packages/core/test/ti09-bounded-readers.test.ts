import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/index.js";
import { detectTI09 } from "../src/signals/ti09.js";
import { gainedPairs, readAddopts, splitAddopts } from "../src/testConfig/addopts.js";
import { readJs } from "../src/testConfig/readJs.js";
import { type ConfigValue, MAX_CONFIG_EXPANDED_CHARS } from "../src/testConfig/value.js";
import { measureGrowth } from "./growth.js";
import { FIXTURES, fixture } from "./helpers.js";
import { checkTree, modifiedFile, signalsOf } from "./tree-fixtures.js";

// A few hundred bytes of config must not stand for billions of values, and a long addopts must not cost its length for
// every option in it. Both ran the check out of memory.

/** Eight consts, each naming the one before it `width` times, used as `use(a8)`. */
const nested = (first: string, each: (name: string) => string, use: string) =>
  [
    `const a0 = ${first};`,
    ...Array.from({ length: 8 }, (_, i) => `const a${i + 1} = ${each(`a${i}`)};`),
    `export default ${use};`,
    "",
  ].join("\n");
const times = (width: number, name: string) => Array(width).fill(name).join(", ");

describe("a JS config whose names stand for more than the reader keeps", () => {
  it.each([
    ["arrays", nested('["x"]', (name) => `[${times(12, name)}]`, "{ test: { exclude: a8 } }")],
    [
      "objects",
      nested(
        '"x"',
        (name) => `{ k: ${name}, l: ${name}, m: ${name}, n: ${name}, o: ${name}, p: ${name}, q: ${name} }`,
        "{ test: a8 }",
      ),
    ],
    ["mergeConfig", nested("{ test: {} }", (name) => `mergeConfig(${times(12, name)})`, "a8")],
    [
      "one long text",
      `const long = "${"x".repeat(100_000)}";\nexport default { test: { exclude: [${times(2_000, "long")}] } };\n`,
    ],
    [
      "one long call",
      `const long = f("${"x".repeat(100_000)}");\nexport default { test: { exclude: [${times(2_000, "long")}] } };\n`,
    ],
  ])("refuses nested %s as too-large", (_label, text) => {
    expect(readJs("vitest.config.ts", text)).toEqual({ ok: false, reason: "too-large" });
  });

  it("reads names used several times, and a config near the text cap", () => {
    const shared = nested('"dist/**"', (name) => `[${name}, ${name}]`, "{ test: { exclude: a8 } }");
    expect(readJs("vitest.config.ts", shared).ok).toBe(true);
    const entries = Array.from({ length: 40_000 }, (_, i) => `"src/${i}"`).join(",");
    expect(entries.length * 2).toBeLessThan(MAX_CONFIG_EXPANDED_CHARS);
    const long = `const list = [${entries}];\nexport default { test: { include: list, exclude: list } };\n`;
    expect(readJs("vitest.config.ts", long).ok).toBe(true);
  });

  it("fails closed in check(): the changed config gives the (config) finding at the mode's level", () => {
    const text = nested('["x"]', (name) => `[${times(12, name)}]`, "{ test: { exclude: a8 } }");
    const report = checkTree(modifiedFile("vitest.config.ts", "export default { test: {} };\n", text));
    expect(signalsOf(report, "TI09")).toEqual([expect.stringMatching(/^block vitest\.config\.ts:\S+ \(config\)/)]);
    expect(report.verdict).toBe("fail");
  });
});

describe("a config with no settings to compare at base, refused at head", () => {
  const files = (name: string, side: "base" | "head", path: string) => {
    const full = `${FIXTURES}test-integrity/TI09/${name}/${side}/${path}.txt`;
    return existsSync(full) ? [{ path, text: readFileSync(full, "utf8") }] : [];
  };
  const runCase = (name: string, path: string, mode: "block" | "warn") =>
    detectTI09(
      parseUnifiedDiff(fixture(`test-integrity/TI09/${name}/change.diff`)),
      {
        base: { files: files(name, "base", path), dropped: [] },
        head: { files: files(name, "head", path), dropped: [] },
      },
      mode,
      [path],
    );

  it.each([
    ["block-vite-too-large-no-test-key", "vite.config.ts", "too-large"],
    ["block-added-vitest-too-deep", "vitest.config.ts", "too-deep"],
  ])("%s gives the (config) finding at the mode's level", (name, path, reason) => {
    for (const mode of ["block", "warn"] as const) {
      const { signals, unavailable } = runCase(name, path, mode);
      expect(signals).toEqual([
        {
          id: "TI09",
          severity: mode,
          path,
          line: null,
          detail: `(config) could not be read at head (${reason}), so the test settings it may add are not known.`,
        },
      ]);
      expect(unavailable).toEqual([{ path, reason }]);
    }
  });

  it("fails the check, and a syntax error there does not: no runner reads such a file", () => {
    const base = "export default { plugins: [] };\n";
    const deep = `export default { x: ${"[".repeat(250)}${"]".repeat(250)}, test: { allowOnly: true } };\n`;
    expect(checkTree(modifiedFile("vite.config.ts", base, deep)).verdict).toBe("fail");
    const template = "import {{ name }} from 'x';\nexport default { plugins: [] };\n";
    expect(signalsOf(checkTree(modifiedFile("vite.config.ts", base, template)), "TI09")).toEqual([]);
  });

  it("says nothing for a new .coveragerc, which holds no test settings", () => {
    const { signals, unavailable } = detectTI09(
      parseUnifiedDiff("--- /dev/null\n+++ b/pkg/.coveragerc\n@@ -0,0 +1 @@\n+[run]\n"),
      {
        base: { files: [], dropped: [] },
        head: { files: [], dropped: [{ path: "pkg/.coveragerc", reason: "too-large" }] },
      },
      "block",
      ["pkg/.coveragerc"],
    );
    expect(signals).toEqual([]);
    expect(unavailable).toEqual([{ path: "pkg/.coveragerc", reason: "too-large" }]);
  });

  it("says nothing when the base could not be read either", () => {
    const deep = `export default { x: ${"[".repeat(250)}${"]".repeat(250)} };\n`;
    expect(signalsOf(checkTree(modifiedFile("vite.config.ts", deep, `${deep}// more\n`)), "TI09")).toEqual([]);
  });
});

describe("a deep or commented JS config", () => {
  it("is refused well before the parser's stack ends, so every run gives the same answer", () => {
    const nest = (depth: number) => `export default { x: ${"[".repeat(depth)}${"]".repeat(depth)} };\n`;
    expect(readJs("vitest.config.ts", nest(150)).ok).toBe(true);
    const read = (value: string) => readJs("vitest.config.ts", `export default { x: ${value}, test: {} };\n`).ok;
    expect(read(Array(500).fill('"a"').join(" + ")), "a long + is one level").toBe(true);
    expect(read(`z${".a()".repeat(200)}`), "a chain of calls is one level").toBe(true);
    expect(read(Array(2_000).fill('"a"').join(" + ")), "past the bound of every test file").toBe(false);
    for (const depth of [250, 600, 5_000]) {
      expect(readJs("vitest.config.ts", nest(depth))).toEqual({ ok: false, reason: "too-deep" });
    }
  });

  it("scans the comment before a key once, not at each use of its const", async () => {
    // 100 times the uses of one key behind a long comment: a scan at each use would grow about as much.
    const config = (uses: number) => {
      const text = [
        "",
        "",
        `const a0 = {/*${"c".repeat(100_000)}*/ k: 1 };`,
        `const a1 = [${times(uses, "a0")}];`,
        `export default { test: { exclude: [${times(uses, "a1")}] } };`,
        "",
      ].join("\n");
      return () => readJs("vitest.config.ts", text);
    };
    const read = config(10)();
    expect(read.ok && JSON.stringify([...(read.root as { entries: Map<string, unknown> }).entries.keys()])).toBe(
      '["test"]',
    );
    const growth = await measureGrowth(config(15), config(150));
    expect(growth.ratio, growth.detail).toBeLessThan(4);
  }, 60_000);
});

describe("a JS config that uses one function many times", () => {
  it("looks for what the function returns once, not at each use", async () => {
    // Ten times the uses of one long function: a scan at each use would grow about as much.
    const config = (uses: number) => {
      const text = [
        `const f = () => {${";".repeat(40_000)} return {}; };`,
        `const m = mergeConfig(${times(uses, "f")}, m);`,
        "export default m;",
        "",
      ].join("\n");
      return () => readJs("vitest.config.ts", text);
    };
    expect(config(10)()).toMatchObject({ ok: true, root: { type: "object" } });
    const growth = await measureGrowth(config(10), config(100));
    expect(growth.ratio, growth.detail).toBeLessThan(4);
  }, 60_000);

  it("reads no single return as opaque each time", () => {
    const root = (body: string) => {
      const read = readJs("vitest.config.ts", `const f = () => {${body}};\nexport default mergeConfig(f, f);\n`);
      return read.ok ? read.root?.type : read.reason;
    };
    expect(root(" return { test: {} }; ")).toBe("object");
    for (const body of ["", " return; ", " if (a) return {}; ", " return {}; return {}; "]) {
      expect(root(body), body).toBe("opaque");
    }
  });
});

describe("a long pytest addopts", () => {
  const options = (count: number) => Array.from({ length: count }, (_, i) => `-k a${i}`).join(" ");
  const compare = (count: number) => () => {
    const tree = modifiedFile("pytest.ini", "[pytest]\n", `[pytest]\naddopts = ${options(count)}\n`);
    return checkTree(tree);
  };

  it("grows linearly with the options it gains", async () => {
    expect(signalsOf(compare(50)(), "TI09").length).toBeGreaterThan(0);
    const growth = await measureGrowth(compare(3_000), compare(12_000));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 60_000);

  it("still finds each gained option", () => {
    const value: ConfigValue = { type: "string", value: options(3) };
    expect(gainedPairs([], readAddopts(splitAddopts(value)).pairs).map((pair) => pair.value)).toEqual([
      "a0",
      "a1",
      "a2",
    ]);
  });
});
