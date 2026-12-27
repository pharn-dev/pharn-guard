import { describe, expect, it } from "vitest";
import { gainedPairs, readAddopts, splitAddopts } from "../src/testConfig/addopts.js";
import { readJs } from "../src/testConfig/readJs.js";
import { type ConfigValue, MAX_CONFIG_EXPANDED_CHARS } from "../src/testConfig/value.js";
import { measureGrowth } from "./growth.js";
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
