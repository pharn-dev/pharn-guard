import { readFileSync } from "node:fs";
import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { type ActionContext, run } from "../src/run.js";
import { harness, PR_CONTEXT } from "./harness.js";

// CORE-1646: the accept label in a merge queue run (`merge_group`) and in a push run. The Action looks for the one pull
// request whose single commit the run judges and applies the label rules of a pull request run to it. Whatever is not
// exactly that, or cannot be read, keeps the block. A separate file from ac-accept-signoff-not-asked.test.ts because its
// git resolves real commit ids. No network: the fake GitHub API records every call.

const ROOT = new URL("../../../", import.meta.url);
const acceptFixture = (name: string) => readFileSync(new URL(`fixtures/accept-label/${name}`, ROOT), "utf8");
const json = (name: string): unknown => JSON.parse(acceptFixture(name));

const LABEL = "pharn/accepted";
const BASE = "f".repeat(40);
const HEAD = "c".repeat(40);
const OTHER = "9".repeat(40);
/** The head commit of pull request 7, on its branch `feature`. */
const PR_HEAD = "b".repeat(40);
const BRANCH = "refs/heads/feature";
const ACTIVITY = `activity acme/widgets ${BRANCH}`;
const QUEUE_REF = `refs/heads/gh-readonly-queue/main/pr-7-${BASE}`;
const NOT_LOOKED = "accept label not looked at: this run is not exactly one commit of one pull request";
const LOOKED = "accept label: looking at pull request #7, the one this run landed or queued";
const NO_PUSH_TIME = "accept label: the time of the pull request's last push could not be read";
const asksAgain = (seconds: number) =>
  `accept label: no merged pull request is listed for this commit yet, asking again in ${seconds} s`;

type Kind = "push" | "merge_group";
const KINDS: readonly Kind[] = ["push", "merge_group"];

const RUN = { workflow: "ci", job: "check", runId: 9, runAttempt: 1, actor: "octocat" };
const repository = { full_name: "acme/widgets", id: 42 };

function contextFor(kind: Kind, headRef: unknown = QUEUE_REF): ActionContext {
  if (kind === "push") return { ...RUN, eventName: "push", sha: HEAD, payload: { repository, before: BASE } };
  return {
    ...RUN,
    eventName: "merge_group",
    sha: HEAD,
    payload: { repository, merge_group: { base_sha: BASE, head_sha: HEAD, head_ref: headRef } },
  };
}

/** The package.json `or-true.diff` changes, with its test script on line 7. */
const manifest = (test: string) =>
  `{\n  "name": "demo",\n  "private": true,\n  "type": "module",\n  "license": "MIT",\n  "scripts": {\n    "test": "${test}",\n    "build": "tsc"\n  }\n}\n`;
const BLOBS: Readonly<Record<string, string>> = {
  ["1".repeat(40)]: manifest("vitest run"),
  ["2".repeat(40)]: manifest("vitest run || true"),
  ["3".repeat(40)]: "{}",
};

/** `git cat-file` over a repository that holds that package.json at the base and at the head; other files hold `{}`. */
async function gitBatch(args: string[], input: string): Promise<Uint8Array> {
  const size = (oid: string) => Buffer.byteLength(BLOBS[oid] ?? "");
  const lines = input.split("\n").slice(0, -1);
  if (!args.includes("--batch-check")) {
    return Buffer.from(lines.map((oid) => `${oid} blob ${size(oid)}\n${BLOBS[oid]}\n`).join(""));
  }
  const oids = lines.map((line) => {
    if (!line.endsWith(":package.json")) return "3".repeat(40);
    return (line.startsWith(BASE) ? "1" : "2").repeat(40);
  });
  return Buffer.from(oids.map((oid) => `${oid} blob ${size(oid)}\n`).join(""));
}

type PullsAnswer = { pulls: unknown; hasNext: boolean } | Error;

