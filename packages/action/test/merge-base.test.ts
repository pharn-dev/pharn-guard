import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness } from "./harness.js";

// Regression tests for meta.mergeBase (not mapped to an AC; the AC test is ac-appset-merge-base): it is the fork point of
// the base and the head commit meta.headSha, recorded only for a run with a local diff, and a failed or odd
// `git merge-base` leaves it null silently. git is the harness's stub (a stub of merge-base is added per test).

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const FORK = "d".repeat(40);

const META_CONTEXT = {
  eventName: "pull_request",
  sha: "merge000",
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  actor: "octocat",
  payload: {
    repository: { full_name: "acme/widgets", id: 42 },
    pull_request: { number: 7, base: { sha: BASE }, head: { sha: HEAD } },
  },
};

/** The harness's git with `merge-base` added: `answer` is what `git merge-base <base> <head>` prints, or rejects. */
interface GitStub {
  calls: string[][];
  answer: (args: string[]) => string | Error;
}

async function runWith(options: {
  context?: Record<string, unknown>;
  inputs?: Record<string, string>;
  localGit?: boolean;
  stub?: GitStub;
  api?: Record<string, unknown>;
}) {
  const { run } = await import("../src/run.js");
  const h = harness({
    inputs: { policy: "never", ...options.inputs },
    context: (options.context ?? META_CONTEXT) as never,
    ...(options.localGit === undefined ? {} : { localGit: options.localGit }),
  });
  h.deps.api = {
    ...h.deps.api,
    listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
    ...options.api,
  } as typeof h.deps.api;
  const git = h.deps.git;
  const { stub } = options;
  if (stub !== undefined) {
    h.deps.git = async (args) => {
      if (args[0] === "merge-base") {
        stub.calls.push(args);
        const answer = stub.answer(args);
        if (answer instanceof Error) throw answer;
        return `${answer}\n`;
      }
      return git(args);
    };
  }
  await run(h.deps);
  const path = h.outputs["report-path"];
  if (path === undefined) throw new Error(`no report; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(h.written[path] as string) as Report;
  expectValidReport(report);
  return { h, report };
}

/** The merge-base calls whose head is the PR head commit (the fork-point call). */
const forkCalls = (calls: string[][]) => calls.filter((c) => c[c.length - 1] === HEAD);

describe("meta.mergeBase is the fork point of the base and meta.headSha", { timeout: 120_000 }, () => {
  it("is recorded once, as git prints it for [base, headSha], and never with HEAD as the head", async () => {
    const stub: GitStub = { calls: [], answer: (args) => (args[args.length - 1] === HEAD ? FORK : "e".repeat(40)) };
    const { report } = await runWith({ stub });
    expect(report.meta?.headSha).toBe(HEAD);
    expect(report.meta?.mergeBase).toBe(FORK);
    expect(stub.calls.filter((c) => c[c.length - 1] === "HEAD")).toEqual([]);
    expect(forkCalls(stub.calls)).toEqual([["merge-base", "--end-of-options", BASE, HEAD]]);
  });

  it("is null, with the verdict and the messages unchanged, when git merge-base fails (a shallow clone)", async () => {
    const ok = await runWith({ stub: { calls: [], answer: () => FORK } });
    const stub: GitStub = { calls: [], answer: () => new Error("fatal: Not a valid commit name") };
    const failed = await runWith({ stub });
    expect(failed.report.meta?.mergeBase).toBeNull();
    expect(forkCalls(stub.calls)).toHaveLength(1);
    expect(failed.report.verdict).toBe(ok.report.verdict);
    expect(failed.report.messages).toEqual(ok.report.messages);
    expect(failed.h.warnings).toEqual(ok.h.warnings);
    expect(failed.h.infos).toEqual(ok.h.infos);
    expect(failed.h.failed).toEqual([]);
  });

  it.each([
    ["an empty answer", ""],
    ["text that is not an object id", "fatal: no merge base"],
    ["a short id", "d".repeat(12)],
    ["an uppercase id", "D".repeat(40)],
  ])("is null when git merge-base prints %s", async (_name, printed) => {
    const { report } = await runWith({ stub: { calls: [], answer: () => printed } });
    expect(report.meta?.mergeBase).toBeNull();
  });

  it("is null with no merge-base call for the fork point when the diff comes from the compare API", async () => {
    const stub: GitStub = { calls: [], answer: () => FORK };
    const { h, report } = await runWith({ localGit: false, stub });
    expect(h.apiCalls.some((c) => c.startsWith("compare "))).toBe(true);
    expect(report.meta?.mergeBase).toBeNull();
    expect(forkCalls(stub.calls)).toEqual([]);
  });

  it("is null with no merge-base call in PR-number mode", async () => {
    const headSha = "2".repeat(40);
    const stub: GitStub = { calls: [], answer: () => FORK };
    const { h, report } = await runWith({
      stub,
      inputs: { "pr-number": "42", "head-sha": headSha, "github-token": "test-token" },
      context: {
        eventName: "workflow_run",
        sha: "4".repeat(40),
        ref: "refs/heads/main",
        workflow: "ci",
        job: "check",
        runId: 11,
        runAttempt: 1,
        repo: { owner: "octo", repo: "demo" },
        issue: { owner: "octo", repo: "demo" },
        payload: {
          repository: { full_name: "octo/demo", id: 42 },
          workflow_run: { id: 99, event: "pull_request", head_sha: headSha },
        },
      },
      api: {
        getPullRequest: async () => ({ baseSha: "1".repeat(40), headSha }),
        listTree: async () => ({ paths: ["README.md", "src/math.ts"], truncated: false }),
        getPullRequestSignoff: async () => ({ author: { login: "octocat", type: "User" }, labels: [], commits: 1 }),
      },
    });
    expect(report.meta?.prNumber).toBe(42);
    expect(report.meta?.mergeBase).toBeNull();
    expect(h.apiCalls.some((c) => c.startsWith("compare "))).toBe(true);
    expect(stub.calls).toEqual([]);
  });

  it("asks nothing when the run context yields no meta", async () => {
    const stub: GitStub = { calls: [], answer: () => FORK };
    const { report } = await runWith({
      stub,
      context: { eventName: "pull_request", sha: "merge000", payload: META_CONTEXT.payload },
    });
    expect(report.meta).toBeUndefined();
    expect(stub.calls).toEqual([]);
  });
});
