import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { createNodeIo } from "../src/node-io.js";
import type { ActionContext } from "../src/run.js";
import { run } from "../src/run.js";
import { fixture, harness } from "./harness.js";

// CORE-481 end to end in the Action: a real git repository, one branch per case of fixtures/unattended-fixes/, and a
// local stub of pharn.dev over real HTTP that serves the policy and the fix task. Nothing leaves 127.0.0.1.

const CASES = fileURLToPath(new URL("../../../fixtures/unattended-fixes/", import.meta.url));
const TOKEN = ["oidc", "UNATTENDED", "beef", "0481"].join("-");
const INCIDENT = "inc_01JFQ8YX4D2K7M3N9P5R1T6V8W";
const TASK_ID = "ft_01JFQ8Z6R4X2M9K3T7B5N1C0DA";
const TASK = fixture("unattended-fixes/task.json");
const TRAILERS = `Fix the discount\n\nPharn-Incident: ${INCIDENT}\nPharn-Fix-Task: ${TASK_ID}\n`;
const NO_ANSWER = "pharn.dev gave no usable answer for it";

let dir: string;
let server: Server;
let origin: string;
/** What the stub answers for each route, and the requests it saw. */
let answer: { policy: () => [number, string]; task: () => [number, string] };
let asked: string[] = [];

