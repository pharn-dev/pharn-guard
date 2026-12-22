import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext } from "../src/run.js";
import { run } from "../src/run.js";
import { harness, WORKSPACE } from "./harness.js";

// CORE-475 (SC02) in the Action: the contract, the JUnit files and the org policy come together in one run. An org policy
// that sets SC02 turns the read on whatever the `spec` input says. A test's name never reaches the log or an output.

const TOKEN = ["oidc", "SC02", "beef", "0475"].join("-");
const JUNIT = `${WORKSPACE}/reports/junit.xml`;
const POLICY = `${WORKSPACE}/policy.json`;
/** Stands in a test's name and in a criterion's id: allowed in the report and the comment, never in the log. */
const MARK = "SEEDEDTESTNAME";
const context: ActionContext = {
  eventName: "pull_request",
  sha: "merge000",
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  payload: {
    repository: { full_name: "acme/widgets", id: 42 },
    pull_request: { number: 7, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } },
  },
};

const contract = (tests: string[]) => ({
  schema: "task-contract.v1",
  task: { id: "tsk_1" },
  criteria: [{ id: `AC-${MARK}`, text: "A criterion.", tests }],
  tests_declared_by: "agent",
  // CORE-476: every path is allowed, so SC03 has no finding and no note in these runs.
  allowed_paths: ["**"],
});
const NAMED = contract([`auth::${MARK} passes`, `auth::${MARK} fails`]);
const RESULTS = `<testsuite name="s"><testcase classname="auth" name="${MARK} passes"/><testcase classname="auth" name="${MARK} fails"><failure message="${MARK}"/></testcase></testsuite>`;
const block = (document: unknown) => `\`\`\`pharn-task-contract\n${JSON.stringify(document, null, 2)}\n\`\`\`\n`;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const appPolicy = (severity?: string, quarantine: string[] = []) => ({
  version: 7,
  policy: { version: 1, ...(severity === undefined ? {} : { spec: { signals: { SC02: severity } } }) },
  quarantine,
  settings: { uploadJunit: true, messageMaxBytes: 2048 },
});

async function action(setup: {
  inputs?: Record<string, string>;
  policy?: unknown;
  /** The app's contract; absent: it has none. */
  app?: unknown;
  body?: string | Error;
  results?: string;
  policyFile?: unknown;
  /** Files beside `junit.xml` in `reports/`, by name, that the repository tracks. */
  tracked?: Record<string, string>;
}) {
  const files: Record<string, string> = {
    [JUNIT]: setup.results ?? RESULTS,
    ...Object.fromEntries(Object.entries(setup.tracked ?? {}).map(([n, text]) => [`${WORKSPACE}/reports/${n}`, text])),
    ...(setup.policyFile === undefined ? {} : { [POLICY]: JSON.stringify(setup.policyFile) }),
  };
  const h = harness({
    context,
    files,
    ...(setup.tracked === undefined
      ? {}
      : { lsFiles: ["AGENTS.md", ...Object.keys(setup.tracked).map((n) => `reports/${n}`)] }),
    inputs: { upload: "never", "junit-paths": "reports/junit.xml", ...setup.inputs },
  });
  const requests: string[] = [];
  let bodyReads = 0;
  const body = setup.body ?? block(NAMED);
  h.deps.api.listIssueEvents = async () => ({ events: [], hasNext: false });
  h.deps.api.getPullRequestBody = async () => {
    bodyReads++;
    if (body instanceof Error) throw body;
    return body;
  };
  Object.assign(h.deps, {
    lstat: async (path: string) =>
      files[path] === undefined ? null : { kind: "file", size: Buffer.byteLength(files[path]) },
    listDir: async (dir: string) =>
      dir.replace(/\/$/, "") === WORKSPACE
        ? [{ name: "reports", kind: "directory" }]
        : ["junit.xml", ...Object.keys(setup.tracked ?? {})].map((name) => ({ name, kind: "file" })),
    hasOidcEnv: true,
    getIDToken: async () => TOKEN,
    setSecret: () => {},
    sleep: async () => {},
    fetch: async (url: string) => {
      requests.push(new URL(url).pathname);
      if (url.includes("/api/v1/policy")) return json(200, setup.policy ?? appPolicy());
      return setup.app === undefined ? new Response(null, { status: 404 }) : json(200, setup.app);
    },
  });
  await run(h.deps);
  const report = JSON.parse(h.written[h.outputs["report-path"] ?? ""] ?? "null") as Report | null;
  if (report === null) throw new Error(`no report: ${JSON.stringify(h.failed)}`);
  expectValidReport(report);
  return {
    h,
    report,
    results: report.spec?.testResults,
    codes: report.messages.filter((m) => m.code.startsWith("TASK_CONTRACT_")).map((m) => [m.level, m.code]),
    contractCalls: requests.filter((path) => path === "/api/v1/task-contract").length,
    bodyReads,
    log: [...h.infos, ...h.warnings, ...h.failed, ...Object.values(h.outputs)].join("\n"),
  };
}

