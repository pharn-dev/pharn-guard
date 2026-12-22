import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext } from "../src/run.js";
import { run } from "../src/run.js";
import { fixture, harness, WORKSPACE } from "./harness.js";

// CORE-476 (SC03) in the Action: the contract, the diff, the org policy and a reviewer's approval come together in one run.
// The approval is read from the pull request's labeling events and the versions of its description, on every run that
// reads the description. A path, a glob, an older version and a login never reach the log or an output.

const TOKEN = ["oidc", "SC03", "beef", "0476"].join("-");
const POLICY = `${WORKSPACE}/policy.json`;
const context = (action?: string): ActionContext => ({
  eventName: "pull_request",
  sha: "merge000",
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  payload: {
    ...(action === undefined ? {} : { action }),
    repository: { full_name: "acme/widgets", id: 42 },
    pull_request: {
      number: 7,
      base: { sha: "a".repeat(40) },
      head: { sha: "b".repeat(40) },
      // A push hours after the reviewer's label.
      ...(action === undefined ? {} : { updated_at: "2026-12-20T20:00:00Z", labels: [] }),
    },
  },
});

interface Approval {
  events: Record<string, unknown>[];
  history: { author: unknown; body: string };
}
const approval = (name: string): Approval => JSON.parse(fixture(`task-contract/approval/${name}.json`));
const scopeDiff = (name: string) => fixture(`task-contract/scope/${name}.diff`);
const contract = (allowed: string[], id = "CORE-1234") => ({
  schema: "task-contract.v1",
  task: { id },
  criteria: [],
  allowed_paths: allowed,
});
const NARROW = contract(["src/auth/**"]);
const block = (document: unknown) => `\`\`\`pharn-task-contract\n${JSON.stringify(document, null, 2)}\n\`\`\`\n`;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const appPolicy = (signals?: Record<string, string>) => ({
  version: 7,
  policy: { version: 1, ...(signals === undefined ? {} : { spec: { signals } }) },
  quarantine: [],
  settings: { uploadJunit: true, messageMaxBytes: 2048 },
});
const BLOCK = appPolicy({ SC03: "block" });

interface Setup {
  diff?: string;
  inputs?: Record<string, string>;
  policy?: unknown;
  policyFile?: unknown;
  /** The app's contract for a task id; absent: it has none. */
  app?: Record<string, unknown>;
  body?: string;
  approval?: Approval;
  /** Replaces the events call, or the history call. */
  listEvents?: (page: number) => Promise<{ events: unknown; hasNext: boolean }>;
  history?: () => Promise<unknown>;
  files?: Record<string, string>;
  action?: string;
  noDiff?: boolean;
}

async function action(setup: Setup) {
  const files: Record<string, string> = {
    ...Object.fromEntries(Object.entries(setup.files ?? {}).map(([path, text]) => [`${WORKSPACE}/${path}`, text])),
    ...(setup.policyFile === undefined ? {} : { [POLICY]: JSON.stringify(setup.policyFile) }),
  };
  const h = harness({
    context: context(setup.action),
    files,
    ...(setup.files === undefined ? {} : { lsFiles: ["AGENTS.md", ...Object.keys(setup.files)] }),
    ...(setup.noDiff === true ? { localGit: false, compareError: new Error("404") } : {}),
    inputs: { upload: "never", ...setup.inputs },
  });
  const { git, readFile } = h.deps;
  const diff = setup.diff ?? scopeDiff("outside");
  h.deps.git = async (args) => (args[0] === "diff" && setup.noDiff !== true ? diff : git(args));
  const reads: string[] = [];
  h.deps.readFile = async (path) => {
    reads.push(path);
    return readFile(path);
  };
  const calls = { events: 0, history: 0 };
  h.deps.api.getPullRequestBody = async () => setup.body ?? setup.approval?.history.body ?? block(NARROW);
  h.deps.api.listIssueEvents = async (_n, page) => {
    calls.events++;
    return setup.listEvents?.(page) ?? { events: setup.approval?.events ?? [], hasNext: false };
  };
  h.deps.api.getDescriptionHistory = async () => {
    calls.history++;
    return setup.history === undefined ? setup.approval?.history : setup.history();
  };
  Object.assign(h.deps, {
    lstat: async (path: string) =>
      files[path] === undefined ? null : { kind: "file", size: Buffer.byteLength(files[path]) },
    hasOidcEnv: true,
    getIDToken: async () => TOKEN,
    setSecret: () => {},
    sleep: async () => {},
    fetch: async (url: string) => {
      const asked = new URL(url);
      if (asked.pathname === "/api/v1/policy") return json(200, setup.policy ?? appPolicy());
      const served = setup.app?.[asked.searchParams.get("task") ?? ""];
      return served === undefined ? new Response(null, { status: 404 }) : json(200, served);
    },
  });
  await run(h.deps);
  const report = JSON.parse(h.written[h.outputs["report-path"] ?? ""] ?? "null") as Report | null;
  if (report === null) throw new Error(`no report: ${JSON.stringify(h.failed)}`);
  expectValidReport(report);
  return {
    h,
    report,
    reads,
    calls,
    spec: report.spec,
    codes: report.messages
      .filter((m) => /^TASK_CONTRACT_(SC03|SCOPE|APPROVAL|UNAVAILABLE)/.test(m.code))
      .map((m) => [m.level, m.code]),
    log: [...h.infos, ...h.warnings, ...h.failed, ...Object.values(h.outputs)].join("\n"),
  };
}

