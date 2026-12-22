import type { Report } from "@pharn-guard/core";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext } from "../src/run.js";
import { run } from "../src/run.js";
import { fixture, harness, WORKSPACE } from "./harness.js";

// CORE-477 (P16) in the Action: an agent pull request under a policy that requires a task contract. The policy turns the
// read of the description on whatever `spec` says; a contract from pharn.dev or in the description meets it.
//
// descriptions/pharn-loop.md is written from schema/task-contract.v1.json, not copied from a run: pharn-loop does not
// write this block yet. Its JSON is validated against the schema below.

const TOKEN = ["oidc", "P16", "beef", "0477"].join("-");
const description = (name: string) => fixture(`policy-rules/p16/descriptions/${name}.md`);
const REFERENCE = '```pharn-task-contract\n{ "schema": "task-contract.v1", "task": { "id": "CORE-1234" } }\n```\n';
const WHOLE = JSON.parse(fixture("task-contract/valid/whole.json")) as Record<string, unknown>;
const policy = (name: string) => JSON.parse(fixture(`policy-rules/p16/policy-${name}.json`)) as Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const AGENT = { login: "claude[bot]", type: "Bot" };
const PERSON = { login: "octocat", type: "User" };

interface Setup {
  body?: string;
  /** Makes the read of the description fail with this status. */
  bodyError?: number;
  policy?: string;
  user?: { login: string; type: string };
  inputs?: Record<string, string>;
  /** pharn.dev's answer for the task; absent: 404. */
  app?: () => Response;
  diff?: string;
  event?: string;
  files?: Record<string, string>;
  /** No local git and a failing compare API: the run has no diff. */
  noDiff?: boolean;
}

async function action(setup: Setup) {
  const context: ActionContext = {
    eventName: setup.event ?? "pull_request",
    sha: "merge000",
    workflow: "ci",
    job: "check",
    runId: 9,
    runAttempt: 1,
    payload: {
      repository: { full_name: "acme/widgets", id: 42 },
      pull_request: {
        number: 7,
        base: { sha: "a".repeat(40) },
        head: { sha: "b".repeat(40) },
        user: setup.user ?? AGENT,
        labels: [],
        commits: 1,
      } as NonNullable<ActionContext["payload"]["pull_request"]>,
    },
  };
  const committed = Object.fromEntries(
    Object.entries(setup.files ?? {}).map(([p, text]) => [`${WORKSPACE}/${p}`, text]),
  );
  const h = harness({
    context,
    files: committed,
    lsFiles: ["AGENTS.md", "src/a.ts", ...Object.keys(setup.files ?? {})],
    ...(setup.noDiff === true ? { localGit: false, compareError: new Error("diff too large") } : {}),
    inputs: { upload: "never", policy: "auto", ...setup.inputs },
  });
  const { git, readFile } = h.deps;
  h.deps.git = async (args) =>
    args[0] === "diff" && setup.noDiff !== true ? fixture(`policy-rules/p16/${setup.diff ?? "code"}.diff`) : git(args);
  const opened: string[] = [];
  h.deps.readFile = async (path) => {
    opened.push(path);
    return readFile(path);
  };
  let bodies = 0;
  h.deps.api.getPullRequestBody = async () => {
    bodies++;
    if (setup.bodyError !== undefined) {
      throw Object.assign(new Error("Resource not accessible by integration"), { status: setup.bodyError });
    }
    return setup.body ?? description("no-block");
  };
  h.deps.api.listPullRequestCommits = async () => ({
    commits: [
      { author: PERSON, committer: PERSON, commit: { message: "Reject an expired token\n\nReviewed-by: A <a@b.c>\n" } },
    ],
    hasNext: false,
  });
  h.deps.api.listIssueEvents = async () => ({ events: [], hasNext: false });
  const asked: string[] = [];
  Object.assign(h.deps, {
    lstat: async (path: string) =>
      committed[path] === undefined ? null : { kind: "file", size: Buffer.byteLength(committed[path]) },
    hasOidcEnv: true,
    getIDToken: async () => TOKEN,
    setSecret: () => {},
    sleep: async () => {},
    fetch: async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/api/v1/policy") {
        return json(200, {
          version: 7,
          policy: policy(setup.policy ?? "block"),
          quarantine: [],
          settings: { uploadJunit: true, messageMaxBytes: 2048 },
        });
      }
      asked.push(`${pathname} ${searchParams.get("task") ?? ""}`);
      return setup.app?.() ?? new Response(null, { status: 404 });
    },
  });
  await run(h.deps);
  const report = JSON.parse(h.written[h.outputs["report-path"] ?? ""] ?? "null") as Report | null;
  if (report === null) throw new Error(`no report: ${JSON.stringify(h.failed)}`);
  expectValidReport(report);
  const violations = (report.policy?.violations ?? []).filter((v) => v.id === "P16");
  return {
    h,
    report,
    opened,
    asked,
    bodies,
    /** The severity and the reason of the one violation, or undefined. */
    found: violations.length === 0 ? undefined : violations.map((v) => [v.severity, v.detail.split(": ")[1]]),
    levelOf: (code: string) => report.messages.find((m) => m.code === code)?.level,
  };
}

