import { describe, expect, it } from "vitest";
import { fakeConfigGit } from "../../cli/test/config-git-fake.js";
import { type GatherSourcesOptions, gatherSources, runRevisions } from "../src/index.js";

// CORE-1347: gatherSources reads added text via `git diff --text` for non-Markdown binary-marked files only after
// verifying their HEAD blobs are valid UTF-8 without NUL bytes.

const binaryEntry = (path: string, status: "added" | "modified" = "added") => ({
  path,
  oldPath: path,
  status,
  addedLines: [],
  binary: true as const,
});

const TEXT_DIFF = [
  "diff --git a/notes.txt b/notes.txt",
  "new file mode 100644",
  "index 0000000..1111111",
  "--- /dev/null",
  "+++ b/notes.txt",
  "@@ -0,0 +1,2 @@",
  "+hello",
  "+world",
  "",
].join("\n");

async function gather(
  files: Record<string, string | Buffer>,
  over: Partial<GatherSourcesOptions>,
  stream: () => AsyncIterable<string> = async function* () {
    yield TEXT_DIFF;
  },
) {
  const fake = fakeConfigGit({ files: {}, headFiles: files }, async (args) => {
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
      diff: { parsed: [binaryEntry("notes.txt"), binaryEntry("logo.png"), binaryEntry("raw.bin")] },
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

describe("CORE-1347: gatherSources binaryText for attribute-hidden UTF-8 files", () => {
  it("verifies UTF-8 blobs first and streams git diff --text only for verified text paths", async () => {
    const { gathered, calls } = await gather(
      {
        "notes.txt": "hello\nworld\n",
        "raw.bin": Buffer.from([0x00, 0x01, 0x02, 0x03]),
      },
      {},
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("--text");
    expect(calls[0]).toContain(":(literal)notes.txt");
    expect(calls[0]).not.toContain(":(literal)raw.bin");
    expect(calls[0]).not.toContain(":(literal)logo.png");
    expect(gathered.binaryText?.map((file) => [file.path, file.addedText?.length])).toEqual([["notes.txt", 2]]);
  });

  it("makes no git diff --text call when only known non-text extensions or NUL-byte blobs are binary", async () => {
    const { gathered, calls } = await gather(
      { "raw.bin": Buffer.from("abc\0def") },
      { diff: { parsed: [binaryEntry("logo.png"), binaryEntry("raw.bin")] } },
    );
    expect(calls).toEqual([]);
    expect("binaryText" in gathered).toBe(false);
  });

  it("leaves binaryText out and warns once when git diff --text fails", async () => {
    const { gathered, warnings } = await gather({ "notes.txt": "hello\n" }, {}, async function* () {
      yield TEXT_DIFF;
      throw new Error("fatal: diff failed\nmore");
    });
    expect("binaryText" in gathered).toBe(false);
    expect(warnings).toContain("pharn-guard: could not read the text of binary-marked text files: fatal: diff failed");
  });
});
