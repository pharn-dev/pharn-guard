import { describe, expect, it } from "vitest";
import { fakeConfigGit } from "../../cli/test/config-git-fake.js";
import { type GatherSourcesOptions, gatherSources, runRevisions } from "../src/index.js";

// CORE-1355: gatherSources reads the root tsconfig.json at the merge base, never HEAD or the working tree, and only
// when TI12 may inspect a JS/TS test file.

const BASE_TSCONFIG = '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n';
const HEAD_TSCONFIG = '{"compilerOptions":{"paths":{"@/*":["./nowhere/*"]}}}\n';

const JS_TEST_DIFF = [
  { path: "test/calc.test.ts", oldPath: "test/calc.test.ts", status: "modified" as const, addedLines: [1] },
];

function setup(
  files: Record<string, string>,
  over: Partial<GatherSourcesOptions> = {},
  headFiles?: Record<string, string>,
) {
  const fake = fakeConfigGit({ files, ...(headFiles === undefined ? {} : { headFiles }) }, async (args) => {
    if (args[0] === "ls-tree") return "";
    throw new Error(`unexpected git ${args.join(" ")}`);
  });
  const lines: string[] = [];
  const options: GatherSourcesOptions = {
    diff: { parsed: JS_TEST_DIFF },
    revisions: runRevisions(fake, "main"),
    checkout: "head",
    repoFiles: [],
    testIntegrityMode: { input: "block" },
    dependencySettings: { input: "never" } as unknown as GatherSourcesOptions["dependencySettings"],
    policy: undefined,
    log: (line) => lines.push(line),
    warn: (line) => lines.push(`warn ${line}`),
    ...over,
  };
  return { fake, options, lines };
}

const mentionsTsconfig = (inputs: string[]) => inputs.some((input) => input.includes("tsconfig.json"));

describe("gatherSources and the merge-base tsconfig.json", () => {
  it("reads the merge-base tsconfig.json even when HEAD edits it", async () => {
    const { fake, options } = setup(
      { "tsconfig.json": BASE_TSCONFIG, "test/calc.test.ts": "it('a', () => {});" },
      { repoFiles: ["tsconfig.json", "test/calc.test.ts"] },
      { "tsconfig.json": HEAD_TSCONFIG, "test/calc.test.ts": "it('a', () => {});" },
    );
    const gathered = await gatherSources(fake, options);
    expect(gathered.baseTsconfig).toBe(BASE_TSCONFIG);
  });

  it("makes no git call when repoFiles lacks tsconfig.json and the diff does not touch it", async () => {
    const { fake, options } = setup({ "tsconfig.json": BASE_TSCONFIG }, { repoFiles: ["test/calc.test.ts"] });
    const gathered = await gatherSources(fake, options);
    expect("baseTsconfig" in gathered).toBe(false);
    expect(mentionsTsconfig(fake.batchInputs)).toBe(false);
  });

  it("reads the merge-base copy when repoFiles lacks it because the diff deletes it", async () => {
    const deleted = { path: "tsconfig.json", oldPath: "tsconfig.json", status: "deleted" as const, addedLines: [] };
    const { fake, options } = setup(
      { "tsconfig.json": BASE_TSCONFIG },
      { repoFiles: ["test/calc.test.ts"], diff: { parsed: [...JS_TEST_DIFF, deleted] } },
    );
    const gathered = await gatherSources(fake, options);
    expect(gathered.baseTsconfig).toBe(BASE_TSCONFIG);
  });

  it("reads nothing when the diff has no JS/TS test file", async () => {
    for (const parsed of [
      [],
      [{ path: "src/calc.ts", oldPath: "src/calc.ts", status: "modified" as const, addedLines: [1] }],
      [{ path: "tests/test_calc.py", oldPath: "tests/test_calc.py", status: "modified" as const, addedLines: [1] }],
      [{ path: "test/calc.test.ts", oldPath: "test/calc.test.ts", status: "deleted" as const, addedLines: [] }],
    ]) {
      const { fake, options } = setup(
        { "tsconfig.json": BASE_TSCONFIG },
        { repoFiles: ["tsconfig.json"], diff: { parsed } },
      );
      const gathered = await gatherSources(fake, options);
      expect("baseTsconfig" in gathered).toBe(false);
      expect(mentionsTsconfig(fake.batchInputs)).toBe(false);
    }
  });

  it("adds nothing and logs nothing when tsconfig.json is absent at the merge base", async () => {
    const { fake, options, lines } = setup({ "src/a.ts": "x" });
    const gathered = await gatherSources(fake, options);
    expect("baseTsconfig" in gathered).toBe(false);
    expect(lines.filter((line) => line.includes("tsconfig.json"))).toEqual([]);
  });

  it("adds nothing and logs one line without file text when tsconfig.json is unreadable (symlink)", async () => {
    const files = { "tsconfig.json": { symlink: "secret-target" } } as unknown as Record<string, string>;
    const { fake, options, lines } = setup(files);
    const gathered = await gatherSources(fake, options);
    expect("baseTsconfig" in gathered).toBe(false);
    const logged = lines.filter((line) => line.includes("tsconfig.json"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("secret-target");
  });

  it("reads nothing in mode off", async () => {
    const { fake, options } = setup(
      { "tsconfig.json": BASE_TSCONFIG },
      { repoFiles: ["tsconfig.json"], testIntegrityMode: { input: "off" } },
    );
    const gathered = await gatherSources(fake, options);
    expect("baseTsconfig" in gathered).toBe(false);
    expect(mentionsTsconfig(fake.batchInputs)).toBe(false);
  });

  it("reads nothing with a compare-API diff, unavailable diff, PR-number mode, or no revisions", async () => {
    for (const over of [
      { diff: { text: "" } },
      { diff: { unavailable: "x" } },
      { checkout: "pr-number" as const },
      { revisions: undefined },
    ]) {
      const { fake, options } = setup({ "tsconfig.json": BASE_TSCONFIG }, { repoFiles: ["tsconfig.json"], ...over });
      const gathered = await gatherSources(fake, options);
      expect("baseTsconfig" in gathered, JSON.stringify(over)).toBe(false);
      expect(mentionsTsconfig(fake.batchInputs), JSON.stringify(over)).toBe(false);
    }
  });
});
