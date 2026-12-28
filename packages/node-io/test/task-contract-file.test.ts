import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture } from "../../core/test/helpers.js";
import { lstatPath, readFile, readTaskContractFile } from "../src/index.js";

// CORE-473 (L4.2): the file the CLI's caller names, on a real file system.

const WHOLE = fixture("task-contract/valid/whole.json");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "pharn-guard-task-contract-"));
  dirs.push(dir);
  const read = (path: string) =>
    readTaskContractFile({ readFile, lstat: lstatPath, resolvePath: resolve }, { baseDir: dir, path });
  return { dir, read };
}
const unusable = (problem: object) => ({ source: "none", reason: "unusable", from: "file", problem });

describe("readTaskContractFile", () => {
  it("reads a whole contract, relative or absolute, with escapes and blank lines a block may not hold", async () => {
    const { dir, read } = workspace();
    writeFileSync(join(dir, "contract.json"), WHOLE.replace("An expired", "\\u0041n expired").replace("{\n", "{\n\n"));
    const relative = await read("contract.json");
    expect(relative).toMatchObject({ source: "file", contract: { taskId: "CORE-1234" } });
    expect(relative.source === "file" && relative.contract.criteria[0]?.text).toBe("An expired token gives 401.");
    expect(await read(join(dir, "contract.json"))).toEqual(relative);
  });

  it("gives no contract for a file that only names a task", async () => {
    const { dir, read } = workspace();
    writeFileSync(join(dir, "ref.json"), fixture("task-contract/valid/reference.json"));
    expect(await read("ref.json")).toEqual({ source: "none", reason: "reference-only", taskId: "tsk_8f2c1a" });
  });

  it("refuses a missing file, a directory, a link and a linked directory", async () => {
    const { dir, read } = workspace();
    const elsewhere = workspace();
    writeFileSync(join(elsewhere.dir, "contract.json"), WHOLE);
    mkdirSync(join(dir, "folder"));
    symlinkSync(join(elsewhere.dir, "contract.json"), join(dir, "link.json"));
    symlinkSync(elsewhere.dir, join(dir, "linked"));
    expect(await read("missing.json")).toEqual(unusable({ reason: "not-found" }));
    expect(await read("folder")).toEqual(unusable({ reason: "not-a-file" }));
    expect(await read("link.json")).toEqual(unusable({ reason: "not-a-file" }));
    expect(await read("linked/contract.json")).toEqual(unusable({ reason: "not-a-file" }));
  });

  it("refuses a linked directory whose name starts with two dots, and reads through a real one", async () => {
    const { dir, read } = workspace();
    const elsewhere = workspace();
    writeFileSync(join(elsewhere.dir, "contract.json"), WHOLE);
    symlinkSync(elsewhere.dir, join(dir, "..linked"));
    mkdirSync(join(dir, "..real"));
    writeFileSync(join(dir, "..real", "contract.json"), WHOLE);
    expect(await read("..linked/contract.json")).toEqual(unusable({ reason: "not-a-file" }));
    expect((await read("..real/contract.json")).source).toBe("file");
    // A path that really leaves the working directory is the caller's choice and is not walked.
    expect((await read(join(elsewhere.dir, "contract.json"))).source).toBe("file");
  });

  it("caps the file at 32 KiB and names what is wrong with its text", async () => {
    const { dir, read } = workspace();
    writeFileSync(join(dir, "full.json"), WHOLE.padEnd(32_768, " "));
    writeFileSync(join(dir, "over.json"), WHOLE.padEnd(32_769, " "));
    writeFileSync(join(dir, "text.json"), "schema: 1\n");
    writeFileSync(join(dir, "key.json"), fixture("task-contract/invalid/unknown-key.json"));
    expect((await read("full.json")).source).toBe("file");
    expect(await read("over.json")).toEqual(unusable({ reason: "too-large" }));
    expect(await read("text.json")).toEqual(unusable({ reason: "not-json" }));
    expect(await read("key.json")).toEqual(unusable({ reason: "invalid", at: "" }));
  });

  it("turns a read that fails into a reason, without its text", async () => {
    const failing = async () => {
      throw new Error("EACCES /secret/path");
    };
    const read = await readTaskContractFile(
      { readFile: failing, lstat: async () => ({ kind: "file", size: 1 }), resolvePath: resolve },
      { baseDir: "/", path: "x.json" },
    );
    expect(read).toEqual(unusable({ reason: "unreadable" }));
  });
});
