import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";

// The lockfile name a `.yarnrc.yml` gives, with real git: the settings file is read at HEAD also when the change does not
// touch it, so a lockfile under another name is not passed over. Each test builds a repository in a temporary directory
// (base commit on `main`, the change on `feature`) and runs `check --base main` in it.

const TIMEOUT_MS = 60_000;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** The content of each path, or where a symbolic link points. */
type Files = Readonly<Record<string, string | { link: string }>>;

function repository(base: Files, head: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-yarn-name-")));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const commit = (files: Files, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      if (typeof content === "string") writeFileSync(join(dir, path), content);
      else symlinkSync(content.link, join(dir, path));
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("init", "-q", "-b", "main");
  for (const [name, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
    ["core.excludesFile", "/dev/null"],
  ] as const) {
    git("config", name, value);
  }
  commit(base, "base");
  git("checkout", "-q", "-b", "feature");
  commit(head, "change");
  return dir;
}

async function check(dir: string): Promise<{ code: number; report: Report }> {
  const { main } = await import("../src/main.js");
  const { nodeDeps } = await import("../src/nodeDeps.js");
  const deps = nodeDeps(dir);
  let stdout = "";
  deps.stdout = (text: string) => {
    stdout += text;
  };
  deps.stderr = () => {};
  const code = await main(["check", "--format", "json", "--base", "main"], deps);
  const report = JSON.parse(stdout) as Report;
  expectValidReport(report);
  return { code, report };
}

const lock = (resolution: string) =>
  `__metadata:\n  version: 6\n\n"left-pad@npm:^1.3.0":\n  version: 1.3.0\n  resolution: "${resolution}"\n  linkType: hard\n`;
const GOOD = lock("left-pad@npm:1.3.0");
const OFF = lock("left-pad@https://files.example/x.tgz");
const MANIFEST = '{"name":"demo","dependencies":{"left-pad":"^1.3.0"}}\n';
const SETTING = "nodeLinker: node-modules\nlockfileFilename: deps.lock\n";

describe("cli: a .yarnrc.yml that gives yarn's lockfile another name", { timeout: TIMEOUT_MS }, () => {
  const incomplete = (report: Report) => report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE");

  it("fails a change of only that lockfile when the setting was merged before, at the root or in a workspace", async () => {
    for (const rc of [".yarnrc.yml", "packages/app/.yarnrc.yml"]) {
      const base = { "package.json": MANIFEST, "yarn.lock": GOOD, "deps.lock": GOOD, [rc]: SETTING };
      const { code, report } = await check(repository(base, { "deps.lock": OFF }));
      expect(code, rc).toBe(1);
      expect(report.dependencies?.unread).toEqual([{ path: rc, reason: "unparsable" }]);
      expect(incomplete(report).map((m) => m.level)).toEqual(["error"]);
    }
  });

  it("fails a change that adds the setting, also through a symbolic link", async () => {
    const base = { "package.json": MANIFEST, "yarn.lock": GOOD };
    const direct = await check(repository(base, { ".yarnrc.yml": SETTING, "deps.lock": OFF }));
    const linked = { ".yarnrc.yml": { link: "cfg/yarn" }, "cfg/yarn": SETTING, "deps.lock": OFF };
    const link = await check(repository(base, linked));
    for (const { code, report } of [direct, link]) {
      expect(code).toBe(1);
      expect(report.dependencies?.unread).toEqual([{ path: ".yarnrc.yml", reason: "unparsable" }]);
    }
  });

  it("fails through a link whose path names nothing the repository tracks, and follows one to another settings file", async () => {
    const base = { "package.json": MANIFEST, "yarn.lock": GOOD };
    const around = { ".yarnrc.yml": { link: ".git/../a: b" }, "a: b": SETTING, "deps.lock": OFF };
    const { code, report } = await check(repository(base, around));
    expect(code).toBe(1);
    expect(report.dependencies?.unread).toEqual([{ path: ".yarnrc.yml", reason: "unparsable" }]);
    const plain = {
      ...base,
      ".yarnrc.yml": "nodeLinker: node-modules\n",
      "ex/a/.yarnrc.yml": { link: "../../.yarnrc.yml" },
    };
    const docs = await check(repository(plain, { "README.md": "x\n" }));
    expect([docs.code, docs.report.dependencies]).toEqual([0, undefined]);
  });

  it("reads the settings files apart from the manifests and lockfiles, so neither takes the other's room", async () => {
    const manifests = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`a/${String(i).padStart(3, "0")}/package.json`, "{}\n"]));
    const base = { "package.json": MANIFEST, "deps.lock": GOOD, "zz/.yarnrc.yml": SETTING };
    const { code, report } = await check(repository(base, { "deps.lock": OFF, ...manifests(100) }));
    expect(code).toBe(1);
    expect(report.dependencies?.unread).toEqual([{ path: "zz/.yarnrc.yml", reason: "unparsable" }]);
    // And 30 settings files leave all 100 changed manifests read.
    const rcs = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`A${i}/.yarnrc.yml`, "nodeLinker: pnp\n"]));
    const many = await check(repository({ "package.json": MANIFEST, ...rcs }, manifests(100)));
    expect([many.code, many.report.dependencies?.unread]).toEqual([0, undefined]);
  });

  it("does not fail a repository without the setting, nor a change of none of the files it concerns", async () => {
    const plain = { "package.json": MANIFEST, "yarn.lock": GOOD, ".yarnrc.yml": "nodeLinker: node-modules\n" };
    const other = await check(repository(plain, { "deps.lock": OFF, "README.md": "x\n" }));
    expect([other.code, other.report.dependencies]).toEqual([0, undefined]);
    const set = { "package.json": MANIFEST, "deps.lock": GOOD, ".yarnrc.yml": SETTING };
    const docs = await check(repository(set, { "README.md": "x\n" }));
    expect([docs.code, docs.report.dependencies]).toEqual([0, undefined]);
  });
});
