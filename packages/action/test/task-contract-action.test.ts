import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext, ActionDeps } from "../src/run.js";
import { run } from "../src/run.js";
import { fixture, type HarnessOptions, harness, WORKSPACE } from "./harness.js";

// CORE-473 (L4.2): the Action's `spec` input. It reads the pull request description through the API, and the one block of it
// is the contract. Nobody else is asked (CORE-1927): a block with only a task id gives none. Off, the run is the one it was.

const PULL_REQUEST = { number: 7, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } };
const context = (extra: Partial<ActionContext> = {}): ActionContext => ({
  eventName: "pull_request",
  sha: "merge000",
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  payload: { repository: { full_name: "acme/widgets", id: 42 }, pull_request: PULL_REQUEST },
  ...extra,
});

type Json = Record<string, unknown>;
/** The fixture with allowed paths that cover the harness's diff (CORE-476), so SC03 has no finding unless a test wants one. */
const whole = (): Json => ({
  ...JSON.parse(fixture("task-contract/valid/whole.json")),
  allowed_paths: ["src/**", "README.md"],
});
const reference = (id = "tsk_8f2c1a"): Json => ({ schema: "task-contract.v1", task: { id } });
const block = (document: unknown) => `\`\`\`pharn-task-contract\n${JSON.stringify(document, null, 2)}\n\`\`\`\n`;
interface Setup {
  /** What the API returns as the description; an Error rejects. Absent: the API has no such call. */
  body?: unknown;
  inputs?: Record<string, string>;
  context?: ActionContext;
  options?: HarnessOptions;
  lstat?: ActionDeps["lstat"];
}

