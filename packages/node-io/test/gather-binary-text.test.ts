import { describe, expect, it } from "vitest";
import { fakeConfigGit, HEAD_OID, MERGE_BASE_OID } from "../../cli/test/config-git-fake.js";
import { type GatherSourcesOptions, gatherSources, runRevisions } from "../src/index.js";

// CORE-1347: gatherSources reads added text via `git diff --text` for non-Markdown binary-marked files only after
// verifying their HEAD blobs hold no NUL byte (text that is not valid UTF-8 is still read). The files it cannot read are
// named, at most as a warning only when the merge base's attributes already mark them or the diff is not local.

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
  checkAttr?: (paths: string[], source: string) => Record<string, string>,
  cdup = "",
) {
  const fake = fakeConfigGit({ files: {}, headFiles: files }, async (args) => {
    if (args[0] === "ls-tree") return "";
    if (args.join(" ") === "rev-parse --show-cdup") return `${cdup}\n`;
    throw new Error(`unexpected git ${args.join(" ")}`);
  });
  const calls: string[][] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  const attrCalls: string[][] = [];
  const gitBatch = async (args: string[], input: string): Promise<Uint8Array> => {
    if (args[0] !== "check-attr") return fake.gitBatch(args, input);
    attrCalls.push(args);
    if (checkAttr === undefined) throw new Error("error: unknown option `source=...'");
    const paths = input.split("\0").filter((path) => path !== "");
    const values = checkAttr(paths, args[3] ?? "");
    return new TextEncoder().encode(paths.map((path) => `${path}\0diff\0${values[path] ?? "unspecified"}\0`).join(""));
  };
  const gathered = await gatherSources(
    {
      git: fake.git,
      gitBatch,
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
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
      ...over,
    },
  );
  return { gathered, calls, warnings, logs, attrCalls };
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
    expect(calls[0]).toContain(":(top,literal)notes.txt");
    expect(calls[0]).not.toContain(":(top,literal)raw.bin");
    expect(calls[0]).not.toContain(":(top,literal)logo.png");
    expect(gathered.binaryText?.map((file) => [file.path, file.addedText?.length])).toEqual([["notes.txt", 2]]);
    expect("binaryTextUnread" in gathered, "raw.bin is binary and logo.png is not selected: neither is unread").toBe(
      false,
    );
  });

  it("makes no git diff --text call when only known non-text extensions or NUL-byte blobs are binary", async () => {
    const { gathered, calls } = await gather(
      { "raw.bin": Buffer.from("abc\0def") },
      { diff: { parsed: [binaryEntry("logo.png"), binaryEntry("raw.bin")] } },
    );
    expect(calls).toEqual([]);
    expect("binaryText" in gathered).toBe(false);
    expect("binaryTextUnread" in gathered).toBe(false);
  });

  it("names a selected file whose HEAD copy passes the per-file cap as unread, and still reads the others", async () => {
    const big = `${"x".repeat(80)}\n`.repeat(7000); // 567,000 bytes, past the 524,288-byte cap
    const { gathered, calls } = await gather(
      { "big.txt": big, "notes.txt": "hello\nworld\n" },
      { diff: { parsed: [binaryEntry("big.txt"), binaryEntry("notes.txt")] } },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(":(top,literal)notes.txt");
    expect(calls[0]).not.toContain(":(top,literal)big.txt");
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.txt"]);
    expect(gathered.binaryTextUnread).toEqual(["big.txt"]);
  });

  it("names a verified file the git diff --text output does not show as unread", async () => {
    const { gathered } = await gather(
      { "notes.txt": "hello\nworld\n", "other.txt": "plain\n" },
      { diff: { parsed: [binaryEntry("notes.txt"), binaryEntry("other.txt")] } },
    );
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.txt"]);
    expect(gathered.binaryTextUnread).toEqual(["other.txt"]);
  });

  it("leaves binaryText out and warns once when git diff --text fails", async () => {
    const files = { "notes.txt": "hello\n", "raw.bin": Buffer.from([0x00, 0x01]) };
    const { gathered, warnings } = await gather(files, {}, async function* () {
      yield TEXT_DIFF;
      throw new Error("fatal: diff failed\nmore");
    });
    expect("binaryText" in gathered).toBe(false);
    expect(gathered.binaryTextUnread).toEqual(["notes.txt"]);
    expect(warnings).toContain("pharn-guard: could not read the text of binary-marked text files: fatal: diff failed");
  });

  it("reads a file whose text is not valid UTF-8 but holds no NUL byte, so one stray byte cannot hide it", async () => {
    const { gathered, calls } = await gather(
      { "notes.txt": Buffer.concat([Buffer.from("hello\n"), Buffer.from([0xff]), Buffer.from("\n")]) },
      { diff: { parsed: [binaryEntry("notes.txt")] } },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(":(top,literal)notes.txt");
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.txt"]);
    expect("binaryTextUnread" in gathered).toBe(false);
  });

  it("names every selected file unread, at most as a warning, when the diff did not come from local git", async () => {
    const { gathered, calls, attrCalls } = await gather({}, { revisions: undefined });
    expect(calls).toEqual([]);
    expect(attrCalls).toEqual([]);
    expect("binaryText" in gathered).toBe(false);
    expect(gathered.binaryTextUnread).toEqual(["notes.txt", "raw.bin"]);
    expect(gathered.binaryTextUnreadAtMostWarn).toEqual(["notes.txt", "raw.bin"]);
  });

  it("asks git check-attr at the merge base, and caps at a warning only the unread files it already marked", async () => {
    const big = `${"x".repeat(80)}\n`.repeat(7000);
    const { gathered, attrCalls } = await gather(
      { "big.txt": big, "huge.log": big },
      { diff: { parsed: [binaryEntry("big.txt"), binaryEntry("huge.log")] } },
      undefined,
      () => ({ "big.txt": "unset", "huge.log": "unspecified" }),
    );
    expect(attrCalls).toHaveLength(1);
    const [sub, zero, stdin, source, attr, ...rest] = attrCalls[0] ?? [];
    expect([sub, zero, stdin, attr, rest]).toEqual(["check-attr", "-z", "--stdin", "diff", []]);
    expect(source, "the merge base, never the checkout or HEAD").toBe(`--source=${MERGE_BASE_OID}`);
    expect(gathered.binaryTextUnread).toEqual(["big.txt", "huge.log"]);
    expect(gathered.binaryTextUnreadAtMostWarn).toEqual(["big.txt"]);
  });

  it("caps none at a warning, and logs why, when git cannot read the committed attributes", async () => {
    const big = `${"x".repeat(80)}\n`.repeat(7000);
    const { gathered, logs } = await gather({ "big.txt": big }, { diff: { parsed: [binaryEntry("big.txt")] } });
    expect(gathered.binaryTextUnread).toEqual(["big.txt"]);
    expect("binaryTextUnreadAtMostWarn" in gathered).toBe(false);
    expect(logs.some((line) => line.includes("could not read the committed attributes"))).toBe(true);
  });

  it("reads a file whose only NUL byte lies past the 8,000 bytes git looks at, as git would without the attribute", async () => {
    const late = Buffer.concat([Buffer.from(`${"a".repeat(79)}\n`.repeat(101)), Buffer.from([0x00, 0x0a])]);
    const early = Buffer.concat([Buffer.from("hello\n"), Buffer.from([0x00, 0x0a])]);
    const { gathered, calls } = await gather(
      { "notes.txt": late, "raw.bin": early },
      { diff: { parsed: [binaryEntry("notes.txt"), binaryEntry("raw.bin")] } },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(":(top,literal)notes.txt");
    expect(calls[0], "a NUL byte in the first 8,000 bytes is binary").not.toContain(":(top,literal)raw.bin");
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.txt"]);
  });

  it("keeps the full severity of a base-marked file pushed out of the read by the shared file cap", async () => {
    const parsed = Array.from({ length: 201 }, (_, i) => binaryEntry(`gen/f${String(i).padStart(3, "0")}.txt`));
    const files = Object.fromEntries(parsed.map((file) => [file.path, "x\n"]));
    const { gathered } = await gather(files, { diff: { parsed } }, undefined, (paths) =>
      Object.fromEntries(paths.map((path) => [path, "unset"])),
    );
    // 200 files are read; the 201st is dropped as over-file-cap, a budget the pull request can spend.
    expect(gathered.binaryTextUnread).toContain("gen/f200.txt");
    expect(gathered.binaryTextUnreadAtMostWarn ?? []).not.toContain("gen/f200.txt");
  });

  it("judges a file with a non-text extension by its HEAD copy, unless the merge base already marks it", async () => {
    const { gathered, calls, attrCalls } = await gather(
      {
        "notes.pdf": "plain text\n",
        "old.pdf": "plain text too\n",
        "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
      },
      { diff: { parsed: [binaryEntry("notes.pdf"), binaryEntry("logo.png"), binaryEntry("old.pdf")] } },
      async function* () {
        yield TEXT_DIFF.replaceAll("notes.txt", "notes.pdf");
      },
      // The merge base already marked old.pdf; nothing marks the others.
      (paths) => Object.fromEntries(paths.map((path) => [path, path === "old.pdf" ? "unset" : "unspecified"])),
    );
    expect(attrCalls.map((args) => args[3])).toEqual([`--source=${MERGE_BASE_OID}`]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(":(top,literal)notes.pdf");
    expect(calls[0], "the merge base marked it").not.toContain(":(top,literal)old.pdf");
    expect(calls[0], "a NUL byte in its first 8,000 bytes").not.toContain(":(top,literal)logo.png");
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.pdf"]);
    expect("binaryTextUnread" in gathered).toBe(false);
  });

  it("reads a text file renamed to a non-text name, whatever marks its old path", async () => {
    const renamed = { ...binaryEntry("notes.pdf"), oldPath: "docs/guide.txt", status: "renamed" as const };
    const { gathered, calls } = await gather(
      { "notes.pdf": "plain text\n" },
      { diff: { parsed: [renamed] } },
      async function* () {
        yield TEXT_DIFF.replaceAll("notes.txt", "notes.pdf");
      },
      (paths) => Object.fromEntries(paths.map((path) => [path, "unspecified"])),
    );
    expect(calls[0]).toContain(":(top,literal)notes.pdf");
    expect(calls[0]).toContain(":(top,literal)docs/guide.txt");
    expect(gathered.binaryText?.map((file) => file.path)).toEqual(["notes.pdf"]);
  });

  it("names a non-text file whose path git cannot be given safely, at its full severity", async () => {
    const { gathered, calls } = await gather(
      {},
      { diff: { parsed: [binaryEntry("a\tb.pdf")] } },
      undefined,
      () => ({}),
    );
    expect(calls).toEqual([]);
    expect(gathered.binaryTextUnread).toEqual(["a\tb.pdf"]);
    expect("binaryTextUnreadAtMostWarn" in gathered).toBe(false);
  });

  it("names a non-text file too large to read only when an attribute at HEAD marks it or its old path", async () => {
    const big = `${"x".repeat(80)}\n`.repeat(7000);
    const renamed = { ...binaryEntry("moved.pdf"), oldPath: "docs/guide.txt", status: "renamed" as const };
    const { gathered, attrCalls } = await gather(
      { "marked.pdf": big, "photo.png": big, "moved.pdf": big },
      { diff: { parsed: [binaryEntry("marked.pdf"), binaryEntry("photo.png"), renamed] } },
      undefined,
      (paths, source) =>
        Object.fromEntries(
          paths.map((path) => [
            path,
            source === `--source=${HEAD_OID}` && (path === "marked.pdf" || path === "docs/guide.txt")
              ? "unset"
              : "unspecified",
          ]),
        ),
    );
    expect(attrCalls.map((args) => args[3])).toContain(`--source=${HEAD_OID}`);
    expect(gathered.binaryTextUnread).toEqual(["marked.pdf", "moved.pdf"]);
    expect("binaryTextUnreadAtMostWarn" in gathered).toBe(false);
  });

  it("asks git check-attr about paths from the top of the repository when git runs in a subdirectory", async () => {
    const big = `${"x".repeat(80)}\n`.repeat(7000);
    const asked: string[] = [];
    const { gathered } = await gather(
      { "deploy.txt": big },
      { diff: { parsed: [binaryEntry("deploy.txt")] } },
      undefined,
      (paths) => {
        asked.push(...paths);
        return Object.fromEntries(paths.map((path) => [path, "unset"]));
      },
      "../",
    );
    expect(asked).toEqual(["../deploy.txt"]);
    expect(gathered.binaryTextUnreadAtMostWarn).toEqual(["deploy.txt"]);
  });
});
