import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGit, runGitBatch } from "../src/io.js";
import { runRevisions } from "../src/revisions.js";
import { readSiblingManifests } from "../src/siblingManifests.js";

// The manifests the dependency lookups ask for come from the merge base, so neither the change under review nor a later
// commit on the base branch decides them. A real temporary repository: `feature` leaves `main` at 1.0.0, then both move.

const MANIFEST = "packages/ui/package.json";
const manifest = (version: string) => `{ "name": "corp-ui", "version": "${version}" }\n`;

let dir: string;
const sh = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
const commit = (version: string) => {
  writeFileSync(join(dir, MANIFEST), manifest(version));
  sh("add", "-A");
  sh("commit", "-q", "-m", version);
};
const git = (args: string[]) => runGit(dir, args);
const gitBatch = (args: string[], input: string) => runGitBatch(dir, args, input);
const read = (paths: string[], base = "main", batch = gitBatch) =>
  readSiblingManifests({ gitBatch: batch }, { revisions: runRevisions({ git }, base), paths });

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-sibling-manifests-")));
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "packages/ui"), { recursive: true });
  commit("1.0.0");
  sh("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "packages/package.json"), manifest("2.0.0"));
  commit("2.0.0");
  sh("checkout", "-q", "main");
  commit("3.0.0");
  sh("checkout", "-q", "feature");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readSiblingManifests", () => {
  it("returns the text at the merge base, not at HEAD or on the advanced base branch", async () => {
    // Control: the three copies differ.
    expect([sh("show", `HEAD:${MANIFEST}`), sh("show", `main:${MANIFEST}`)]).toEqual([
      manifest("2.0.0"),
      manifest("3.0.0"),
    ]);
    expect(await read([MANIFEST])).toEqual({ files: [{ path: MANIFEST, text: manifest("1.0.0") }], dropped: [] });
  });

  it("drops an unsafe path without naming it to git, and one the merge base does not have", async () => {
    const inputs: string[] = [];
    const recording = (args: string[], input: string) => {
      inputs.push(input);
      return gitBatch(args, input);
    };
    const unsafe = ["../x", "/abs", "a\nb"];
    expect(await read([...unsafe, "packages/package.json", MANIFEST], "main", recording)).toEqual({
      files: [{ path: MANIFEST, text: manifest("1.0.0") }],
      dropped: [
        { path: "../x", reason: "unsafe-path" },
        { path: "/abs", reason: "unsafe-path" },
        { path: "a\nb", reason: "unsafe-path" },
        { path: "packages/package.json", reason: "missing" },
      ],
    });
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs[0]).toContain(`:${MANIFEST}\n`);
    for (const path of unsafe) expect(inputs.join("")).not.toContain(path);
  });

  it("is unavailable, and does not throw, when git fails or the base cannot be resolved", async () => {
    const failing = async () => {
      throw new Error("git broke");
    };
    expect(await read([MANIFEST], "main", failing)).toEqual({
      unavailable: "git cat-file --batch-check failed: git broke",
    });
    expect(await read([MANIFEST], "no-such-branch")).toEqual({
      unavailable: expect.stringContaining("git rev-parse could not resolve the base"),
    });
  });
});
