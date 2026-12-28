import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TreeFixture } from "./tree-fixtures.js";

// TypeScript's scanner keeps one counter that no reset clears. A parse that throws inside a `function(…)` type leaves it
// raised, and every later file then loses a `*` that starts a line, with no syntax error. The run must end there. Each test
// gets a TypeScript of its own: the counter would stay raised for the next one.

/** The modules under test on a TypeScript just loaded. */
async function fresh() {
  const require = createRequire(new URL("../package.json", import.meta.url));
  const path = require.resolve("typescript5");
  delete require.cache[path];
  const ts = require(path) as object;
  vi.resetModules();
  vi.doMock("typescript5", () => ({ ...ts, default: ts }));
  const [{ parseTestFile }, { checkTree, modifiedFile }] = await Promise.all([
    import("../src/testIndex/parse.js"),
    import("./tree-fixtures.js"),
  ]);
  return { parseTestFile, checkTree, modifiedFile };
}

afterEach(() => {
  vi.doUnmock("typescript5");
  vi.resetModules();
});

const SPOILING: ReadonlyArray<[label: string, text: string]> = [
  ["stopped", `let x: function((a=${"async(a=".repeat(18)}1${")".repeat(18)})=>void): void;\n`],
  ["out of stack", `let x: ${"function(\n".repeat(20_000)}`],
];
const CANNOT_READ = /TypeScript's parser cannot read another file in this run/;

describe.each(SPOILING)("a parser left unfit by a file it gave up on: %s", (_label, text) => {
  it("reads no later file", async () => {
    const { parseTestFile } = await fresh();
    expect(parseTestFile("ts", "let y: function(string): void;\n").ok).toBe(true);
    expect(parseTestFile("ts", "a\n* b;\n")).toMatchObject({ ok: true, syntaxErrors: 0 });
    expect(parseTestFile("ts", text).ok).toBe(false);
    for (let i = 0; i < 2; i++) expect(() => parseTestFile("ts", "const a = 1;\n")).toThrow(CANNOT_READ);
  });

  it("ends the run instead of passing a config change it would misread", async () => {
    const { checkTree, modifiedFile } = await fresh();
    const base = "export default defineConfig({ test: { coverage: { thresholds: { lines: 80 } } } });\n";
    // The value is `{}`: the `*` makes the call an operand.
    const config = modifiedFile("vitest.config.ts", base, base.replace(";", "\n  * 0 || {};"));
    const alone = checkTree(config);
    expect(alone.testIntegrity.signals).toEqual([expect.objectContaining({ id: "TI09", severity: "block" })]);

    const lines = text.split("\n").slice(0, -1);
    const added = [
      "diff --git a/test/a.test.ts b/test/a.test.ts",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/test/a.test.ts",
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      "",
    ].join("\n");
    const both: TreeFixture = {
      diff: `${added}${config.diff}`,
      base: config.base,
      head: [{ path: "test/a.test.ts", text }, ...config.head],
    };
    expect(() => checkTree(both)).toThrow(CANNOT_READ);
  });

  it("still reports when no other file is left to read", async () => {
    const { checkTree, modifiedFile } = await fresh();
    const report = checkTree(modifiedFile("test/a.test.ts", 'it("adds", () => {});\n', text));
    expect(report.messages.find((m) => m.code === "TEST_INTEGRITY_INDEX_UNAVAILABLE")?.level).toBe("error");
    expect(report.verdict).toBe("fail");
  });
});