describe("action: SC02 with spec: on", { timeout: 60_000 }, () => {
  it("warns about a test of the description's contract that failed, and does not fail the step", async () => {
    const { results, codes, h, report } = await action({ inputs: { spec: "on" } });
    expect(results).toEqual({ checked: true, passed: 1, notPassed: 1 });
    expect(codes).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
    expect(report.verdict).toBe("warn");
    expect(h.failed).toEqual([]);
    expect(h.posted[0]).toContain(`- ⚠️ **SC02** \`AC-${MARK}\` · \`auth::${MARK} fails\`: failed`);
  });

  it("applies the app's quarantine list", async () => {
    const { report } = await action({
      inputs: { spec: "on" },
      policy: appPolicy(undefined, [`auth::${MARK} passes`]),
    });
    expect(report.spec?.signals.map((s) => (s.id === "SC02" ? s.result : s.id))).toEqual(["quarantined", "failed"]);
  });

  it("says that nothing was checked without junit-paths", async () => {
    const { results, codes } = await action({ inputs: { spec: "on", "junit-paths": "" } });
    expect(results).toEqual({ checked: false, reason: "no-junit" });
    expect(codes).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });
});

describe("action: SC02 under an org policy", { timeout: 60_000 }, () => {
  it("block fails the step for pharn.dev's contract, also with spec: off", async () => {
    for (const spec of ["", "off"]) {
      const run = await action({ inputs: { spec }, policy: appPolicy("block"), app: NAMED });
      expect(run.report.spec?.source).toBe("app");
      expect(run.codes).toEqual([["error", "TASK_CONTRACT_SC02"]]);
      expect(run.h.failed.join()).toContain(
        "1 of 2 tests the task contract's criteria name did not run or did not pass",
      );
      expect([run.bodyReads, run.contractCalls]).toEqual([1, 1]);
    }
  });

  it("block does not bind the author's own contract", async () => {
    const { h, codes, results } = await action({ policy: appPolicy("block") });
    expect(codes).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
    expect(results?.limitedBySource).toBe(true);
    expect(h.failed).toEqual([]);
  });

  it("a workflow edit cannot take the evidence away: no junit-paths, or no right to read the description", async () => {
    const policy = appPolicy("block");
    const noJunit = await action({ inputs: { "junit-paths": "" }, policy, app: NAMED });
    expect(noJunit.codes).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(noJunit.h.failed).toHaveLength(1);
    const unreadable = await action({ policy, app: NAMED, body: new Error("403") });
    expect(unreadable.codes).toEqual([["error", "TASK_CONTRACT_UNAVAILABLE"]]);
    expect(unreadable.h.failed).toHaveLength(1);
  });

  it("files the repository tracks neither fail a block nor take the room of this run's results", async () => {
    const passes = contract([`auth::${MARK} passes`]);
    const names = Array.from({ length: 60 }, (_, i) => `a${String(i).padStart(2, "0")}.xml`);
    const { results, codes, h } = await action({
      inputs: { "junit-paths": "reports/*.xml" },
      policy: appPolicy("block"),
      app: passes,
      tracked: Object.fromEntries(names.map((name, i) => [name, i === 0 ? "<broken" : "<testsuites/>"])),
    });
    expect(results).toMatchObject({ checked: true, passed: 1, notPassed: 0 });
    expect(results).not.toHaveProperty("incomplete");
    expect(codes).toEqual([]);
    expect(h.failed).toEqual([]);
  });

  it("without the key, or with off, nothing is read and nothing is asked", async () => {
    for (const policy of [appPolicy(), appPolicy("off")]) {
      const { report, bodyReads, contractCalls, codes } = await action({ policy, app: NAMED });
      expect(report).not.toHaveProperty("spec");
      expect([bodyReads, contractCalls]).toEqual([0, 0]);
      expect(codes).toEqual([]);
    }
  });

  it("a file: policy turns the read on and asks pharn.dev for nothing", async () => {
    const { report, bodyReads, contractCalls, codes } = await action({
      inputs: { policy: "file:policy.json" },
      policyFile: { version: 1, spec: { signals: { SC02: "block" } } },
      app: NAMED,
    });
    expect(report.spec).toMatchObject({ source: "description", app: "not-asked" });
    expect([bodyReads, contractCalls]).toEqual([1, 0]);
    expect(codes).toEqual([["warn", "TASK_CONTRACT_SC02"]]);
  });
});

describe("action: test names stay out of the log", { timeout: 60_000 }, () => {
  it.each([
    ["a warning", { inputs: { spec: "on" } }],
    ["a failed step", { policy: appPolicy("block"), app: NAMED }],
    ["a missing test", { policy: appPolicy("block"), app: NAMED, results: "<testsuite/>" }],
  ])("with %s", async (_name, setup) => {
    const { log, report } = await action(setup);
    expect(JSON.stringify(report.spec)).toContain(MARK);
    expect(JSON.stringify(report.messages)).not.toContain(MARK);
    expect(log).not.toContain(MARK);
    expect(log).not.toContain(TOKEN);
  });
});