const NO_BLOCK = [["block", "its description holds no pharn-task-contract block"]];

describe("action: P16, a contract meets it", { timeout: 60_000 }, () => {
  it("in the description, where pharn.dev has none", async () => {
    const { found, h, report, asked } = await action({ body: description("valid") });
    expect(found).toBeUndefined();
    expect(h.failed).toEqual([]);
    expect(report.spec).toMatchObject({ source: "description", app: "unknown" });
    expect(asked).toEqual(["/api/v1/task-contract CORE-1234"]);
  });

  it("from pharn.dev, for a block with only an id", async () => {
    const { found, h, report } = await action({ body: REFERENCE, app: () => json(200, WHOLE) });
    expect(found).toBeUndefined();
    expect(h.failed).toEqual([]);
    expect(report.spec?.source).toBe("app");
  });

  it("the block of a local pharn-loop task, at block and with no approval", async () => {
    const body = description("pharn-loop");
    const block = JSON.parse(/^```pharn-task-contract\n([\s\S]*?)\n```/.exec(body)?.[1] ?? "") as unknown;
    const schema = JSON.parse(fixture("../schema/task-contract.v1.json")) as object;
    const validate = new Ajv2020({ strict: false }).compile(schema);
    expect(validate(block), JSON.stringify(validate.errors)).toBe(true);
    const { found, h, report } = await action({ body });
    expect(found).toBeUndefined();
    expect(h.failed).toEqual([]);
    expect(report.spec).toMatchObject({ source: "description", taskId: "local-20261222-expired-token" });
  });

  it("whole, while pharn.dev is down; a block with only an id does not", async () => {
    const down = () => new Response(null, { status: 500 });
    expect((await action({ body: description("valid"), app: down })).found).toBeUndefined();
    const { found, h } = await action({ body: REFERENCE, app: down });
    expect(found).toEqual([["block", "its description names only a task id, and pharn.dev gave no contract for it"]]);
    expect(h.failed).toHaveLength(1);
  });
});

