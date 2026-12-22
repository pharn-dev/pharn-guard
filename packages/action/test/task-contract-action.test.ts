import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext, ActionDeps } from "../src/run.js";
import { run } from "../src/run.js";
import { fixture, type HarnessOptions, harness, WORKSPACE } from "./harness.js";

// CORE-473 (L4.2): the Action's `spec` input. It reads the pull request description through the API and asks pharn.dev for
// the task a block names; the app's contract wins. Here the app is a fake fetch that serves task-contract.v1 fixtures; the
// request over real HTTP is task-contract-http.test.ts. Off, the run is the one it was.

/** A fake OIDC token, assembled at run time. */
const TOKEN = ["oidc", "SPEC", "beef", "0473"].join("-");
const ROUTE = "https://pharn.dev/api/v1/task-contract";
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
const answer = (status: number, body?: unknown, type = "application/json") =>
  new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": type },
  });

interface Setup {
  /** What the API returns as the description; an Error rejects. Absent: the API has no such call. */
  body?: unknown;
  /** What pharn.dev answers on the task contract route. */
  app?: () => Response;
  oidc?: boolean;
  inputs?: Record<string, string>;
  context?: ActionContext;
  options?: HarnessOptions;
  lstat?: ActionDeps["lstat"];
}

async function action(setup: Setup) {
  const h = harness({
    context: setup.context ?? context(),
    inputs: { spec: "on", upload: "never", ...setup.inputs },
    ...setup.options,
  });
  const requests: { url: string; init: RequestInit }[] = [];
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
  h.deps.hasOidcEnv = setup.oidc ?? true;
  h.deps.getIDToken = async () => TOKEN;
  h.deps.setSecret = () => {};
  h.deps.sleep = async () => {};
  h.deps.fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.startsWith(ROUTE) && setup.app) return setup.app();
    if (url.startsWith("https://pharn.dev/api/v1/policy")) return answer(204);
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
    contractRequests: requests.filter((r) => r.url.includes("task-contract")),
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
    const without = await action({ inputs: { spec: "" }, body: block(whole()), app: () => answer(200, whole()) });
    expect(without.report).not.toHaveProperty("spec");
    expect(without.codes).toEqual([]);
    expect(without.bodyReads).toEqual([]);
    expect(without.contractRequests).toEqual([]);
    for (const spec of ["off", "false"]) {
      const off = await action({ inputs: { spec }, body: block(whole()), app: () => answer(200, whole()) });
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
  it("uses a whole contract the app does not know, and says so", async () => {
    const { spec, codes, h, contractRequests } = await action({ body: block(whole()), app: () => answer(404) });
    expect(spec).toEqual({
      source: "description",
      taskId: "CORE-1234",
      app: "unknown",
      counts: COUNTS,
      testResults: NO_JUNIT,
      scope: IN_SCOPE,
      signals: [],
    });
    expect(codes).toEqual(["TASK_CONTRACT_TESTS_NOT_CHECKED"]);
    expect(contractRequests).toHaveLength(1);
    expect(h.posted[0]).toContain("pharn.dev has no contract for this id in this repository.");
    expect(h.infos).toContain("pharn-guard: read the task contract of the task CORE-1234 (source: description)");
  });

  it.each<[string, Setup]>([
    ["no OIDC token", { oidc: false }],
    ["policy: never", { inputs: { policy: "never" } }],
  ])("does not ask the app with %s", async (_name, setup) => {
    const { spec, contractRequests } = await action({
      ...setup,
      body: block(whole()),
      app: () => answer(200, whole()),
    });
    expect(spec).toMatchObject({ source: "description", app: "not-asked" });
    expect(contractRequests).toEqual([]);
  });

  it("does not ask the app under a file: policy", async () => {
    const path = `${WORKSPACE}/policy.json`;
    const { spec, contractRequests, report } = await action({
      inputs: { policy: "file:policy.json" },
      body: block(whole()),
      app: () => answer(200, whole()),
      options: { files: { [path]: '{"version":1}' } },
      lstat: async (asked) => (asked === path ? { kind: "file", size: 20 } : null),
    });
    expect(report.policy?.source).toBe("input");
    expect(spec).toMatchObject({ source: "description", app: "not-asked" });
    expect(contractRequests).toEqual([]);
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
      const { spec, codes, contractRequests, h } = await action({ body, app: () => answer(200, whole()) });
      expect(spec).toEqual({ source: "none", taskId: null, reason: "no-block", signals: [] });
      expect(codes).toEqual([]);
      expect(contractRequests).toEqual([]);
      expect(h.posted[0]).toContain("### 📋 Spec\n\n_No task contract block in the pull request description._");
    }
  });

  it.each<[string, unknown]>([
    ["a block over 32 KiB", `\`\`\`pharn-task-contract\n${"x".repeat(32_769)}\n\`\`\`\n`],
    ["a block that is not JSON", "```pharn-task-contract\nschema: 1\n```\n"],
    ["two blocks", `${block(whole())}\n${block(whole())}`],
    ["a block in open details", `<details>\n\n${block(whole())}`],
  ])("%s is one warning, no contract and no call", async (_name, body) => {
    const { spec, codes, contractRequests, report, h } = await action({ body, app: () => answer(200, whole()) });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "unusable", signals: [] });
    expect(codes).toEqual(["TASK_CONTRACT_UNUSABLE"]);
    expect(contractRequests).toEqual([]);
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

