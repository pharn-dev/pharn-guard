import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { fixture, harness } from "./harness.js";

// CORE-469 (L3.2): the Action carries the incident ids a pull request names (its head commits' `Pharn-Incident:`
// trailers and its `pharn/incident-<id>` labels) into `meta.fixes` of report.json, and
// nowhere else. run() is loaded inside each test body. The ids are distinctive (`ZQ`) so a search of
// every other output for them finds nothing by accident.

const IDS = ["INC-ZQ1", "INC-ZQ2", "INC-ZQ3"];

type ApiCommit = {
  sha: string;
  commit: { message: string };
  author: { login: string };
  committer: { login: string };
};
const apiCommit = (i: number, message: string): ApiCommit => ({
  sha: String(i).padStart(40, "0"),
  commit: { message },
  author: { login: "octocat" },
  committer: { login: "octocat" },
});

const NAMING_COMMITS = [
  apiCommit(1, "Fix the retry loop\n\nPharn-Incident: INC-ZQ2\nPharn-Fix-Task: FT-ZQ9\n"),
  apiCommit(2, "Fix the cache\n\nPharn-Incident: INC-ZQ1\nPharn-Incident: INC-ZQ2\nPharn-Incident: not valid\n"),
];
const NAMING_LABELS = [{ name: "pharn/incident-INC-ZQ3" }, { name: "ready" }];

function context(eventName: string, payload: Record<string, unknown>) {
  return {
    eventName,
    sha: "c".repeat(40),
    workflow: "ci",
    job: "check",
    runId: 9,
    runAttempt: 1,
    actor: "octocat",
    payload: { repository: { full_name: "acme/widgets", id: 42 }, ...payload },
  };
}
const pullRequest = (labels: unknown[], commits: number) => ({
  pull_request: {
    number: 7,
    base: { sha: "a".repeat(40) },
    head: { sha: "b".repeat(40) },
    user: { login: "octocat", type: "User" },
    labels,
    commits,
  },
});

interface RunOptions {
  context: Record<string, unknown>;
  commits?: ApiCommit[];
  inputs?: Record<string, string>;
  api?: Record<string, unknown>;
}