describe("action: P16, no usable contract", { timeout: 60_000 }, () => {
  it("no block fails the step", async () => {
    const { found, h, levelOf } = await action({ body: description("no-block") });
    expect(found).toEqual(NO_BLOCK);
    expect(levelOf("POLICY_P16")).toBe("error");
    expect(h.failed).toHaveLength(1);
    expect(h.posted[0]).toContain("**P16** — agent PR has no usable task contract");
  });

  it("a block that does not validate is two errors, and its task id is in none of them", async () => {
    const { found, h, levelOf, report } = await action({ body: description("invalid") });
    expect(found).toEqual([["block", "the block in its description cannot be used"]]);
    expect([levelOf("POLICY_P16"), levelOf("TASK_CONTRACT_UNUSABLE")]).toEqual(["error", "error"]);
    expect(h.failed).toHaveLength(1);
    const texts = [...h.failed, ...report.messages.map((m) => m.text), JSON.stringify(report.policy)].join("\n");
    expect(texts).not.toContain("MARKED-9041");
  });

  it("a description GitHub does not give (no pull-requests: read)", async () => {
    const { found, h } = await action({ bodyError: 403, body: description("valid") });
    expect(found).toEqual([["block", "its description could not be read"]]);
    expect(h.failed).toHaveLength(1);
  });

  it("a pull_request_target run, which reads no description", async () => {
    const { found, bodies } = await action({ event: "pull_request_target", body: description("valid") });
    expect(found).toEqual([["block", "this event reads no description; run the check on pull_request"]]);
    expect(bodies).toBe(0);
  });

  it("a contract file the repository tracks is no contract, and is never opened", async () => {
    const committed = ["task-contract.json", ".pharn/task-contract.json"];
    const { found, opened } = await action({
      files: Object.fromEntries(committed.map((path) => [path, JSON.stringify(WHOLE)])),
    });
    expect(found).toEqual(NO_BLOCK);
    expect(opened.filter((path) => path.includes("task-contract"))).toEqual([]);
  });

  it("warn does not fail the step, for a missing block and for one that does not validate", async () => {
    for (const name of ["no-block", "invalid"]) {
      const { found, h, levelOf } = await action({ policy: "warn", body: description(name) });
      expect(found?.[0]?.[0]).toBe("warn");
      expect(levelOf("POLICY_P16")).toBe("warn");
      expect(levelOf("TASK_CONTRACT_UNUSABLE")).toBe(name === "invalid" ? "warn" : undefined);
      expect(h.failed).toEqual([]);
    }
  });
});

describe("action: P16, when the description is read", { timeout: 60_000 }, () => {
  it("the policy turns the read on whatever the workflow's spec input says", async () => {
    for (const spec of ["", "off"]) {
      const { found, bodies, report } = await action({ inputs: { spec }, policy: "rules-key" });
      expect(bodies).toBe(1);
      expect(found).toEqual(NO_BLOCK);
      expect(report.spec).toEqual({ source: "none", taskId: null, reason: "no-block", signals: [] });
    }
  });

  it("for a person's pull request too, which needs no contract", async () => {
    const none = await action({ user: PERSON });
    expect(none.found).toBeUndefined();
    expect(none.bodies).toBe(1);
    expect(none.h.failed).toEqual([]);
    const broken = await action({ user: PERSON, body: description("invalid") });
    expect(broken.found).toBeUndefined();
    expect(broken.levelOf("TASK_CONTRACT_UNUSABLE")).toBe("warn");
    expect(broken.h.failed).toEqual([]);
  });

  it("an exempt docs-only change of an agent needs none", async () => {
    const { found, h } = await action({ diff: "docs-only" });
    expect(found).toBeUndefined();
    expect(h.failed).toEqual([]);
  });

  it("a policy without the key reads nothing, asks nothing and adds nothing", async () => {
    const { report, bodies, asked, h } = await action({ policy: "no-key", body: description("valid") });
    expect([bodies, asked]).toEqual([0, []]);
    expect(report).not.toHaveProperty("spec");
    expect(JSON.stringify(report)).not.toMatch(/P16|TASK_CONTRACT/);
    expect(h.failed).toEqual([]);
  });

  it("a file: policy without the key and no diff: P16 is silent, and P13 fails the agent's run", async () => {
    // Without a diff nobody knows whether the pull request took P16 out of the file; P16 relies on P13 there.
    const { found, h, levelOf, bodies } = await action({
      noDiff: true,
      inputs: { policy: "file:policy.json" },
      files: { "policy.json": JSON.stringify(policy("no-key")) },
    });
    expect(h.apiCalls.some((call) => call.startsWith("compare "))).toBe(true);
    expect(found).toBeUndefined();
    expect(bodies).toBe(0);
    expect(levelOf("POLICY_P13")).toBe("error");
    expect(h.failed).toHaveLength(1);
  });
});