async function action(setup: Setup) {
  const h = harness({
    context: setup.context ?? context(),
    inputs: { spec: "on", ...setup.inputs },
    ...setup.options,
  });
  const requests: string[] = [];
  const reads: string[] = [];
  const bodyReads: number[] = [];
  const { readFile } = h.deps;
  h.deps.readFile = async (path) => {
    reads.push(path);
    return readFile(path);
  };
  // CORE-476: a run that reads the description reads the labeling events too; nobody approved anything here.
  h.deps.api.listIssueEvents = async () => ({ events: [], hasNext: false });
  if ("body" in setup) {
    h.deps.api.getPullRequestBody = async (n) => {
      bodyReads.push(n);
      if (setup.body instanceof Error) throw setup.body;
      return setup.body;
    };
  }
  if (setup.lstat) h.deps.lstat = setup.lstat;
  h.deps.fetch = async (url) => {
    requests.push(url);
    throw new Error("network");
  };
  await run(h.deps);
  const written = h.written[h.outputs["report-path"] ?? ""];
  if (written === undefined) throw new Error(`no report: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(written) as Report;
  expectValidReport(report);
  return {
    h,
    report,
    written,
    spec: report.spec,
    codes: report.messages.map((m) => m.code).filter((code) => code.startsWith("TASK_CONTRACT_")),
    requests,
    bodyReads,
    reads,
    everything: [written, ...h.posted, ...h.summary, ...h.infos, ...h.warnings, ...h.failed].join("\n"),
  };
}

/** These runs set no junit-paths; SC02 with results is spec-sc02-action.test.ts. */
const NO_JUNIT = { checked: false, reason: "no-junit" };
/** The harness's diff touches six paths, both paths of its rename counted. */
const IN_SCOPE = { checked: true, paths: 6, outside: 0, protected: 0 };
const COUNTS = { criteria: 1, tests: 1, allowedPaths: 2, protectedPaths: 1 };

describe("action: spec is off", { timeout: 60_000 }, () => {
  it("adds no key, reads no description and makes no call, whatever the description holds", async () => {
    const without = await action({ inputs: { spec: "" }, body: block(whole()) });
    expect(without.report).not.toHaveProperty("spec");
    expect(without.codes).toEqual([]);
    expect(without.bodyReads).toEqual([]);
    expect(without.requests).toEqual([]);
    for (const spec of ["off", "false"]) {
      const off = await action({ inputs: { spec }, body: block(whole()) });
      expect(off.written).toBe(without.written);
      expect(off.h.posted).toEqual(without.h.posted);
      expect(off.h.infos).toEqual(without.h.infos);
    }
  });

  it("is off by default in action.yml, and has no .pharn/ci.yml key", async () => {
    expect(fixture("../action.yml")).toMatch(/\n {2}spec:\n(?: {4}.*\n)*? {4}default: "off"\n/);
    const h = harness({ files: { [`${WORKSPACE}/.pharn/ci.yml`]: "spec: on\n" } });
    await run(h.deps);
    expect(h.failed).toEqual(['pharn-guard: .pharn/ci.yml: unknown top-level key "spec"']);
  });

  it("refuses another value before anything is read", async () => {
    const h = harness({ inputs: { spec: "maybe" } });
    await run(h.deps);
    expect(h.failed).toEqual(['pharn-guard: spec must be true or false, got "maybe"']);
    expect(h.gitCalls).toEqual([]);
  });
});

describe("action: the contract of the description", { timeout: 60_000 }, () => {
  it("is used whole, and nobody is asked about it", async () => {
    const { spec, codes, h, requests } = await action({ body: block(whole()) });
    expect(spec).toEqual({
      source: "description",
      taskId: "CORE-1234",
      app: "not-asked",
      counts: COUNTS,
      testResults: NO_JUNIT,
      scope: IN_SCOPE,
      signals: [],
    });
    expect(codes).toEqual(["TASK_CONTRACT_TESTS_NOT_CHECKED"]);
    expect(requests).toEqual([]);
    expect(h.posted[0]).toContain("It is the author's own statement.");
    expect(h.infos).toContain("pharn-guard: read the task contract of the task CORE-1234 (source: description)");
  });

  it("is used the same under a policy file", async () => {
    const { spec, report, requests } = await action({
      body: block(whole()),
      options: { policyFile: { version: 1 } },
    });
    expect(report.policy?.source).toBe("input");
    expect(spec).toMatchObject({ source: "description", app: "not-asked" });
    expect(requests).toEqual([]);
  });

  it("a block with only a task id gives no contract and one message that says what to do", async () => {
    const { spec, codes, report, requests, h } = await action({ body: block(reference()) });
    expect(spec).toEqual({
      source: "none",
      taskId: "tsk_8f2c1a",
      reason: "reference-only",
      app: "not-asked",
      signals: [],
    });
    expect(codes).toEqual(["TASK_CONTRACT_UNAVAILABLE"]);
    expect(report.messages.find((m) => m.code === "TASK_CONTRACT_UNAVAILABLE")?.text).toContain(
      "put the whole contract there",
    );
    expect(requests).toEqual([]);
    expect(h.infos).toContain(
      "pharn-guard: no task contract for the task tsk_8f2c1a: the description names only its id",
    );
  });

  it("reads the description from the API, not from the event a re-run replays", async () => {
    const stale = context();
    (stale.payload.pull_request as unknown as Json).body = block(whole());
    const { spec, codes } = await action({ context: stale, body: "Edited: no block now." });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "no-block", signals: [] });
    expect(codes).toEqual([]);
  });

  it("reads nothing where there is no block, also for an empty description", async () => {
    for (const body of ["Adds the check.", "", null]) {
      const { spec, codes, requests, h } = await action({ body });
      expect(spec).toEqual({ source: "none", taskId: null, reason: "no-block", signals: [] });
      expect(codes).toEqual([]);
      expect(requests).toEqual([]);
      expect(h.posted[0]).toContain("### 📋 Spec\n\n_No task contract block in the pull request description._");
    }
  });

  it.each<[string, unknown]>([
    ["a block over 32 KiB", `\`\`\`pharn-task-contract\n${"x".repeat(32_769)}\n\`\`\`\n`],
    ["a block that is not JSON", "```pharn-task-contract\nschema: 1\n```\n"],
    ["two blocks", `${block(whole())}\n${block(whole())}`],
    ["a block in open details", `<details>\n\n${block(whole())}`],
  ])("%s is one warning, no contract and no call", async (_name, body) => {
    const { spec, codes, requests, report, h } = await action({ body });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "unusable", signals: [] });
    expect(codes).toEqual(["TASK_CONTRACT_UNUSABLE"]);
    expect(requests).toEqual([]);
    expect(report.verdict).not.toBe("pass");
    expect(h.failed.join()).not.toContain("task contract");
  });

  it.each<[string, Partial<Setup>]>([
    ["the request fails", { body: new Error("403 Resource not accessible") }],
    ["the answer is no text", { body: { a: 1 } }],
    ["the API has no such call", {}],
  ])("is unreadable when %s", async (_name, setup) => {
    const { spec, codes } = await action(setup);
    expect(spec).toMatchObject({ source: "none", reason: "description-unreadable" });
    expect(codes).toEqual(["TASK_CONTRACT_UNAVAILABLE"]);
  });
});