async function runAction(opts: RunOptions) {
  const { run } = await import("../src/run.js");
  const h = harness({
    inputs: { threshold: "50", ...opts.inputs },
    context: opts.context as never,
  });
  const commitCalls: number[] = [];
  h.deps.api = {
    ...h.deps.api,
    async listPullRequestCommits(pullNumber: number, page: number) {
      commitCalls.push(pullNumber);
      return { commits: page === 1 ? (opts.commits ?? []) : [], hasNext: false };
    },
    ...opts.api,
  } as typeof h.deps.api;
  await run(h.deps);
  const path = h.outputs["report-path"] ?? "";
  const text = h.written[path];
  if (text === undefined) throw new Error(`no report.json was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return { h, text, report, commitCalls };
}

// The first test of a file loads run() cold, which can take seconds on a loaded host.
describe("action: meta.fixes", { timeout: 120_000 }, () => {
  it("a pull_request run records the ids in report.json and nowhere else", async () => {
    const { h, text, report } = await runAction({
      context: context("pull_request", pullRequest(NAMING_LABELS, NAMING_COMMITS.length)),
      commits: NAMING_COMMITS,
    });
    expect(report.meta?.fixes).toEqual(IDS);
    // Nowhere else: not the log, the warnings, the failure, the job summary, the PR comment, an output, or
    // another written file. The trailer of a former fix task is not carried.
    const elsewhere: Array<[string, string]> = [
      ["infos", h.infos.join("\n")],
      ["warnings", h.warnings.join("\n")],
      ["failed", h.failed.join("\n")],
      ["summary", h.summary.join("\n")],
      ["comments", h.posted.join("\n")],
      ["outputs", JSON.stringify(h.outputs)],
      ["other files", JSON.stringify(Object.entries(h.written).filter(([p]) => p !== h.outputs["report-path"]))],
    ];
    expect(h.posted.length, "control: a comment was posted").toBeGreaterThan(0);
    expect(h.summary.length, "control: a summary was written").toBeGreaterThan(0);
    for (const [where, content] of elsewhere) {
      expect(content.length, `control: ${where} is a string`).toBeGreaterThanOrEqual(0);
      for (const id of ["INC-ZQ1", "INC-ZQ2", "INC-ZQ3", "FT-ZQ9"])
        expect(content, `${id} in ${where}`).not.toContain(id);
    }
    // In report.json it is in meta.fixes (and the label, as it always was, in meta.prLabels) only.
    expect(text).not.toContain("FT-ZQ9");
    const { fixes: _fixes, prLabels: _labels, ...restOfMeta } = report.meta as NonNullable<Report["meta"]>;
    const { meta: _meta, ...restOfReport } = report;
    for (const id of IDS) expect(JSON.stringify([restOfMeta, restOfReport])).not.toContain(id);
  });

  it("a pull request that names no incident has no fixes key in report.json", async () => {
    const commits = [apiCommit(1, fixture("fixes/no-id.txt")), apiCommit(2, "Update the README\n")];
    const { report } = await runAction({
      context: context("pull_request", pullRequest([{ name: "incident-INC-ZQ4" }], commits.length)),
      commits,
    });
    expect(Object.hasOwn(report.meta as object, "fixes")).toBe(false);
  });

  it("the run of a pull request that names no incident is byte-identical to the run of one with no labels", async () => {
    const commits = [apiCommit(1, fixture("fixes/no-id.txt"))];
    const a = await runAction({ context: context("pull_request", pullRequest([], 1)), commits });
    const b = await runAction({
      context: context("pull_request", pullRequest([{ name: "pharn/incident-" }, { name: "bad id" }], 1)),
      commits,
    });
    const { prLabels: _a, ...metaA } = a.report.meta as NonNullable<Report["meta"]>;
    const { prLabels: _b, ...metaB } = b.report.meta as NonNullable<Report["meta"]>;
    expect(JSON.stringify({ ...b.report, meta: metaB })).toBe(JSON.stringify({ ...a.report, meta: metaA }));
    expect(b.h.summary).toEqual(a.h.summary);
    expect(b.h.posted).toEqual(a.h.posted);
  });

  it("a push run whose landed commit carries Pharn-Incident: has no meta.fixes", async () => {
    const landed = fixture("fixes/landed-squash.txt");
    expect(landed).toContain("Pharn-Incident: INC-42");
    const { report, commitCalls } = await runAction({
      context: context("push", {
        before: "a".repeat(40),
        after: "c".repeat(40),
        head_commit: { id: "c".repeat(40), message: landed },
        commits: [{ id: "c".repeat(40), message: landed }],
      }),
    });
    expect(report.meta?.event).toBe("push");
    expect(Object.hasOwn(report.meta as object, "fixes")).toBe(false);
    expect(commitCalls, "a push run lists no pull request commits").toEqual([]);
  });

  it("a pull_request_target run records no meta.fixes, even when the pull request names an incident", async () => {
    const { report } = await runAction({
      context: context("pull_request_target", pullRequest(NAMING_LABELS, NAMING_COMMITS.length)),
      commits: NAMING_COMMITS,
      inputs: { "base-ref": "a".repeat(40) },
    });
    expect(report.meta, "control: the run has meta").toBeDefined();
    expect(Object.hasOwn(report.meta as object, "fixes")).toBe(false);
  });

  it("the commits listing keeps 65,537 units of a message: a line ending at the bound is read, a cut one is not", async () => {
    const { gatherAgentPrFacts } = await import("../src/agent-pr.js");
    const { incidentIdsOf } = await import("@pharn-guard/core");
    const trailer = "Pharn-Incident: INC-ZQ42";
    // The trailer's line ends at unit 65,536 (its `\n` is the next unit); the message goes on far past the bound.
    const atBound = `${"x".repeat(65_536 - trailer.length - 1)}\n${trailer}\n${"y".repeat(10_000)}\n`;
    // The bound cuts the trailer after `INC-ZQ4`: the shorter id must not be read.
    const cut = `${"x".repeat(65_536 - trailer.length)}\n${trailer}\n${"y".repeat(10_000)}\n`;
    expect(cut.slice(0, 65_536).endsWith("INC-ZQ4")).toBe(true);
    for (const [text, ids] of [
      [atBound, ["INC-ZQ42"]],
      [cut, []],
    ] as const) {
      const deps = {
        context: context("pull_request", pullRequest([], 1)) as never,
        api: {
          async listPullRequestCommits() {
            return { commits: [apiCommit(1, text)], hasNext: false };
          },
        } as never,
      };
      const facts = await gatherAgentPrFacts(deps, undefined);
      expect(facts.pr?.commits?.[0]?.message.length).toBe(65_537);
      expect(incidentIdsOf(facts.pr)).toEqual(ids);
    }
  });

  it("a pr-number run records the ids of the pull request it names", async () => {
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const { report } = await runAction({
      context: {
        ...context("workflow_run", { workflow_run: { id: 99, event: "pull_request", head_sha: headSha } }),
        repo: { owner: "acme", repo: "widgets" },
        issue: { owner: "acme", repo: "widgets" },
      },
      inputs: { "pr-number": "42", "head-sha": headSha, "github-token": "test-token" },
      commits: NAMING_COMMITS,
      api: {
        async getPullRequest() {
          return { baseSha, headSha };
        },
        async listTree() {
          return { paths: fixture("golden/files.txt").trim().split("\n"), truncated: false };
        },
        async compareDiff() {
          return fixture("golden/pr.diff");
        },
        async getPullRequestSignoff() {
          return { author: { login: "octocat", type: "User" }, labels: NAMING_LABELS, commits: 2 };
        },
      },
    });
    expect(report.meta?.prNumber).toBe(42);
    expect(report.meta?.fixes).toEqual(IDS);
  });
});
