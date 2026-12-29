import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DirEntry } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import type { FileStamp } from "../../node-io/src/index.js";
import { requiredDeps } from "../../node-io/test/required-deps.js";
import type { CliDeps } from "../src/main.js";
import { nodeDeps } from "../src/nodeDeps.js";
import { recordJunitFiles, runTestCommand, staleJunitFiles } from "../src/testCommand.js";
import { fixture } from "./fake-deps.js";

// CORE-121: which JUnit files a run wrote. Before the command starts, each matched file's modification time and sha256 are
// recorded; afterwards a matched file with both unchanged is stale. The swap check leaves a stale file out. The exit code is
// always the command's own (CORE-1927 took out the quarantine list, the one thing that could turn a failure into 0). A fake
// file system and a fake `runCommand` stand in for disk and child process: each test says which files the command writes
// (new bytes, a new time, or both) and its exit code.

const FAILING = fixture("junit/failing.xml");

interface FakeFile {
  text: string;
  mtimeNs: bigint;
}

interface Write {
  path: string;
  text: string;
  /** Leave the modification time as it was (a tool that keeps it); default: a new time. */
  keepTime?: boolean;
}

interface Fs extends CliDeps {
  files: Map<string, FakeFile>;
  err: string;
  ran: number;
}

const CWD = "/repo";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A fake CLI whose file system is `files` (absolute paths) and whose command applies `writes`, then exits `exit`. */
function fakeFs(files: Record<string, string>, writes: Write[], exit: number): Fs {
  let clock = 1_000_000_000n;
  const tick = () => {
    clock += 1_000n;
    return clock;
  };
  const fs: Fs = {
    ...requiredDeps(() => fs),
    files: new Map(Object.entries(files).map(([path, text]) => [path, { text, mtimeNs: tick() }])),
    err: "",
    ran: 0,
    cwd: CWD,
    async git() {
      throw new Error("pharn-guard test never runs git");
    },
    async readFile(path) {
      return fs.files.get(path)?.text ?? null;
    },
    async listDir(path) {
      const prefix = path.endsWith("/") ? path : `${path}/`;
      const entries = new Map<string, DirEntry["kind"]>();
      for (const file of fs.files.keys()) {
        if (!file.startsWith(prefix)) continue;
        const [name, ...rest] = file.slice(prefix.length).split("/");
        if (name !== undefined) entries.set(name, rest.length > 0 ? "directory" : "file");
      }
      return entries.size === 0 ? null : [...entries].map(([name, kind]) => ({ name, kind }));
    },
    resolvePath: (...segments) =>
      segments.reduce((acc, s) => (s.startsWith("/") ? s : `${acc.replace(/\/$/, "")}/${s.replace(/^\.\//, "")}`), ""),
    async fileStamp(path, maxHashBytes): Promise<FileStamp | null> {
      const file = fs.files.get(path);
      if (file === undefined) return null;
      const size = Buffer.byteLength(file.text);
      return { mtimeNs: String(file.mtimeNs), size, sha256: size > maxHashBytes ? null : sha256(file.text) };
    },
    async runCommand() {
      fs.ran += 1;
      for (const write of writes) {
        const old = fs.files.get(write.path);
        const mtimeNs = write.keepTime === true && old !== undefined ? old.mtimeNs : tick();
        fs.files.set(write.path, { text: write.text, mtimeNs });
      }
      return { code: exit, signal: null };
    },
    stdout() {},
    stderr(text) {
      fs.err += text;
    },
  };
  return fs;
}

const PATTERNS = ["out/*.xml"];
const run = (fs: Fs) => runTestCommand(["--junit", ...PATTERNS, "--", "npm"], fs);

/** The matched files that are stale once the command ran: recorded before it, compared after it. */
async function staleAfter(fs: Fs, paths: string[]) {
  const before = await recordJunitFiles(fs, PATTERNS);
  if (before === null) return null;
  await fs.runCommand?.("npm", []);
  return staleJunitFiles(fs, before, paths);
}

describe("pharn-guard test: which JUnit files this run wrote (CORE-121)", () => {
  it("row 1: a file the command did not write is stale", async () => {
    expect(await staleAfter(fakeFs({ "/repo/out/old.xml": FAILING }, [], 1), ["out/old.xml"])).toEqual(["out/old.xml"]);
  });

  it("row 2: a file that was not there before is fresh", async () => {
    const fs = fakeFs({}, [{ path: "/repo/out/new.xml", text: FAILING }], 1);
    expect(await staleAfter(fs, ["out/new.xml"])).toEqual([]);
  });

  it("row 2b: a file that was there before and that the command rewrote with other bytes is fresh", async () => {
    const fs = fakeFs({ "/repo/out/a.xml": "<testsuites/>" }, [{ path: "/repo/out/a.xml", text: FAILING }], 1);
    expect(await staleAfter(fs, ["out/a.xml"])).toEqual([]);
  });

  it("row 3: of one fresh and one stale matched file only the stale one is named", async () => {
    const fs = fakeFs({ "/repo/out/b-old.xml": FAILING }, [{ path: "/repo/out/a-new.xml", text: FAILING }], 3);
    expect(await staleAfter(fs, ["out/a-new.xml", "out/b-old.xml"])).toEqual(["out/b-old.xml"]);
  });

  it("row 4: a report rewritten with the same bytes (a reporter without timestamps) is fresh: only the time differs", async () => {
    const fs = fakeFs({ "/repo/out/same.xml": FAILING }, [{ path: "/repo/out/same.xml", text: FAILING }], 1);
    expect(await staleAfter(fs, ["out/same.xml"])).toEqual([]);
  });

  it("row 4b: a report rewritten with other bytes and the old time (a tool that keeps it) is fresh: only the hash differs", async () => {
    const old = FAILING.replace("timeout after 5000 ms", "timeout after 4000 ms");
    const fs = fakeFs(
      { "/repo/out/kept.xml": old },
      [{ path: "/repo/out/kept.xml", text: FAILING, keepTime: true }],
      1,
    );
    expect(await staleAfter(fs, ["out/kept.xml"])).toEqual([]);
  });

  it("records nothing when a file could not be stamped", async () => {
    const fs = fakeFs({ "/repo/out/old.xml": "<testsuites/>" }, [], 1);
    fs.fileStamp = async () => {
      throw new Error("EACCES");
    };
    expect(await recordJunitFiles(fs, PATTERNS)).toBeNull();
  });
});