describe("action: SC03", { timeout: 60_000 }, () => {
  it("warns about a path outside the description's contract with spec: on, and does not fail the step", async () => {
    const { spec, codes, h, calls } = await action({ inputs: { spec: "on" } });
    expect(spec?.scope).toEqual({ checked: true, paths: 2, outside: 1, protected: 0 });
    expect(codes).toEqual([["warn", "TASK_CONTRACT_SC03"]]);
    expect(h.failed).toEqual([]);
    expect(h.posted[0]).toContain("- ⚠️ **SC03** `src/billing/pay.ts`: not in the allowed paths");
    expect(calls).toEqual({ events: 1, history: 0 });
  });

  it("reads nothing of it when nobody asks", async () => {
    const { report, calls } = await action({});
    expect(report).not.toHaveProperty("spec");
    expect(calls).toEqual({ events: 0, history: 0 });
  });

  it("block fails the step for pharn.dev's contract, also with spec: off and wider lists in the description", async () => {
    const { spec, codes, h } = await action({
      inputs: { spec: "off" },
      policy: BLOCK,
      body: block(contract(["**"])),
      app: { "CORE-1234": NARROW },
    });
    expect(spec).toMatchObject({ source: "app", signals: [{ path: "src/billing/pay.ts", severity: "block" }] });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
    expect(h.failed.join()).toContain("1 of 2 changed paths are outside the scope of the task contract from pharn.dev");
  });

  it("block fails the step for a protected workflow with a generated name", async () => {
    const { spec, codes, h } = await action({
      policy: BLOCK,
      diff: scopeDiff("generated-protected"),
      app: { "CORE-1234": { ...NARROW, protected_paths: [".github/**", "pnpm-lock.yaml"] } },
    });
    expect(spec?.scope).toEqual({ checked: true, paths: 3, outside: 0, protected: 2 });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
    expect(h.failed.join()).toContain(
      "2 of 3 changed paths are outside the scope of the task contract from pharn.dev: 2 protected.",
    );
    expect(h.posted[0]).toContain("- ❌ **SC03** `.github/workflows/deploy.generated.yml`: protected");
  });

  it("block does not bind the author's own contract", async () => {
    const { spec, codes, h } = await action({ policy: BLOCK });
    expect(codes).toEqual([["warn", "TASK_CONTRACT_SC03"]]);
    expect(spec?.scope?.limitedBySource).toBe(true);
    expect(h.failed).toEqual([]);
  });

  it("a run without a diff fails under block: a pull request can break the checkout or base-ref", async () => {
    const { codes, h } = await action({ policy: BLOCK, app: { "CORE-1234": NARROW }, noDiff: true });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    expect(h.failed).toHaveLength(1);
  });

  it("no list is read from a file of the repository", async () => {
    const committed = ["task-contract.json", ".pharn/task-contract.json"];
    const { spec, reads, codes } = await action({
      inputs: { spec: "on" },
      body: "See task-contract.json.",
      files: Object.fromEntries(committed.map((path) => [path, JSON.stringify(NARROW)])),
    });
    expect(spec).toEqual({ source: "none", taskId: null, reason: "no-block", signals: [] });
    expect(codes).toEqual([]);
    expect(reads.filter((path) => path.includes("task-contract"))).toEqual([]);
  });
});

