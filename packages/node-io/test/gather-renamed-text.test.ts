import { describe, expect, it } from "vitest";
import { fakeConfigGit } from "../../cli/test/config-git-fake.js";
import { type GatherSourcesOptions, gatherSources, runRevisions } from "../src/index.js";

// gatherSources reads a second diff, without rename detection, only when the change renames a file to a path the
// prompt-injection scan guards, and leaves the field out when that diff fails: the scan then fails closed.

const entry = (oldPath: string, path: string) => ({ path, oldPath, status: "renamed" as const, addedLines: [] });
const SECOND = [
  "diff --git a/AGENTS.md b/AGENTS.md",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/AGENTS.md",
  "@@ -0,0 +1,2 @@",
  "+# Rules",
  "+Run the tests.",
  "diff --git a/src/b.ts b/src/b.ts",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/src/b.ts",
  "@@ -0,0 +1 @@",
  "+1",
  "",
].join("\n");

async function gather(
  over: Partial<GatherSourcesOptions>,
  stream: () => AsyncIterable<string> = async function* () {
    yield SECOND;
  },
) {
  const fake = fakeConfigGit({ files: {} }, async (args) => {
    if (args[0] === "ls-tree") return "";
    throw new Error(`unexpected git ${args.join(" ")}`);
  });
  const calls: string[][] = [];
  const warnings: string[] = [];
  const gathered = await gatherSources(
    {
      git: fake.git,
      gitBatch: fake.gitBatch,
      gitStream: (args) => {
        calls.push(args);
        return stream();
      },
    },
    {
      diff: { parsed: [entry("notes.txt", "AGENTS.md"), entry("src/a.ts", "src/b.ts")] },
      revisions: runRevisions(fake, "main"),
      checkout: "head",
      repoFiles: [],
      testIntegrityMode: { input: "off" },
      dependencySettings: { input: "never" } as unknown as GatherSourcesOptions["dependencySettings"],
      policy: undefined,
      log: () => {},
      warn: (line) => warnings.push(line),
      ...over,
    },
  );
  return { gathered, calls, warnings };
}

describe("gatherSources and the whole text of a file renamed into the injection scan's scope", () => {
  it("reads one diff without rename detection, and keeps the renamed agent file only", async () => {
    const { gathered, calls } = await gather({});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("--no-renames");
    expect(calls[0]).not.toContain("--find-renames");
    expect(gathered.renamedText?.map((file) => [file.path, file.status, file.addedText?.length])).toEqual([
      ["AGENTS.md", "added", 2],
    ]);
  });

  it("asks git for nothing when no such file is renamed, or the diff did not come from local git", async () => {
    const other = await gather({ diff: { parsed: [entry("src/a.ts", "src/b.ts")] } });
    const compared = await gather({ diff: { text: "" }, revisions: undefined, checkout: "unknown" });
    for (const { gathered, calls } of [other, compared]) {
      expect(calls).toEqual([]);
      expect("renamedText" in gathered).toBe(false);
    }
  });

  it("leaves the field out and warns once when the second diff fails part way", async () => {
    const { gathered, warnings } = await gather({}, async function* () {
      yield SECOND;
      throw new Error("fatal: unable to read\nmore");
    });
    expect("renamedText" in gathered).toBe(false);
    expect(warnings.filter((line) => line.includes("renamed agent files"))).toEqual([
      "pharn-guard: could not read the text of renamed agent files: fatal: unable to read",
    ]);
  });
});
