import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseUnifiedDiff, type TestSources } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dependencyCase, run } from "../../core/test/dependencies-helpers.js";
import { gatherSources, runGit, runGitBatch, runRevisions } from "../src/index.js";

// A lockfile that is a symbolic link, in real repositories: a change of what it leads to is named, whatever that file is
// called, and nothing outside the committed tree is read.

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-lock-links-")));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string | { link: string }>;

/** The check of a change from `base` to `head` (each side whole), with the paths git was asked for; a read of `failOn` fails. */
async function changed(base: Files, head: Files, failOn = "") {
  const dir = mkdtempSync(join(root, "repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [name, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
  ] as const) {
    git("config", name, value);
  }
  const commit = (files: Files) => {
    for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      if (typeof content === "string") writeFileSync(join(dir, path), content);
      else symlinkSync(content.link, join(dir, path));
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  const from = commit(base);
  commit(head);
  const parsed = parseUnifiedDiff(git("diff", "--no-ext-diff", "--no-color", "-M", from, "HEAD"));
  const repoFiles = git("ls-files").split("\n");
  const asked: string[] = [];
  const deps = {
    git: (args: string[]) => runGit(dir, args),
    gitBatch: (args: string[], input: string) => {
      if (args[1] === "--batch-check") asked.push(...input.split("\n").filter(Boolean));
      if (failOn !== "" && input.includes(`:${failOn}\n`)) return Promise.reject(new Error("git failed"));
      return runGitBatch(dir, args, input);
    },
  };
  const gathered = await gatherSources(deps, {
    diff: { parsed },
    revisions: runRevisions(deps, from),
    checkout: "head",
    repoFiles,
    testIntegrityMode: { input: "off" },
    dependencySettings: undefined,
    policy: undefined,
    log: () => {},
    warn: () => {},
  });
  const report = run({
    ...dependencyCase("clean-bump"),
    diff: { parsed },
    repoFiles,
    dependencySources: gathered.dependencySources as TestSources,
  });
  return { report, unread: report.dependencies?.unread, asked: asked.map((line) => line.slice(line.indexOf(":") + 1)) };
}

const LOCK = "pnpm-lock.yaml";
const lock = (version: string) =>
  `lockfileVersion: '9.0'\n\npackages:\n\n  foo@${version}:\n    resolution: {integrity: sha512-A==}\n`;
const UNREAD = [{ path: LOCK, reason: "unsafe-path" }];

describe("a lockfile that is a symbolic link", { timeout: 60_000 }, () => {
  it("is named when the change edits the file it leads to, through any links on the way", async () => {
    const ways: Files[] = [
      { [LOCK]: { link: "locks/real.yaml" } },
      { [LOCK]: { link: "./locks/../locks/real.yaml" } },
      { [LOCK]: { link: "next" }, next: { link: "dir/real.yaml" }, dir: { link: "locks" } },
    ];
    for (const way of ways) {
      const base = { ...way, "locks/real.yaml": lock("1.0.0") };
      const got = await changed(base, { ...base, "locks/real.yaml": lock("2.0.0") });
      expect(got.unread, JSON.stringify(way)).toEqual(UNREAD);
      expect(got.report.verdict).toBe("fail");
      const message = got.report.messages.find((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE");
      expect(message?.text).toContain("commit the lockfile itself under its own name");
    }
  });

  it("is named when a link on the way changes, or the way cannot be read to its end", async () => {
    const base: Files = {
      [LOCK]: { link: "next" },
      next: { link: "a.yaml" },
      "a.yaml": lock("1.0.0"),
      "b.yaml": lock("2.0.0"),
    };
    expect((await changed(base, { ...base, next: { link: "b.yaml" } })).unread).toEqual(UNREAD);
    const edited = { ...base, "notes.md": "x\n" };
    expect((await changed(base, edited)).unread).toBeUndefined();
    expect((await changed(base, edited, "next")).unread).toEqual(UNREAD);
    const circle: Files = { [LOCK]: { link: "next" }, next: { link: LOCK } };
    expect((await changed(circle, { ...circle, "notes.md": "x\n" })).unread).toEqual(UNREAD);
  });

  it("must not trigger: another file, a lockfile that is judged by its own name, and a link out of the repository", async () => {
    const real: Files = { [LOCK]: { link: "locks/real.yaml" }, "locks/real.yaml": lock("1.0.0") };
    expect((await changed(real, { ...real, "locks/other.yaml": "x\n" })).unread).toBeUndefined();
    const judged: Files = { [`app/${LOCK}`]: { link: `../${LOCK}` }, [LOCK]: lock("1.0.0") };
    const bumped = await changed(judged, { ...judged, [LOCK]: lock("1.1.0") });
    expect([bumped.unread, bumped.report.dependencies?.checked]).toEqual([undefined, 1]);
    for (const link of ["../outside.yaml", "/etc/hosts"]) {
      const out: Files = { [LOCK]: { link }, "a.md": "a\n" };
      const got = await changed(out, { ...out, "a.md": "b\n" });
      expect(got.unread, link).toBeUndefined();
      expect(got.asked.every((path) => [LOCK].includes(path))).toBe(true);
    }
  });

  it("costs no read in a repository without one", async () => {
    const got = await changed({ "a.md": "a\n", next: { link: "a.md" } }, { "a.md": "b\n", next: { link: "a.md" } });
    expect([got.asked, got.unread]).toEqual([[], undefined]);
  });
});
