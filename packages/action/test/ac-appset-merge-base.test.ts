import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness } from "./harness.js";

// run() and createNodeIo() are loaded inside the test body: this AC test is written before the Action records the merge
// base, so nothing the build adds may run while this file loads. The run is a pull_request run over a real git
// repository fixture in a temporary directory, through the Action's own node-io git deps:
//
//   M ── B        main: M, then the base moved on to B
//    \     \
//     H ── X      the PR head H forked from M; X is GitHub's merge commit of B and H, checked out as HEAD
//
// so `git merge-base B HEAD` is B (the base tip) while the fork point of the PR head, `git merge-base B H`, is M.

let dir: string;
/** The fork point of the PR head. */
let forkId: string;
/** The base tip, after the base moved on. */
let baseId: string;
/** The PR head. */
let headId: string;
/** GitHub's merge commit of the base tip and the PR head, checked out as HEAD. */
let mergeId: string;

beforeAll(() => {
  // realpath: on macOS tmpdir() is behind a symlink, while git reports physical paths.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-ac-appset-merge-base-")));
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "src/math.ts"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(join(dir, "docs/notes.md"), "# Notes\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "fork point");
  forkId = sh("rev-parse", "HEAD").trim();

  sh("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/math.ts"), "export const a = 1;\nexport const b = 3;\nexport const c = 4;\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "pull request head");
  headId = sh("rev-parse", "HEAD").trim();

  sh("checkout", "-q", "main");
  writeFileSync(join(dir, "docs/notes.md"), "# Notes\n\nThe base moved on.\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "base moved on");
  baseId = sh("rev-parse", "HEAD").trim();

  sh("checkout", "-q", "--detach", baseId);
  sh("merge", "-q", "--no-ff", "--no-edit", "-m", `Merge ${headId} into ${baseId}`, headId);
  mergeId = sh("rev-parse", "HEAD").trim();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("report.json records the merge base of the base and the pull request's head commit", () => {
  it("AC-4: on a pull_request run whose HEAD is the merge commit of the base tip B and the PR head H, meta.mergeBase is H's fork point M, not B", {
    timeout: 120_000,
  }, async () => {
    // Control: the fixture is the shape the AC names.
    const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    expect(sh("rev-parse", "HEAD")).toBe(mergeId);
    expect(sh("rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toEqual([mergeId, baseId, headId]);
    expect(sh("merge-base", baseId, headId)).toBe(forkId);
    expect(sh("merge-base", baseId, "HEAD")).toBe(baseId);
    expect(forkId).not.toBe(baseId);

    const { run } = await import("../src/run.js");
    const { createNodeIo } = await import("../src/node-io.js");
    const lcov = `SF:${dir}/src/math.ts\nDA:1,1\nDA:2,1\nDA:3,1\nend_of_record\n`;
    const h = harness({
      inputs: { policy: "never" },
      files: { [`${dir}/coverage/lcov.info`]: lcov },
      context: {
        eventName: "pull_request",
        sha: mergeId,
        workflow: "ci",
        job: "check",
        runId: 9,
        runAttempt: 1,
        actor: "octocat",
        payload: {
          repository: { full_name: "acme/widgets", id: 42 },
          pull_request: { number: 7, base: { sha: baseId }, head: { sha: headId } },
        },
      } as never,
    });
    h.deps.api = {
      ...h.deps.api,
      listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
    } as typeof h.deps.api;
    const io = createNodeIo(dir);
    const deps = h.deps;
    deps.workspace = dir;
    deps.git = io.git;
    deps.gitStream = io.gitStream;
    if (io.gitBatch) deps.gitBatch = io.gitBatch;
    deps.listDir = io.listDir;
    await run(h.deps);

    // Control: the run read the diff from the local checkout (no compare API call) .
    expect(h.apiCalls.filter((c) => c.startsWith("compare "))).toEqual([]);
    const written = h.written[h.outputs["report-path"] ?? ""];
    if (written === undefined) throw new Error(`no report.json was written; failed: ${JSON.stringify(h.failed)}`);
    const report = JSON.parse(written) as Report;
    expect(report.meta?.headSha, "control: the recorded head is the PR head").toBe(headId);
    expect(report.meta?.baseSha, "control: the recorded base is the base tip").toBe(baseId);

    expectValidReport(report);
    expect(report.meta?.mergeBase).toBe(forkId);
    expect(report.meta?.mergeBase).not.toBe(baseId);
  });
});