const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const put = (path: string, text: string) => {
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
function tree(root: string): Record<string, string> {
  const names = readdirSync(root, { recursive: true, encoding: "utf8" });
  const files = names.filter((name) => name.endsWith(".txt") && statSync(join(root, name)).isFile());
  return Object.fromEntries(files.map((name) => [name.slice(0, -4), readFileSync(join(root, name), "utf8")]));
}

/** A branch from main that makes the case's change, with other files on top. */
function branch(name: string, of: string, extra: Record<string, string> = {}): void {
  git("checkout", "-q", "-b", name, "main");
  const head = tree(`${CASES}${of}/head`);
  for (const path of Object.keys(tree(`${CASES}${of}/base`))) {
    if (!Object.hasOwn(head, path)) git("rm", "-q", "--", path);
  }
  for (const [path, text] of Object.entries({ ...head, ...extra })) put(path, text);
  git("add", "-A");
  git("commit", "-q", "-m", name);
}

const widened = JSON.stringify({ ...JSON.parse(TASK), allowed_paths: ["src/", "test/", "config/", "docs/"] });
const names = readdirSync(CASES).filter((name) => !name.endsWith(".json"));

beforeAll(async () => {
  // realpath: on macOS tmpdir() is behind a symlink, while git reports physical paths.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-unattended-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  const base = Object.assign({}, ...names.map((name) => tree(`${CASES}${name}/base`))) as Record<string, string>;
  for (const [path, text] of Object.entries({ "AGENTS.md": "# Agents\n", ...base })) put(path, text);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  for (const name of names) branch(name, name);
  branch("carries-copy", "outside-path", { "docs/fix-task.json": widened });
  branch("switches-off", "outside-path", {
    ".pharn/ci.yml": "test_integrity:\n  mode: warn\n",
    ".pharn/policy.json": JSON.stringify({ version: 1, agents: { unattended_fixes: false } }),
  });
  branch("config-names-key", "passes", { ".pharn/ci.yml": "agents:\n  unattended_fixes: false\n" });
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://stub");
    asked.push(`${req.method} ${req.url}`);
    const [status, body] = url.pathname === "/api/v1/policy" ? answer.policy() : answer.task();
    if (status === 0) {
      req.socket.destroy();
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const served = (name: string) =>
  JSON.stringify({
    version: 7,
    policy: JSON.parse(fixture(`unattended-fixes/${name}.json`)),
    quarantine: [],
    settings: { uploadJunit: true, messageMaxBytes: 2048 },
  });

interface Setup {
  /** `null`: pharn.dev drops the connection. */
  task?: [number, string] | null;
  policy?: string | null;
  message?: string;
  user?: { login: string; type: string };
  headRef?: string;
  event?: string;
  inputs?: Record<string, string>;
  body?: string;
  oidc?: boolean;
  /** `null`: GitHub refuses the request for the commits. */
  commits?: null;
}

async function action(name: string, setup: Setup = {}) {
  git("checkout", "-q", name);
  const sha = git("rev-parse", "HEAD").trim();
  asked = [];
  answer = {
    policy: () => (setup.policy === null ? [0, ""] : [200, served(setup.policy ?? "policy")]),
    task: () => (setup.task === null ? [0, ""] : (setup.task ?? [200, TASK])),
  };
  const context: ActionContext = {
    eventName: setup.event ?? "pull_request",
    sha,
    workflow: "ci",
    job: "check",
    runId: 9,
    runAttempt: 1,
    payload: {
      repository: { full_name: "acme/widgets", id: 42 },
      pull_request: {
        number: 7,
        base: { sha: git("rev-parse", "main").trim() },
        head: { sha, ref: setup.headRef ?? "pharn-fix/invoice" },
        user: setup.user ?? { login: "pharn-loop[bot]", type: "Bot" },
        labels: [],
        commits: 1,
      },
    },
  };
  const h = harness({ context, inputs: { upload: "never", policy: "auto", ...setup.inputs } });
  const io = createNodeIo(dir);
  const opened: string[] = [];
  Object.assign(h.deps, {
    workspace: dir,
    readFile: async (path: string) => {
      opened.push(path);
      try {
        return await readFile(path, "utf8");
      } catch {
        return path.endsWith("lcov.info") ? `SF:${dir}/src/billing/invoice.ts\nDA:5,1\nend_of_record\n` : null;
      }
    },
    git: io.git,
    gitStream: io.gitStream,
    gitBatch: io.gitBatch,
    listDir: io.listDir,
    hasOidcEnv: setup.oidc ?? true,
    getIDToken: async () => TOKEN,
    setSecret: () => {},
    sleep: async () => {},
    timeoutMs: 5_000,
    // The Action only takes an https origin, so the stub stands behind pharn.dev's.
    fetch: (url: string, init: RequestInit) => {
      if (!url.startsWith("https://pharn.dev/")) throw new Error(`a request to another host: ${url}`);
      return globalThis.fetch(url.replace("https://pharn.dev", origin), init);
    },
  });
  h.deps.api.getPullRequestBody = async () => setup.body ?? "";
  h.deps.api.listIssueEvents = async () => ({ events: [], hasNext: false });
  h.deps.api.listPullRequestCommits = async () => {
    if (setup.commits === null) throw new Error("Resource not accessible by integration");
    const commits = [{ author: null, committer: null, commit: { message: setup.message ?? TRAILERS } }];
    return { commits, hasNext: false };
  };
  await run(h.deps);
  const written = h.written[h.outputs["report-path"] ?? ""];
  const report = written === undefined ? undefined : (JSON.parse(written) as Report);
  if (report !== undefined) expectValidReport(report);
  const everything = [written, ...h.posted, ...h.summary, ...h.failed, ...h.warnings, ...h.infos].join("\n");
  return { h, report, opened, everything, taskRequests: asked.filter((line) => line.includes("fix-task")) };
}

const errors = (report: Report | undefined) =>
  (report?.messages ?? []).filter((m) => m.level === "error").map((m) => m.code);
const why = (report: Report | undefined) =>
  (report?.policy?.violations ?? []).filter((v) => v.id === "P16").map((v) => v.detail.split("fix task: ")[1]);

describe("an unattended fix in the Action", { timeout: 120_000 }, () => {
  it("fetches the task its commits name and passes a fix inside it, tested and small", async () => {
    const { h, report, taskRequests, everything } = await action("passes");
    expect(errors(report)).toEqual([]);
    expect(h.failed).toEqual([]);
    expect(report?.spec?.fixTask).toMatchObject({ taskId: TASK_ID, inUse: true, allowedPaths: 3 });
    expect(taskRequests).toEqual([`GET /api/v1/fix-tasks/${TASK_ID}?repo=acme%2Fwidgets`]);
    expect(h.infos).toContain(`pharn-guard: read the fix task ${TASK_ID} from pharn.dev`);
    // Nothing of the task but its id and a count leaves the run.
    for (const word of ["applyDiscount", "TypeError", "c81d4e7a2b9f"]) {
      expect(TASK).toContain(word);
      expect(everything.includes(word), word).toBe(false);
    }
    expect(everything).not.toContain(TOKEN);
  });

  it.each([
    ["outside-path", "TASK_CONTRACT_SC03"],
    ["no-test", "POLICY_P15"],
    ["removes-guard", "POLICY_P15"],
    ["comment-only-test", "POLICY_P15"],
    ["too-large", "POLICY_P14"],
  ])("%s fails the step with %s, also when the policy switches the rules off", async (name, code) => {
    for (const policy of ["policy", "policy-lowered"]) {
      const { h, report } = await action(name, { policy });
      expect(errors(report)).toEqual([code]);
      expect(h.failed).toHaveLength(1);
    }
  });

  it("widening the agent's own settings fails on P13", async () => {
    const task: [number, string] = [200, fixture("unattended-fixes/task-settings.json")];
    expect(errors((await action("widens-settings", { task })).report)).toEqual(["POLICY_P13"]);
  });

  it("a person's account that declares an agent with the Pharn-Agent trailer is held", async () => {
    const setup = { user: { login: "octocat", type: "User" }, message: `${TRAILERS}Pharn-Agent: our-fixer\n` };
    const { report, taskRequests } = await action("outside-path", setup);
    expect(errors(report)).toEqual(["TASK_CONTRACT_SC03"]);
    expect(taskRequests).toHaveLength(1);
  });

  it("a copy of the task in the pull request, edited there, changes nothing", async () => {
    const plain = await action("outside-path");
    const body = `\`\`\`json\n${widened}\n\`\`\`\n`;
    const message = `${TRAILERS}\n${widened}\n`;
    const { report, opened } = await action("carries-copy", { body, message });
    expect(errors(report)).toEqual(errors(plain.report));
    expect(report?.spec?.fixTask?.signals.map((s) => s.path)).toEqual(["config/flags.json", "docs/fix-task.json"]);
    expect(report?.spec?.fixTask?.allowedPaths).toBe(3);
    expect(opened.filter((path) => path.includes("fix-task"))).toEqual([]);
  });

  it("the pull request cannot switch the key off", async () => {
    const message = `${TRAILERS}\nagents.unattended_fixes: false\n`;
    const { report } = await action("switches-off", { message, inputs: { spec: "off", "test-integrity": "warn" } });
    expect(errors(report)).toContain("TASK_CONTRACT_SC03");
    expect(report?.spec?.fixTask?.signals.map((s) => s.path)).toContain("config/flags.json");
    expect(report?.verdict).toBe("fail");
  });

  it("a .pharn/ci.yml the pull request adds that names the key is not read for its own check", async () => {
    // The merge-base copy is the one in use, so the added file cannot even fail the step; every path of it is outside.
    const { report } = await action("config-names-key");
    expect(report?.spec?.fixTask?.signals.map((s) => s.path)).toEqual([".pharn/ci.yml"]);
  });
});

describe("without the task the check fails with one message", { timeout: 120_000 }, () => {
  const other = (change: object) => [200, JSON.stringify({ ...JSON.parse(TASK), ...change })] as [number, string];
  const incident = JSON.parse(TASK).incident as object;

  it.each<[string, Setup, string]>([
    ["pharn.dev unreachable", { task: null }, NO_ANSWER],
    ["a 500", { task: [500, ""] }, NO_ANSWER],
    ["a 403", { task: [403, "{}"] }, NO_ANSWER],
    ["a 404", { task: [404, "{}"] }, "pharn.dev has no such fix task for this repository"],
    ["no valid task", { task: [200, "{}"] }, "what pharn.dev answered is not a valid fix task of an incident"],
    ["another task", { task: other({ id: "ft_other" }) }, "pharn.dev answered with another fix task"],
    [
      "another incident",
      { task: other({ incident: { ...incident, id: "INC-9" } }) },
      "it is for another incident than the one this pull request names",
    ],
    [
      "another repository",
      { task: other({ repository: { owner: "acme", name: "widgets", github_repo_id: 43 } }) },
      "it is for another repository",
    ],
    ["another branch", { headRef: "feature" }, "it is for branches with another prefix than this pull request's"],
    [
      "no task named",
      { message: `Fix\n\nPharn-Incident: ${INCIDENT}\n` },
      "none of its commits names one with a Pharn-Fix-Task trailer",
    ],
  ])("%s", async (_name, setup, words) => {
    const { h, report } = await action("passes", setup);
    expect(errors(report)).toEqual(["POLICY_P16"]);
    expect(why(report)).toEqual([words]);
    expect(h.failed).toHaveLength(1);
    expect(h.failed[0]).toContain(words);
  });

  it("names of several tasks or incidents ask pharn.dev nothing", async () => {
    for (const line of ["Pharn-Fix-Task: ft_2", "Pharn-Incident: INC-2"]) {
      const { report, taskRequests } = await action("passes", { message: `${TRAILERS}${line}\n` });
      expect(errors(report)).toEqual(["POLICY_P16"]);
      expect(taskRequests).toEqual([]);
    }
  });
});

describe("when GitHub does not give the pull request's commits", { timeout: 120_000 }, () => {
  it("a bot's pull request fails on P16 alone, and pharn.dev is asked for no task", async () => {
    for (const name of ["passes", "too-large"]) {
      const { h, report, taskRequests } = await action(name, { commits: null });
      expect(errors(report)).toEqual(["POLICY_P16"]);
      expect(report?.policy?.violations.map((v) => v.detail)).toEqual([
        "agent PR's commits could not be read; whether it names an incident is unknown",
      ]);
      expect(report?.spec).toBeUndefined();
      expect(taskRequests).toEqual([]);
      expect(h.failed).toHaveLength(1);
      expect(h.failed[0]).toContain("pull-requests: read");
    }
  });

  it("a person's does not, nor does an event that reads no incidents", async () => {
    for (const setup of [{ user: { login: "octocat", type: "User" } }, { event: "pull_request_target" }]) {
      const { report, taskRequests } = await action("too-large", { ...setup, commits: null });
      expect((report?.policy?.violations ?? []).filter((v) => v.id === "P16")).toEqual([]);
      expect(taskRequests).toEqual([]);
    }
  });
});

describe("where nothing here runs", { timeout: 120_000 }, () => {
  it("another event, a person, no incident, no app policy: pharn.dev is not asked for a task", async () => {
    const setups: Setup[] = [
      { user: { login: "octocat", type: "User" } },
      { message: "Fix the discount\n" },
      { inputs: { policy: "never" } },
      { oidc: false },
    ];
    for (const setup of setups) {
      const { h, report, taskRequests } = await action("outside-path", setup);
      expect(taskRequests).toEqual([]);
      expect(report?.spec).toBeUndefined();
      expect(h.failed).toEqual([]);
    }
  });

  // The stated limit: the key comes from pharn.dev too, so with all of it down only `policy: required` fails.
  it("with the policy unreachable too, policy: auto warns and policy: required fails", async () => {
    const auto = await action("outside-path", { policy: null, task: null });
    expect(auto.report?.messages.find((m) => m.code === "POLICY_UNAVAILABLE")?.level).toBe("warn");
    expect(auto.taskRequests).toEqual([]);
    expect(auto.h.failed).toEqual([]);
    const required = await action("outside-path", { policy: null, task: null, inputs: { policy: "required" } });
    expect(errors(required.report)).toEqual(["POLICY_UNAVAILABLE"]);
    expect(required.h.failed).toHaveLength(1);
  });
});