describe("pharn-guard test: the exit code is the command's own, whatever the JUnit files say", () => {
  it.each<[string, Record<string, string>, Write[]]>([
    ["a stale file", { "/repo/out/old.xml": FAILING }, []],
    ["a fresh file", {}, [{ path: "/repo/out/new.xml", text: FAILING }]],
    ["no matched file", {}, []],
  ])("with %s", async (_name, files, writes) => {
    for (const exit of [0, 1, 3]) {
      const fs = fakeFs(files, writes, exit);
      expect(await run(fs)).toBe(exit);
      expect(fs.ran).toBe(1);
      expect(fs.err).not.toContain("exits 0");
    }
  });

  it("names a pattern that matched no file", async () => {
    const fs = fakeFs({}, [], 1);
    await run(fs);
    expect(fs.err).toContain("pharn-guard: JUNIT_NOT_FOUND:");
  });
});

describe("recordJunitFiles with the real Node deps", { timeout: 60_000 }, () => {
  it("a JUnit file left on disk is stale, and fresh once the command rewrites the same bytes", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-stale-junit-")));
    try {
      const junitDir = fileURLToPath(new URL("../../../fixtures/junit/", import.meta.url));
      mkdirSync(join(dir, "out"));
      writeFileSync(join(dir, "out/old.xml"), FAILING);
      utimesSync(join(dir, "out/old.xml"), 1_700_000_000, 1_700_000_000);
      const deps = nodeDeps(dir);
      deps.stderr = () => {};
      const command = [process.execPath, join(junitDir, "command.mjs")];
      const before = await recordJunitFiles(deps, PATTERNS);
      if (before === null) throw new Error("the JUnit files were not recorded");
      expect(await runTestCommand(["--junit", "out/old.xml", "--", ...command, "exit", "1"], deps)).toBe(1);
      expect(await staleJunitFiles(deps, before, ["out/old.xml"])).toEqual(["out/old.xml"]);
      const rewrite = [...command, "junit", join(junitDir, "failing.xml"), "out/old.xml", "1"];
      expect(await runTestCommand(["--junit", "out/old.xml", "--", ...rewrite], deps)).toBe(1);
      expect(await staleJunitFiles(deps, before, ["out/old.xml"])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recordJunitFiles and staleJunitFiles", () => {
  it("hashes in match order within the 25 MiB budget and stamps a file past it by its time alone", async () => {
    const fs = fakeFs({ "/repo/out/a.xml": "aaaa", "/repo/out/b.xml": "bb" }, [], 1);
    const budgets: number[] = [];
    const stamp = fs.fileStamp?.bind(fs);
    fs.fileStamp = async (path, max) => {
      budgets.push(max);
      return stamp ? stamp(path, max) : null;
    };
    const before = await recordJunitFiles(fs, ["out/*.xml"]);
    expect([...(before?.keys() ?? [])]).toEqual(["out/a.xml", "out/b.xml"]);
    expect(budgets).toEqual([25 * 1024 * 1024, 25 * 1024 * 1024 - 4]);
    expect(before?.get("out/a.xml")?.sha256).toBe(sha256("aaaa"));
  });

  it("calls a file past the hash budget stale when its time is unchanged, fresh when its time changed", async () => {
    const fs = fakeFs({ "/repo/out/a.xml": "aaaa" }, [], 1);
    const old: FileStamp = { mtimeNs: String(fs.files.get("/repo/out/a.xml")?.mtimeNs), size: 4, sha256: null };
    expect(await staleJunitFiles(fs, new Map([["out/a.xml", old]]), ["out/a.xml"])).toEqual(["out/a.xml"]);
    expect(await staleJunitFiles(fs, new Map([["out/a.xml", { ...old, mtimeNs: "1" }]]), ["out/a.xml"])).toEqual([]);
    // Not there before: fresh. Gone now although it was read: not shown to be fresh, so stale.
    expect(await staleJunitFiles(fs, new Map(), ["out/a.xml"])).toEqual([]);
    expect(await staleJunitFiles(fs, new Map([["out/gone.xml", old]]), ["out/gone.xml"])).toEqual(["out/gone.xml"]);
  });
});

describe("pharn-guard test: the paths that end before the JUnit summary", () => {
  it("exits 2 and names the cause when this environment cannot run a command", async () => {
    const fs = fakeFs({}, [], 1);
    const { runCommand: _runCommand, ...noRun } = fs;
    let err = "";
    const deps: CliDeps = { ...noRun, stderr: (text) => (err += text) };
    expect(await run(deps as Fs)).toBe(2);
    expect(err).toBe("pharn-guard: running a command is not available here\n");
  });

  it("keeps the command's exit code and names the error when the JUnit files cannot be read", async () => {
    const fs = fakeFs({}, [{ path: "/repo/out/new.xml", text: FAILING }], 1);
    fs.readFileStream = () => {
      throw new Error("EACCES: permission denied");
    };
    expect(await run(fs)).toBe(1);
    expect(fs.err).toBe("pharn-guard: could not read the JUnit files: EACCES: permission denied\n");
  });
});