describe("action: a reviewer's approval", { timeout: 60_000 }, () => {
  const UNUSABLE = "TASK_CONTRACT_APPROVAL_UNUSABLE";

  it("makes block bind the description's contract, for SC02 and SC03", async () => {
    const { spec, codes, h, calls, report } = await action({
      policy: appPolicy({ SC02: "block", SC03: "block" }),
      approval: approval("stands"),
    });
    expect(spec).toMatchObject({ source: "description", approval: { state: "stands", by: "Reviewer-1" } });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
    expect(report.messages.find((m) => m.code === "TASK_CONTRACT_TESTS_NOT_CHECKED")?.level).toBe("error");
    expect(h.failed).toHaveLength(1);
    expect(h.posted[0]).toContain("✅ `Reviewer-1` approved this contract with `pharn/contract-approved`.");
    expect(calls).toEqual({ events: 1, history: 1 });
  });

  it("binds under a policy file's block too", async () => {
    const { codes } = await action({
      inputs: { policy: "file:policy.json" },
      policyFile: { version: 1, spec: { signals: { SC03: "block" } } },
      approval: approval("stands"),
    });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
  });

  it("still stands after a push", async () => {
    const { spec, codes } = await action({ policy: BLOCK, approval: approval("stands"), action: "synchronize" });
    expect(spec?.approval).toEqual({ state: "stands", by: "Reviewer-1" });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
  });

  it("still stands when the author removes the label and applies it again", async () => {
    const { spec, codes } = await action({ policy: BLOCK, approval: approval("relabelled-by-author") });
    expect(spec?.approval).toEqual({ state: "stands", by: "Reviewer-1" });
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
  });

  it("a contract widened after it is an error under block and a warning under warn, though every path is now inside", async () => {
    const blocked = await action({ policy: BLOCK, approval: approval("widened") });
    expect(blocked.spec).toMatchObject({
      scope: { outside: 0, protected: 0 },
      approval: { state: "unusable", reason: "changed" },
    });
    expect(blocked.codes).toEqual([["error", UNUSABLE]]);
    expect(blocked.h.failed).toHaveLength(1);
    const warned = await action({ policy: appPolicy({ SC03: "warn" }), approval: approval("widened") });
    expect(warned.codes).toEqual([["warn", UNUSABLE]]);
    expect(warned.h.failed).toEqual([]);
  });

  it("a contract exchanged for another task's is an error, also when pharn.dev has that task", async () => {
    for (const app of [undefined, { "CORE-9999": contract(["**"], "CORE-9999") }]) {
      const { spec, codes, h } = await action({
        policy: BLOCK,
        approval: approval("exchanged"),
        ...(app === undefined ? {} : { app }),
      });
      expect(spec).toMatchObject({ source: app === undefined ? "description" : "app", taskId: "CORE-9999" });
      expect(codes).toEqual([["error", UNUSABLE]]);
      expect(h.failed).toHaveLength(1);
    }
  });

  it.each([
    ["deleted", "Nothing to see."],
    ["broken", "```pharn-task-contract\n{\n```\n"],
  ])("a block that was %s after it is an error", async (_name, body) => {
    const { spec, codes } = await action({ policy: BLOCK, approval: approval("stands"), body });
    expect(spec).toMatchObject({ source: "none", approval: { state: "unusable", reason: "changed" } });
    expect(codes).toEqual([["error", UNUSABLE]]);
  });

  it("a bot's label does not count, and asks for no history", async () => {
    const { spec, codes, calls } = await action({ policy: BLOCK, approval: approval("label-from-bot") });
    expect(spec?.approval).toEqual({ state: "not-counted" });
    expect(codes).toEqual([
      ["info", "TASK_CONTRACT_APPROVAL_IGNORED"],
      ["warn", "TASK_CONTRACT_SC03"],
    ]);
    expect(calls).toEqual({ events: 1, history: 0 });
  });

  it.each<[string, Partial<Setup>]>([
    ["an event cannot be read", { approval: approval("unreadable-event") }],
    ["the events request fails", { listEvents: () => Promise.reject(new Error("403")) }],
    ["there are more than 1,000 events", { listEvents: async () => ({ events: [], hasNext: true }) }],
    ["the history request fails", { history: () => Promise.reject(new Error("Resource not accessible")) }],
    ["the history is empty", { history: async () => null }],
  ])("is unreadable, and an error under block, when %s", async (_name, setup) => {
    const { spec, codes, h } = await action({ policy: BLOCK, approval: approval("stands"), ...setup });
    expect(spec?.approval).toEqual({ state: "unusable", reason: "unreadable" });
    expect(codes).toContainEqual(["error", UNUSABLE]);
    expect(h.failed).toHaveLength(1);
  });

  it("is not asked for when the description cannot be read: one message says so", async () => {
    const h = await action({ policy: BLOCK, body: { not: "text" } as never });
    expect(h.codes).toEqual([["error", "TASK_CONTRACT_UNAVAILABLE"]]);
    expect(h.calls).toEqual({ events: 0, history: 0 });
  });
});