describe("action: which runs read a contract, and from where", { timeout: 60_000 }, () => {
  it.each<[string, ActionContext]>([
    [
      "push",
      context({ eventName: "push", payload: { before: "a".repeat(40), repository: { full_name: "acme/widgets" } } }),
    ],
    [
      "merge_group",
      context({
        eventName: "merge_group",
        payload: { merge_group: { base_sha: "a".repeat(40), head_sha: "b".repeat(40) } },
      }),
    ],
    ["pull_request_target", context({ eventName: "pull_request_target" })],
  ])("a %s run says not checked and reads nothing", async (_name, ctx) => {
    const { spec, codes, bodyReads, requests, h } = await action({ context: ctx, body: block(whole()) });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "no-pull-request", signals: [] });
    expect(codes).toEqual([]);
    expect(bodyReads).toEqual([]);
    expect(requests).toEqual([]);
    expect(h.summary[0]).toContain("_Not checked: this run is not for a pull request._");
  });

  it("a pr-number run reads the description of that pull request", async () => {
    const h = harness({
      context: context({ eventName: "workflow_dispatch", payload: { repository: { full_name: "acme/widgets" } } }),
      inputs: { spec: "on", "pr-number": "31" },
    });
    const asked: number[] = [];
    h.deps.api.getPullRequest = async () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40) });
    h.deps.api.listTree = async () => ({ paths: ["AGENTS.md"], truncated: false });
    h.deps.api.listIssueEvents = async () => ({ events: [], hasNext: false });
    h.deps.api.getPullRequestBody = async (n) => {
      asked.push(n);
      return block(whole());
    };
    await run(h.deps);
    const report = JSON.parse(h.written[h.outputs["report-path"] ?? ""] ?? "{}") as Report;
    expect(report.spec).toMatchObject({ source: "description", taskId: "CORE-1234" });
    expect(asked).toEqual([31]);
  });

  it("never reads a contract from the repository, whatever is committed", async () => {
    const committed = ["task-contract.json", ".pharn/task-contract.json", "schema/task-contract.v1.json"];
    const files = Object.fromEntries(committed.map((path) => [`${WORKSPACE}/${path}`, JSON.stringify(whole())]));
    const { spec, reads } = await action({
      body: "No block. See task-contract.json.",
      options: { files, lsFiles: ["AGENTS.md", ...committed] },
    });
    expect(spec).toMatchObject({ source: "none", reason: "no-block" });
    expect(reads.filter((path) => path.includes("task-contract"))).toEqual([]);
  });
});

describe("action: the contract's text stays in the job", { timeout: 60_000 }, () => {
  const MARK = "SEEDEDSECRETWORD";
  const seeded = {
    ...whole(),
    criteria: [{ id: MARK, text: `${MARK} text`, tests: [`${MARK}::test`] }],
    allowed_paths: [`${MARK}/**`],
    protected_paths: [`${MARK}.ts`],
  };

  it.each<[string, Setup]>([
    ["used from the description", { body: block(seeded) }],
    ["refused", { body: block({ ...seeded, [MARK]: MARK }) }],
  ])("%s: none of it is in the report, the comment, the summary or the log", async (_name, setup) => {
    const { everything, spec } = await action(setup);
    expect(spec).toBeDefined();
    expect(everything).not.toContain(MARK);
  });
});
