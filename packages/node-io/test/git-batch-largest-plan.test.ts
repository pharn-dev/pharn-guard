import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPENDENCY_BESIDE_LIMITS, DEPENDENCY_SOURCE_LIMITS, REQUIREMENT_FILE_LIMITS } from "@pharn-guard/core";
import { afterAll, describe, expect, it } from "vitest";
import { runGit, runGitBatch } from "../src/index.js";
import { runRevisions } from "../src/revisions.js";
import { readTestSources } from "../src/testSources.js";

// One `cat-file --batch` call reads both sides of the dependency sources and the files beside them. When git's output
// went past the buffer, every file was lost and DEPENDENCY_CHECK_INCOMPLETE was only a warning, so a change could size
// its lockfiles to pass a check that would block. The largest plan the caps allow has to fit.

const dir = mkdtempSync(join(tmpdir(), "pharn-guard-largest-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
const text = (letter: string, bytes: number) => `${`${letter.repeat(1023)}\n`.repeat(bytes / 1024)}`;

describe("the largest read plan of one git cat-file --batch call", () => {
  it("reads two full sides and the files beside them, each at its cap", async () => {
    const side = Math.max(DEPENDENCY_SOURCE_LIMITS.totalBytes, REQUIREMENT_FILE_LIMITS.totalBytes);
    const besideCount = DEPENDENCY_BESIDE_LIMITS.totalBytes / DEPENDENCY_BESIDE_LIMITS.fileBytes;
    const beside = Array.from({ length: besideCount }, (_, i) => `beside-${i}.yml`);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.compression", "1");
    writeFileSync(join(dir, "package-lock.json"), text("a", side));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "package-lock.json"), text("b", side));
    beside.forEach((path, i) => {
      writeFileSync(join(dir, path), text(String(i), DEPENDENCY_BESIDE_LIMITS.fileBytes));
    });
    git("add", "-A");
    git("commit", "-q", "-m", "change");

    const sources = await readTestSources(
      { gitBatch: (args, input) => runGitBatch(dir, args, input) },
      {
        revisions: runRevisions({ git: (args) => runGit(dir, args) }, base),
        diff: [],
        select: () => ({ base: ["package-lock.json"], head: ["package-lock.json"], beside }),
        limits: DEPENDENCY_SOURCE_LIMITS,
        besideLimits: DEPENDENCY_BESIDE_LIMITS,
      },
    );
    if ("unavailable" in sources.base) throw new Error(sources.base.unavailable);
    if ("unavailable" in sources.head) throw new Error(sources.head.unavailable);
    expect(sources.base.dropped).toEqual([]);
    expect(sources.head.dropped).toEqual([]);
    expect(sources.base.files.map((file) => [file.path, file.text.length])).toEqual([["package-lock.json", side]]);
    expect(sources.head.files.map((file) => [file.path, file.text.length])).toEqual([
      ...beside.map((path) => [path, DEPENDENCY_BESIDE_LIMITS.fileBytes]),
      ["package-lock.json", side],
    ]);
  }, 120_000);
});