describe("action: the label that approves a contract is no accept label", { timeout: 60_000 }, () => {
  it.each(["pharn/contract-approved", "PHARN/contract-approved", "Pharn/Contract-Approved"])(
    "the input %s fails the step before anything is read",
    async (label) => {
      const h = harness({ inputs: { "accept-label": label } });
      await run(h.deps);
      expect(h.failed).toEqual([
        "pharn-guard: the accept-label input must not be pharn/contract-approved: that label approves a task contract, and one label must not do both",
      ]);
      expect(h.gitCalls).toEqual([]);
    },
  );

  it("from an app policy it is one warning, the input's label applies, and the rest of the policy holds", async () => {
    const policy = {
      ...BLOCK,
      policy: { ...BLOCK.policy, test_integrity: { accept_label: "Pharn/Contract-Approved" } },
    };
    const { h, codes, report } = await action({
      inputs: { "accept-label": "team/ok" },
      policy,
      app: { "CORE-1234": NARROW },
    });
    expect(h.warnings).toContain(
      "pharn-guard: the org policy's accept label is not usable here, so the accept-label input applies",
    );
    expect(report.testIntegrity.acceptLabel).toBe("team/ok");
    expect(report.policy?.source).toBe("app");
    expect(codes).toEqual([["error", "TASK_CONTRACT_SC03"]]);
    expect(h.failed).toHaveLength(1);
  });
});

describe("action: what stays out of the log", { timeout: 60_000 }, () => {
  const MARK = "SEEDEDWORD";
  const diff = scopeDiff("outside").replaceAll("src/billing/pay.ts", `src/${MARK}-path.ts`);
  const seeded = (name: string) => {
    const value: Approval = JSON.parse(
      JSON.stringify(approval(name))
        .replaceAll("src/auth/keys.ts", `${MARK}-glob/**`)
        .replaceAll("Work in progress.", `${MARK} version`)
        .replaceAll("Reviewer-1", `${MARK}-login`),
    );
    return value;
  };

  it.each(["stands", "widened", "unreadable-event", "no-contract-then", "removed-by-reviewer"])(
    "a path, a glob, an older version and a login: %s",
    async (name) => {
      for (const policy of [BLOCK, appPolicy({ SC03: "warn" })]) {
        const { log, report, h } = await action({ policy, diff, approval: seeded(name) });
        expect(log).not.toContain(MARK);
        expect(log).not.toContain(TOKEN);
        expect(JSON.stringify(report.messages)).not.toContain(MARK);
        const shown = JSON.stringify(report) + h.posted.join() + h.summary.join();
        expect(shown).not.toContain(`${MARK}-glob`);
        expect(shown).not.toContain(`${MARK} version`);
      }
    },
  );
});