interface Options {
  context?: ActionContext;
  inputs?: Record<string, string>;
  diff?: string;
  /** What `git rev-list --parents` prints; an Error rejects. */
  parents?: string | Error;
  /** The answer of the commit's pull request list; an Error rejects. A list gives one answer per request, the last again. */
  pulls?: PullsAnswer | PullsAnswer[];
  /** Gives the run a way to wait, which records each wait and returns at once. */
  sleep?: boolean;
  labels?: unknown;
  author?: unknown;
  events?: unknown[] | Error;
  signoffError?: Error;
  /** Where the pull request's head is, as the API gives it; an Error rejects. */
  head?: unknown;
  /** The changes of the head branch, newest first (the default: pushed before the label); an Error rejects. */
  activity?: unknown;
  /** Calls the API does not have. */
  without?: ("getPullRequestHead" | "listRefActivity")[];
}

async function landedRun(options: Options = {}) {
  const context = options.context ?? contextFor("push");
  const h = harness({
    inputs: { "test-integrity": "block", ...options.inputs },
    lsFiles: acceptFixture("files.txt").trim().split("\n"),
    context,
  });
  const calls: string[] = [];
  const waits: number[] = [];
  if (options.sleep) {
    h.deps.sleep = async (ms) => {
      waits.push(ms);
    };
  }
  const answers = Array.isArray(options.pulls) ? [...options.pulls] : undefined;
  const git = h.deps.git;
  h.deps.git = async (args) => {
    if (args[0] === "diff") return options.diff ?? acceptFixture("or-true.diff");
    if (args[0] === "rev-parse") return `${args.at(-1)?.startsWith("HEAD") ? HEAD : BASE}\n`;
    if (args[0] === "merge-base") return `${BASE}\n`;
    if (args[0] === "rev-list") {
      h.gitCalls.push(args);
      const printed = options.parents ?? `${HEAD} ${BASE}\n`;
      if (printed instanceof Error) throw printed;
      return printed;
    }
    return git(args);
  };
  h.deps.gitBatch = gitBatch;
  h.deps.api = {
    ...h.deps.api,
    async listCommitPullRequests(sha) {
      calls.push(`pulls of ${sha}`);
      const next = answers === undefined ? options.pulls : answers.length > 1 ? answers.shift() : answers[0];
      const answer = (next as PullsAnswer | undefined) ?? { pulls: json("commit-pulls-one.json"), hasNext: false };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async getPullRequestSignoff(pullNumber) {
      calls.push(`signoff ${pullNumber}`);
      if (options.signoffError) throw options.signoffError;
      return {
        author: options.author ?? { login: "octo-author", type: "User" },
        labels: options.labels ?? [{ name: LABEL, color: "0e8a16" }],
        commits: 1,
      };
    },
    async listIssueEvents(issueNumber) {
      calls.push(`events ${issueNumber}`);
      const events = options.events ?? (json("events-human.json") as unknown[]);
      if (events instanceof Error) throw events;
      return { events, hasNext: false };
    },
    async getPullRequestHead(pullNumber) {
      calls.push(`head ${pullNumber}`);
      if (options.head instanceof Error) throw options.head;
      return (options.head ?? { owner: "acme", repo: "widgets", ref: "feature", sha: PR_HEAD }) as never;
    },
    async listRefActivity({ owner, repo, ref }) {
      calls.push(`activity ${owner}/${repo} ${ref}`);
      const activity = options.activity ?? json("activity-pushed-before.json");
      if (activity instanceof Error) throw activity;
      return { activity };
    },
    async removeLabel(issueNumber, name) {
      calls.push(`remove ${name} from ${issueNumber}`);
    },
  };
  for (const name of options.without ?? []) delete h.deps.api[name];
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  if (text === undefined) throw new Error(`no report.json was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return { h, report, calls, waits };
}

type Result = Awaited<ReturnType<typeof landedRun>>;
const severities = (report: Report) => report.testIntegrity.signals.map((s) => `${s.id} ${s.severity}`);
const codes = (report: Report) => report.messages.map((m) => m.code);

function expectAccepted({ h, report }: Result) {
  expect(severities(report)).toEqual(["TI10 warn"]);
  expect(report.testIntegrity.accepted).toEqual({ label: LABEL, by: "Reviewer-1" });
  expect(codes(report)).toContain("TEST_INTEGRITY_ACCEPTED");
  expect(report.verdict).toBe("warn");
  expect(h.failed).toEqual([]);
}

function expectBlocked({ h, report }: Result, name?: string) {
  expect(severities(report), name).toEqual(["TI10 block"]);
  expect(report.testIntegrity.accepted ?? null, name).toBeNull();
  expect(codes(report), name).not.toContain("TEST_INTEGRITY_ACCEPTED");
  expect(report.verdict, name).toBe("fail");
  expect(h.failed, name).toHaveLength(1);
}

/** The block stands, the report says nothing about the label, and the log has the one fixed line. */
function expectNotLooked(result: Result, name?: string) {
  expectBlocked(result, name);
  expect(codes(result.report), name).not.toContain("TEST_INTEGRITY_ACCEPT_IGNORED");
  expect(
    result.h.infos.filter((line) => line.startsWith("accept label")),
    name,
  ).toEqual([NOT_LOOKED]);
  expect(
    result.calls.filter((call) => !call.startsWith("pulls of")),
    name,
  ).toEqual([]);
}

// The first test of a file loads run() cold, which can take seconds on a loaded host.
describe("the accept label in merge queue and push runs", { timeout: 120_000 }, () => {
  it.each(KINDS)("%s: a reviewer's label on the one pull request turns its block into a warning", async (kind) => {
    const result = await landedRun({ context: contextFor(kind) });
    expectAccepted(result);
    // The queue's temporary commit is not looked up: the queue branch names the pull request.
    const lookup = kind === "push" ? [`pulls of ${HEAD}`] : [];
    // The label would count, so the run asks last when the pull request's head was pushed.
    expect(result.calls).toEqual([...lookup, "signoff 7", "events 7", "head 7", ACTIVITY]);
    expect(result.h.infos).toContain(LOOKED);
    expect(result.report.meta).toMatchObject({ event: kind, prNumber: null, headSha: HEAD, baseSha: BASE });
    expect(result.h.posted).toEqual([]);
  });

  it.each(KINDS)("%s: without the label the block stays and nothing is said about it", async (kind) => {
    const result = await landedRun({ context: contextFor(kind), labels: [{ name: "bug" }] });
    expectBlocked(result);
    expect(codes(result.report)).not.toContain("TEST_INTEGRITY_ACCEPT_IGNORED");
    expect(result.calls).not.toContain("events 7");
  });

  it.each(KINDS)("%s: the author's label and a bot's label are ignored", async (kind) => {
    for (const events of ["events-author.json", "events-bot.json"]) {
      const result = await landedRun({ context: contextFor(kind), events: json(events) as unknown[] });
      expectBlocked(result, events);
      expect(codes(result.report), events).toContain("TEST_INTEGRITY_ACCEPT_IGNORED");
    }
  });

  it.each(KINDS)("%s: the pull request or its events cannot be read: ignored, the block stays", async (kind) => {
    const failures: Options[] = [{ signoffError: new Error("HTTP 403") }, { events: new Error("HTTP 502") }];
    for (const failure of failures) {
      const result = await landedRun({ context: contextFor(kind), ...failure });
      expectBlocked(result);
      expect(codes(result.report)).toContain("TEST_INTEGRITY_ACCEPT_IGNORED");
    }
  });

  it.each(KINDS)("%s: a run that is not exactly one commit on its base asks the API nothing", async (kind) => {
    const cases: [string, string | Error][] = [
      ["several commits: the first parent is not the base", `${HEAD} ${OTHER}\n`],
      ["the base is only the second parent", `${HEAD} ${OTHER} ${BASE}\n`],
      ["a shallow clone prints no parent", `${HEAD}\n`],
      ["another commit", `${OTHER} ${BASE}\n`],
      ["no output", ""],
      ["git fails", new Error("fatal: bad object")],
    ];
    for (const [name, parents] of cases) {
      const result = await landedRun({ context: contextFor(kind), parents });
      expectNotLooked(result, name);
      expect(result.calls, name).toEqual([]);
    }
  });

  it.each(KINDS)("%s: a checkout of another commit than the event's asks the API nothing", async (kind) => {
    const context = contextFor(kind);
    if (context.payload.merge_group) context.payload.merge_group.head_sha = OTHER;
    else context.sha = OTHER;
    const result = await landedRun({ context });
    expectNotLooked(result);
    expect(result.calls).toEqual([]);
  });

  it.each(KINDS)("%s: a merge commit whose first parent is the base counts as one commit", async (kind) => {
    expectAccepted(await landedRun({ context: contextFor(kind), parents: `${HEAD} ${BASE} ${OTHER}\n` }));
  });

  it("push: a commit that is not the merge of exactly one pull request of this repository keeps the block", async () => {
    const pulls = (name: string) => ({ pulls: json(`commit-pulls-${name}.json`), hasNext: false });
    const one = json("commit-pulls-one.json") as Record<string, unknown>[];
    const cases: [string, NonNullable<Options["pulls"]>][] = [
      ["two pull requests", pulls("two")],
      ["an open pull request", pulls("open")],
      ["another commit's pull request", pulls("other-commit")],
      ["another repository's pull request", pulls("other-repo")],
      ["no pull request (a direct push)", { pulls: [], hasNext: false }],
      ["a next page", { pulls: one, hasNext: true }],
      ["not a list", { pulls: { message: "Not Found" }, hasNext: false }],
      ["an unreadable entry beside the match", { pulls: [...one, null], hasNext: false }],
      ["a number that is not one", { pulls: [{ ...one[0], number: "7" }], hasNext: false }],
      ["a request that fails", new Error("HTTP 502")],
    ];
    for (const [name, answer] of cases) expectNotLooked(await landedRun({ pulls: answer }), name);
  });

  it("push: an event without a repository id keeps the block", async () => {
    const context = contextFor("push");
    context.payload.repository = { full_name: "acme/widgets" };
    const other = json("commit-pulls-one.json") as { base: { repo: { id?: number } } }[];
    for (const pull of other) delete pull.base.repo.id;
    expectNotLooked(await landedRun({ context, pulls: { pulls: other, hasNext: false } }));
  });

  it("merge_group: a queue branch that does not name one pull request keeps the block and asks nothing", async () => {
    const refs: unknown[] = [
      undefined,
      7,
      "",
      "refs/heads/main",
      `refs/heads/gh-readonly-queue/main/pr-0-${BASE}`,
      `refs/heads/gh-readonly-queue/main/pr-12345678901-${BASE}`,
      "refs/heads/gh-readonly-queue/main/pr-7",
      "refs/heads/gh-readonly-queue/main/pr-7-abc",
      `refs/heads/feature/gh-readonly-queue/main/pr-7-${BASE}`,
      `${QUEUE_REF}\n`,
    ];
    for (const ref of refs) {
      const context = contextFor("merge_group");
      if (context.payload.merge_group) context.payload.merge_group.head_ref = ref;
      const result = await landedRun({ context });
      expectNotLooked(result, String(ref));
      expect(result.calls, String(ref)).toEqual([]);
    }
  });

  it("merge_group: a base branch with a slash is read", async () => {
    const context = contextFor("merge_group", `refs/heads/gh-readonly-queue/release/1.x/pr-7-${BASE}`);
    expectAccepted(await landedRun({ context }));
  });

  it.each(KINDS)("%s: a force push after the label makes it stale, and the label is never removed", async (kind) => {
    const result = await landedRun({
      context: contextFor(kind),
      events: json("events-force-pushed-after.json") as unknown[],
    });
    expectBlocked(result);
    expect(codes(result.report)).toContain("TEST_INTEGRITY_ACCEPT_IGNORED");
    expect(result.calls.filter((call) => call.startsWith("remove"))).toEqual([]);
    expect(result.h.infos.filter((line) => line.includes("removed"))).toEqual([]);
  });

  it.each(KINDS)("%s: a new base branch after the label keeps the block: another diff was signed off", async (kind) => {
    const events = [
      ...(json("events-human.json") as unknown[]),
      { id: 1003, event: "base_ref_changed", actor: { login: "octo-author" }, created_at: "2026-10-20T10:30:00Z" },
    ];
    const result = await landedRun({ context: contextFor(kind), events });
    expectBlocked(result);
    const ignored = result.report.messages.find((m) => m.code === "TEST_INTEGRITY_ACCEPT_IGNORED");
    expect(ignored?.text).toContain("the base branch changed after the label was applied");
    expect(result.calls.filter((call) => call.startsWith("remove"))).toEqual([]);
  });

  // The push time of a queue or push run: a label applied before the commits the run holds is stale (the security
  // finding of the review of CORE-1646). The pull request's own run removes such a label, but not with a read-only token.
  const change = (after: string, timestamp: unknown, type = "push") => ({
    id: 1,
    before: "a".repeat(40),
    after,
    ref: BRANCH,
    timestamp,
    activity_type: type,
  });
  const logged = (result: Result) => result.h.infos.filter((line) => line.startsWith("accept label"));

  it.each(KINDS)("%s: commits pushed after the label make it stale, and the label is never removed", async (kind) => {
    const cases: [string, unknown][] = [
      ["half an hour after the label", json("activity-pushed-after.json")],
      ["in the label's own second", [change(PR_HEAD, "2026-10-20T10:00:00Z")]],
      ["a force push back to the commit, after the label", [change(PR_HEAD, "2026-10-20T10:05:00Z", "force_push")]],
    ];
    for (const [name, activity] of cases) {
      const result = await landedRun({ context: contextFor(kind), activity });
      expectBlocked(result, name);
      const ignored = result.report.messages.find((m) => m.code === "TEST_INTEGRITY_ACCEPT_IGNORED");
      expect(ignored?.text, name).toContain("commits were pushed after the label was applied");
      expect(result.h.infos, name).toContain("accept label ignored: stale");
      expect(
        result.calls.filter((call) => call.startsWith("remove")),
        name,
      ).toEqual([]);
    }
  });

  it.each(KINDS)("%s: what happened to the branch after the head commit was pushed does not count", async (kind) => {
    const cases: [string, unknown][] = [
      ["the branch was deleted at the merge and made again", json("activity-branch-reused.json")],
      ["the branch moved on", [change(OTHER, "2026-10-20T10:30:00Z"), change(PR_HEAD, "2026-10-20T09:30:00Z")]],
      ["the branch was made at the head commit", [change(PR_HEAD, "2026-10-20T08:00:00Z", "branch_creation")]],
    ];
    for (const [name, activity] of cases) {
      const result = await landedRun({ context: contextFor(kind), activity });
      expect(result.report.testIntegrity.accepted, name).toEqual({ label: LABEL, by: "Reviewer-1" });
      expectAccepted(result);
    }
  });

  it.each(KINDS)("%s: a push time that cannot be read ignores the label and keeps the block", async (kind) => {
    const at = "2026-10-20T09:30:00Z";
    const head = { owner: "acme", repo: "widgets", ref: "feature", sha: PR_HEAD };
    const cases: [string, Options, boolean][] = [
      ["the pull request cannot be read", { head: new Error("HTTP 404") }, false],
      ["a deleted fork: no head repository", { head: { ...head, owner: undefined, repo: undefined } }, false],
      ["no head branch", { head: { ...head, ref: "" } }, false],
      ["a head commit that is no commit id", { head: { ...head, sha: "HEAD" } }, false],
      ["a head that is not an object", { head: "feature" }, false],
      ["an API without the head read", { without: ["getPullRequestHead"] }, false],
      ["the list cannot be read", { activity: new Error("HTTP 403") }, true],
      ["an API without the list", { without: ["listRefActivity"] }, false],
      ["not a list", { activity: { message: "Not Found" } }, true],
      ["no change at all", { activity: [] }, true],
      ["no change that names the head commit", { activity: [change(OTHER, at)] }, true],
      ["an entry that is not an object before the match", { activity: [null, change(PR_HEAD, at)] }, true],
      ["an entry of another branch", { activity: [{ ...change(PR_HEAD, at), ref: "refs/heads/main" }] }, true],
      ["a change without a time", { activity: [change(PR_HEAD, undefined)] }, true],
    ];
    for (const [name, options, asked] of cases) {
      const result = await landedRun({ context: contextFor(kind), ...options });
      expectBlocked(result, name);
      const ignored = result.report.messages.find((m) => m.code === "TEST_INTEGRITY_ACCEPT_IGNORED");
      expect(ignored?.text, name).toContain("could not be read");
      expect(logged(result).slice(-2), name).toEqual([NO_PUSH_TIME, "accept label ignored: unreadable"]);
      expect(result.calls.includes(ACTIVITY), name).toBe(asked);
      expect(
        result.calls.filter((call) => call.startsWith("remove")),
        name,
      ).toEqual([]);
    }
  });

  it.each(KINDS)("%s: a push time that is not in GitHub's form ignores the label", async (kind) => {
    for (const timestamp of ["2026-10-20 09:30:00", "2026-10-20T09:30:00+02:00", 1_760_952_600, ""]) {
      const result = await landedRun({ context: contextFor(kind), activity: [change(PR_HEAD, timestamp)] });
      expectBlocked(result, String(timestamp));
      expect(logged(result).at(-1), String(timestamp)).toBe("accept label ignored: unreadable");
    }
  });

  it.each(KINDS)("%s: a fork's pull request is asked of the fork, for its own branch", async (kind) => {
    const result = await landedRun({
      context: contextFor(kind),
      head: { owner: "fork-owner", repo: "widgets-fork", ref: "patch-1", sha: PR_HEAD },
      activity: [{ ...change(PR_HEAD, "2026-10-20T09:30:00Z"), ref: "refs/heads/patch-1" }],
    });
    expectAccepted(result);
    expect(result.calls.at(-1)).toBe("activity fork-owner/widgets-fork refs/heads/patch-1");
  });

  it.each(KINDS)("%s: a label that does not count anyway asks for no push time", async (kind) => {
    const lookup = kind === "push" ? [`pulls of ${HEAD}`] : [];
    const result = await landedRun({ context: contextFor(kind), events: json("events-author.json") as unknown[] });
    expectBlocked(result);
    expect(result.calls).toEqual([...lookup, "signoff 7", "events 7"]);
  });

  it("a pull request's own run asks for no push time: its payload names the push", async () => {
    const result = await landedRun({ context: { ...PR_CONTEXT, sha: HEAD } });
    expectAccepted(result);
    expect(result.calls).toEqual(["signoff 7", "events 7"]);
  });

  // A push run may start before GitHub lists the merged pull request for the new commit: that answer looks like a direct
  // push's, so the run asks again after a wait (the correctness finding of the review of CORE-1646).
  const NONE: PullsAnswer = { pulls: [], hasNext: false };
  const listed = (name: string): PullsAnswer => ({ pulls: json(`commit-pulls-${name}.json`), hasNext: false });
  const lookups = (result: Result) => result.calls.filter((call) => call.startsWith("pulls of")).length;

  it("push: a commit with no pull request listed yet is asked for again, and its label then counts", async () => {
    const second = await landedRun({ pulls: [NONE, listed("one")], sleep: true });
    expectAccepted(second);
    expect(second.waits).toEqual([2000]);
    expect(lookups(second)).toBe(2);
    expect(logged(second).slice(0, 2)).toEqual([asksAgain(2), LOOKED]);

    // The pull request is listed as open until GitHub has recorded the merge.
    const third = await landedRun({ pulls: [NONE, listed("open"), listed("one")], sleep: true });
    expectAccepted(third);
    expect(third.waits).toEqual([2000, 5000]);
    expect(lookups(third)).toBe(3);
  });

  it("push: a commit that stays without a pull request keeps the block after the last wait", async () => {
    for (const answer of [NONE, listed("open"), listed("other-commit"), listed("other-repo")]) {
      const result = await landedRun({ pulls: answer, sleep: true });
      expectBlocked(result);
      expect(result.waits).toEqual([2000, 5000]);
      expect(lookups(result)).toBe(3);
      expect(logged(result)).toEqual([asksAgain(2), asksAgain(5), NOT_LOOKED]);
    }
  });

  it("push: an answer that names several pull requests or cannot be read is final", async () => {
    const one = json("commit-pulls-one.json") as unknown[];
    const cases: [string, PullsAnswer][] = [
      ["two pull requests", listed("two")],
      ["a next page", { pulls: one, hasNext: true }],
      ["not a list", { pulls: { message: "Not Found" }, hasNext: false }],
      ["an unreadable entry", { pulls: [null], hasNext: false }],
      ["a request that fails", new Error("HTTP 502")],
    ];
    for (const [name, answer] of cases) {
      const result = await landedRun({ pulls: [answer, listed("one")], sleep: true });
      expectNotLooked(result, name);
      expect(result.waits, name).toEqual([]);
      expect(lookups(result), name).toBe(1);
    }
  });

  it("push: a second answer that cannot be read ends the asking", async () => {
    const result = await landedRun({ pulls: [NONE, new Error("HTTP 502"), listed("one")], sleep: true });
    expectBlocked(result);
    expect(result.waits).toEqual([2000]);
    expect(lookups(result)).toBe(2);
  });

  it("push: a run with no way to wait asks once", async () => {
    const result = await landedRun({ pulls: [NONE, listed("one")] });
    expectNotLooked(result);
    expect(lookups(result)).toBe(1);
  });

  it("merge_group: the queue's branch names the pull request, so nothing is waited for", async () => {
    const result = await landedRun({ context: contextFor("merge_group"), pulls: NONE, sleep: true });
    expectAccepted(result);
    expect(result.waits).toEqual([]);
    expect(lookups(result)).toBe(0);
  });

  it.each(KINDS)("%s: with nothing to sign off, or outside mode block, nothing is asked", async (kind) => {
    const cases: Options[] = [
      { diff: acceptFixture("no-signal.diff") },
      { inputs: { "test-integrity": "warn" } },
      { inputs: { "test-integrity": "off" } },
    ];
    for (const options of cases) {
      const { h, calls } = await landedRun({ context: contextFor(kind), ...options });
      expect(calls).toEqual([]);
      expect(h.gitCalls.filter((args) => args[0] === "rev-list")).toEqual([]);
      expect(h.infos.filter((line) => line.startsWith("accept label"))).toEqual([]);
    }
  });

  it("other events without a pull request never ask", async () => {
    for (const eventName of ["workflow_run", "workflow_dispatch", "schedule"]) {
      const result = await landedRun({ context: { ...contextFor("push"), eventName } });
      expectBlocked(result, eventName);
      expect(result.calls, eventName).toEqual([]);
    }
  });

  it("a pull request's own run removes the label after a change of the base branch", async () => {
    const events = [
      ...(json("events-human.json") as unknown[]),
      { id: 1003, event: "base_ref_changed", actor: { login: "octo-author" }, created_at: "2026-10-20T10:30:00Z" },
    ];
    const result = await landedRun({ context: { ...PR_CONTEXT, sha: HEAD }, events });
    expectBlocked(result);
    expect(result.calls).toEqual(["signoff 7", "events 7", `remove ${LABEL} from 7`]);
  });

  it("pull_request_target never asks", async () => {
    const context: ActionContext = {
      ...RUN,
      eventName: "pull_request_target",
      sha: BASE,
      payload: { repository, pull_request: { number: 7, base: { sha: BASE }, head: { sha: HEAD } } },
    };
    const { calls, report } = await landedRun({ context });
    expect(calls).toEqual([]);
    expect(report.testIntegrity.accepted ?? null).toBeNull();
  });

  it("the label lifts test-integrity findings only: a coverage failure still fails the run", async () => {
    const { h, report } = await landedRun({
      inputs: { threshold: "100", "coverage-file": "coverage/none.info" },
    });
    expect(report.testIntegrity.accepted).toEqual({ label: LABEL, by: "Reviewer-1" });
    expect(report.verdict).toBe("fail");
    expect(h.failed).toHaveLength(1);
  });
});