describe("action: the contract of pharn.dev", { timeout: 60_000 }, () => {
  it("reads a task the block only names", async () => {
    const served = { ...whole(), task: { id: "tsk_8f2c1a" } };
    const { spec, codes, contractRequests, h } = await action({
      body: block(reference()),
      app: () => answer(200, served),
    });
    expect(spec).toEqual({
      source: "app",
      taskId: "tsk_8f2c1a",
      app: "found",
      counts: COUNTS,
      testResults: NO_JUNIT,
      scope: IN_SCOPE,
      signals: [],
    });
    expect(codes).toEqual(["TASK_CONTRACT_TESTS_NOT_CHECKED"]);
    expect(h.infos).toContain("pharn-guard: read the task contract of the task tsk_8f2c1a (source: app)");
    expect(contractRequests.map((r) => r.url)).toEqual([`${ROUTE}?repo=acme%2Fwidgets&task=tsk_8f2c1a`]);
  });

  it("wins over the block: wider paths in the description change nothing", async () => {
    const wide = { ...whole(), allowed_paths: ["**", "a", "b", "c"], protected_paths: undefined };
    const served = { ...reference("CORE-1234"), criteria: [], allowed_paths: ["src/auth/**"] };
    const { spec, contractRequests } = await action({ body: block(wide), app: () => answer(200, served) });
    expect(spec).toEqual({
      source: "app",
      taskId: "CORE-1234",
      app: "found",
      counts: { criteria: 0, tests: 0, allowedPaths: 1, protectedPaths: 0 },
      testResults: { checked: false, reason: "no-tests" },
      scope: { checked: true, paths: 6, outside: 6, protected: 0 },
      signals: expect.any(Array),
    });
    expect(spec?.signals).toHaveLength(6);
    // The request holds the repository and the id, and nothing else of the block.
    const [request] = contractRequests;
    expect(request?.url).toBe(`${ROUTE}?repo=acme%2Fwidgets&task=CORE-1234`);
    expect(request?.init.body).toBeUndefined();
    expect(request?.init.redirect).toBe("error");
    expect([...new Headers(request?.init.headers).keys()]).toEqual(["accept", "authorization", "user-agent"]);
  });

  it.each<[string, (() => Response) | undefined, string]>([
    ["the route is unreachable", undefined, "no-answer"],
    ["the task is another repository's", () => answer(404, { code: "not_found" }), "unknown"],
    ["the app has none", () => answer(204), "unknown"],
    ["the app refuses", () => answer(403, { code: "repo_not_in_installation" }), "no-answer"],
    ["the app is broken", () => answer(500), "no-answer"],
    ["the answer names another task", () => answer(200, whole()), "no-answer"],
    ["the answer is a reference", () => answer(200, reference()), "no-answer"],
    ["the answer breaks a rule", () => answer(200, { ...whole(), task: { id: "tsk_8f2c1a" }, x: 1 }), "no-answer"],
    ["the answer is not JSON", () => answer(200, "<html>"), "no-answer"],
    ["the answer is HTML by type", () => answer(200, reference(), "text/html"), "no-answer"],
  ])("gives no contract and one message when %s", async (_name, app, said) => {
    const { spec, codes } = await action({ body: block(reference()), ...(app === undefined ? {} : { app }) });
    expect(spec).toEqual({ source: "none", taskId: "tsk_8f2c1a", reason: "reference-only", app: said, signals: [] });
    expect(codes).toEqual(["TASK_CONTRACT_UNAVAILABLE"]);
  });

  it("falls back to a whole block when the app gives no usable answer", async () => {
    const { spec, codes } = await action({ body: block(whole()), app: () => answer(500) });
    expect(spec).toMatchObject({ source: "description", app: "no-answer" });
    expect(codes).toEqual(["TASK_CONTRACT_TESTS_NOT_CHECKED"]);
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
    const { spec, codes, bodyReads, contractRequests, h } = await action({ context: ctx, body: block(whole()) });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "no-pull-request", signals: [] });
    expect(codes).toEqual([]);
    expect(bodyReads).toEqual([]);
    expect(contractRequests).toEqual([]);
    expect(h.summary[0]).toContain("_Not checked: this run is not for a pull request._");
  });

  it("a pr-number run reads the description of that pull request", async () => {
    const h = harness({
      context: context({ eventName: "workflow_dispatch", payload: { repository: { full_name: "acme/widgets" } } }),
      inputs: { spec: "on", "pr-number": "31", policy: "never", upload: "never" },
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
    ["used from the description", { body: block(seeded), app: () => answer(404) }],
    ["replaced by the app's", { body: block(seeded), app: () => answer(200, { ...seeded, criteria: [] }) }],
    ["refused", { body: block({ ...seeded, [MARK]: MARK }) }],
    ["answered with a broken document", { body: block(reference()), app: () => answer(200, { ...seeded, [MARK]: 1 }) }],
  ])("%s: none of it is in the report, the comment, the summary or the log", async (_name, setup) => {
    const { everything, spec } = await action(setup);
    expect(spec).toBeDefined();
    expect(everything).not.toContain(MARK);
    expect(everything).not.toContain(TOKEN);
  });
});
