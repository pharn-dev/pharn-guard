import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODEOWNERS_FILE_MAX_BYTES, readCodeownersAt } from "../src/codeownersAt.js";
import { runGit, runGitBatch } from "../src/io.js";

// CORE-1163: the CODEOWNERS file of a commit, read from git objects. A real temporary repository, one commit per case.

let dir: string;
const sh = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
const deps = (cwd = dir) => ({
  git: (args: string[]) => runGit(cwd, args),
  gitBatch: (args: string[], input: string) => runGitBatch(cwd, args, input),
});

const write = (path: string, content: string | Uint8Array) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};

/** A commit whose tree holds only what `fill` writes (and one file that is always there). */
function commitOf(fill: () => void): string {
  sh("rm", "-r", "-q", "-f", "--ignore-unmatch", ".");
  write("README.md", "demo\n");
  fill();
  sh("add", "-A");
  sh("commit", "-q", "-m", "case");
  return sh("rev-parse", "HEAD").trim();
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-codeowners-at-")));
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readCodeownersAt", { timeout: 60_000 }, () => {
  it("reads the first of .github/, the root and docs/, as GitHub does", async () => {
    const all = commitOf(() => {
      write(".github/CODEOWNERS", "* @github\n");
      write("CODEOWNERS", "* @root\n");
      write("docs/CODEOWNERS", "* @docs\n");
    });
    const two = commitOf(() => {
      write("CODEOWNERS", "* @root\n");
      write("docs/CODEOWNERS", "* @docs\n");
    });
    const one = commitOf(() => write("docs/CODEOWNERS", "* @docs\n"));
    const none = commitOf(() => write("src/CODEOWNERS", "* @nested\n"));
    expect(await readCodeownersAt(deps(), all)).toEqual({ text: "* @github\n" });
    expect(await readCodeownersAt(deps(), two)).toEqual({ text: "* @root\n" });
    expect(await readCodeownersAt(deps(), one)).toEqual({ text: "* @docs\n" });
    expect(await readCodeownersAt(deps(), none)).toEqual({ absent: true });
  });

  it("never follows a link, and does not fall through to the next place", async () => {
    const commit = commitOf(() => {
      write("CODEOWNERS", "* @root\n");
      mkdirSync(join(dir, ".github"), { recursive: true });
      symlinkSync("../CODEOWNERS", join(dir, ".github/CODEOWNERS"));
    });
    expect(await readCodeownersAt(deps(), commit)).toEqual({ unreadable: "it is a symbolic link" });
  });

  it("passes over a directory called CODEOWNERS", async () => {
    const commit = commitOf(() => {
      write("CODEOWNERS/note.txt", "not rules\n");
      write("docs/CODEOWNERS", "* @docs\n");
    });
    expect(await readCodeownersAt(deps(), commit)).toEqual({ text: "* @docs\n" });
  });

  it("reads the commit, not the working tree, the index or HEAD, and from a subdirectory too", async () => {
    const commit = commitOf(() => {
      write("CODEOWNERS", "* @committed\n");
      write("sub/file.txt", "x\n");
    });
    write("CODEOWNERS", "* @staged\n");
    sh("add", "-A");
    write("CODEOWNERS", "* @edited\n");
    expect(await readCodeownersAt(deps(), commit)).toEqual({ text: "* @committed\n" });
    expect(await readCodeownersAt(deps(join(dir, "sub")), commit)).toEqual({ text: "* @committed\n" });
    sh("commit", "-q", "-m", "next");
    expect(await readCodeownersAt(deps(), commit)).toEqual({ text: "* @committed\n" });
  });

  it("gives a reason for a file over 1 MiB or one that is not UTF-8 text, and reads one of exactly 1 MiB", async () => {
    const atLimit = commitOf(() => write("CODEOWNERS", `${"#".repeat(CODEOWNERS_FILE_MAX_BYTES - 1)}\n`));
    const over = commitOf(() => write("CODEOWNERS", `${"#".repeat(CODEOWNERS_FILE_MAX_BYTES)}\n`));
    const binary = commitOf(() => write("CODEOWNERS", Buffer.from([0x2a, 0x20, 0xff, 0xfe, 0x0a])));
    expect(await readCodeownersAt(deps(), atLimit)).toHaveProperty("text");
    expect(await readCodeownersAt(deps(), over)).toEqual({ unreadable: "it is over 1 MiB" });
    expect(await readCodeownersAt(deps(), binary)).toEqual({ unreadable: "it is not UTF-8 text" });
  });

  it("gives a reason for a commit that is not in the checkout", async () => {
    const answer = await readCodeownersAt(deps(), "1".repeat(40));
    expect(answer).toEqual({ unreadable: expect.stringMatching(/^git ls-tree failed: /) });
  });

  it("asks git nothing for a name that is not a full commit id", async () => {
    const calls: string[][] = [];
    const recording = {
      git: async (args: string[]) => {
        calls.push(args);
        return "";
      },
      gitBatch: async () => new Uint8Array(),
    };
    for (const commit of ["HEAD", "main", "--output=x", "", "a".repeat(39)]) {
      expect(await readCodeownersAt(recording, commit), commit).toHaveProperty("unreadable");
    }
    expect(calls).toEqual([]);
  });

  it("gives a reason for git output it cannot read, and never rejects", async () => {
    const record = `100644 blob ${"f".repeat(40)}       3\tCODEOWNERS\0`;
    const gitBatch = async (): Promise<Uint8Array> => {
      throw new Error("fatal: lost\nmore");
    };
    const at = (out: string) => readCodeownersAt({ git: async () => out, gitBatch }, "a".repeat(40));
    expect(await at("nonsense\0")).toEqual({ unreadable: "git ls-tree output could not be read" });
    expect(await at(record)).toEqual({ unreadable: "git cat-file --batch failed: fatal: lost" });
    expect(await at(`160000 commit ${"f".repeat(40)}       -\tCODEOWNERS\0`)).toEqual({
      unreadable: "it is a submodule",
    });
  });
});
