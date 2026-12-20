import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Report } from "@pharn-guard/core";
import { GIT_TIMEOUT_MS } from "@pharn-guard/node-io";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import type { ActionContext } from "../src/run.js";
import { UPLOAD_DEADLINE_MS } from "../src/upload.js";
import {
  CODEOWNERS_ABSENT_LINE,
  CODEOWNERS_GIT_TIMEOUT_MS,
  CODEOWNERS_NOT_DEFAULT_BRANCH_LINE,
  CODEOWNERS_UPLOAD_NEVER_LINE,
  gatherUploadCodeowners,
  isDefaultBranchPush,
} from "../src/upload-codeowners.js";
import { fixture, harness, WORKSPACE } from "./harness.js";

// CORE-1163: the `upload-codeowners` input. The Action runs against the in-memory harness and a fake app that records
// every request. The harness answers every `ls-tree` with nothing, so this file answers the one that names the three
// CODEOWNERS places, and the `cat-file --batch` of the object it names; both are recorded.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const THIRTY = read("fixtures/upload/codeowners/thirty-rules.txt");
const SECTION = JSON.parse(read("fixtures/upload/codeowners/thirty-rules.json"));
/** A word that is only in the comments of the fixture. */
const COMMENT_WORD = "zanzibar";

const APP = "https://pharn.dev";
/** A fake OIDC token, assembled at run time. */
const TOKEN = ["oidc", "OWN", "f00d", "1163"].join("-");
const NOW = new Date("2026-12-20T12:00:00.000Z");
const SIGNED = `https://${["bkt-q7z", "blob-store", "example"].join(".")}/o/acme/own-run.tgz?X-Sig=Kp4r9Qe1`;
const RUN_URL = `${APP}/acme/widgets/runs/9-1`;
const BEFORE = "a".repeat(40);
const PUSHED = "c".repeat(40);
const PR_HEAD = "b".repeat(40);
const OWNERS_OID = "f".repeat(40);

const REPOSITORY = { full_name: "acme/widgets", id: 42, default_branch: "main" };
const RUN = { sha: PUSHED, workflow: "ci", job: "check", runId: 9, runAttempt: 1, actor: "octocat" };
const PUSH: ActionContext = {
  ...RUN,
  eventName: "push",
  payload: { repository: REPOSITORY, ref: "refs/heads/main", before: BEFORE },
};
const PULL_REQUEST: ActionContext = {
  ...RUN,
  eventName: "pull_request",
  payload: {
    repository: REPOSITORY,
    ref: "refs/heads/main",
    pull_request: { number: 7, base: { sha: BEFORE }, head: { sha: PR_HEAD } },
  },
};

interface Call {
  method: string;
  url: string;
  body: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeApp(settings: Record<string, unknown> | undefined) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ?? null });
    if (method === "PUT") return new Response(null, { status: 200 });
    if (method === "GET" && url.startsWith(`${APP}/api/v1/policy`) && settings !== undefined) {
      return json(200, {
        version: 7,
        etag: `sha256:${"a1".repeat(32)}`,
        updatedAt: "2026-12-20T10:00:00Z",
        policy: { version: 1 },
        quarantine: [],
        settings,
      });
    }
    if (url === `${APP}/api/v1/runs/upload-url`) {
      const objectKey = "runs/acme/widgets/9-1.tar.gz";
      return json(200, { uploadUrl: SIGNED, objectKey, maxBytes: 10_485_760, expiresAt: "2026-12-20T12:15:00Z" });
    }
    if (url === `${APP}/api/v1/runs`) return json(201, { url: RUN_URL });
    throw new TypeError("fetch failed");
  };
  return { fetch, calls };
}

interface Options {
  context?: ActionContext;
  inputs?: Record<string, string>;
  files?: Record<string, string>;
  /** The CODEOWNERS text at the pushed commit; null for none. */
  owners?: string | null;
  /** Makes the `ls-tree` of the three places reject. */
  gitError?: Error;
  /** Makes one of the two git reads of the file hang until its time limit, on a clock that then moves by that long. */
  hang?: "ls-tree" | "cat-file";
  /** The upload's whole deadline, in milliseconds. */
  deadlineMs?: number;
  /** The `settings` of the app's policy answer. */
  settings?: Record<string, unknown>;
  token?: boolean;
}

async function ownersRun(options: Options = {}) {
  const { run } = await import("../src/run.js");
  const h = harness({
    context: options.context ?? PUSH,
    inputs: { threshold: "50", policy: "never", ...options.inputs },
    ...(options.files === undefined ? {} : { files: options.files }),
  });
  const owners = options.owners === undefined ? THIRTY : options.owners;
  /** The commits whose CODEOWNERS was asked for. */
  const asked: string[] = [];
  const { git, gitBatch } = h.deps;
  let time = NOW.getTime();
  /** The time limits of the git reads that hung, in milliseconds. */
  const limits: number[] = [];
  const hang = (name: string, timeoutMs = GIT_TIMEOUT_MS): never => {
    limits.push(timeoutMs);
    time += timeoutMs;
    throw new Error(`git ${name} timed out after ${timeoutMs / 1000} s`);
  };
  h.deps.git = async (args, timeoutMs) => {
    if (args[0] !== "ls-tree" || !args.includes("docs/CODEOWNERS")) return git(args);
    asked.push(args[4] as string);
    if (options.gitError) throw options.gitError;
    if (options.hang === "ls-tree") hang("ls-tree", timeoutMs);
    return owners === null ? "" : `100644 blob ${OWNERS_OID} ${Buffer.byteLength(owners)}\t.github/CODEOWNERS\0`;
  };
  h.deps.gitBatch = async (args, input, timeoutMs) => {
    if (input !== `${OWNERS_OID}\n`) return gitBatch(args, input);
    if (options.hang === "cat-file") hang("cat-file", timeoutMs);
    return Buffer.from(`${OWNERS_OID} blob ${Buffer.byteLength(owners ?? "")}\n${owners}\n`);
  };
  Object.assign(h.deps.api, {
    getPullRequest: async () => ({ baseSha: BEFORE, headSha: PR_HEAD }),
    listTree: async () => ({ paths: fixture("golden/files.txt").trim().split("\n"), truncated: false }),
    getPullRequestSignoff: async () => ({ author: { login: "octocat", type: "User" }, labels: [], commits: 0 }),
    listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
  });
  const app = fakeApp(options.settings);
  Object.assign(h.deps, {
    fetch: app.fetch,
    getIDToken: async () => TOKEN,
    setSecret: () => {},
    hasOidcEnv: options.token ?? true,
    now: () => new Date(time),
    uploadDeadlineMs: options.deadlineMs,
    sleep: async () => {},
  });
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  const report = text === undefined ? undefined : (JSON.parse(text) as Report);
  const puts = app.calls.filter((c) => c.method === "PUT").map((c) => gunzipSync(c.body as Uint8Array));
  const posts = app.calls.filter((c) => c.method === "POST").map((c) => String(c.body));
  const bundle = puts.map((bytes) => bytes.toString("utf8")).join("");
  return { h, report, asked, limits, bundle, posts, meta: puts[0] === undefined ? undefined : metaOf(puts[0]) };
}

type Run = Awaited<ReturnType<typeof ownersRun>>;

/** The parsed `meta.json` of a ustar archive. */
function metaOf(bytes: Uint8Array): Record<string, unknown> {
  for (let at = 0; at + 512 <= bytes.length; ) {
    const header = Buffer.from(bytes.subarray(at, at + 512)).toString("latin1");
    const size = Number.parseInt(header.slice(124, 135), 8);
    if (header.startsWith("meta.json\0")) {
      return JSON.parse(Buffer.from(bytes.subarray(at + 512, at + 512 + size)).toString("utf8"));
    }
    if (Number.isNaN(size)) break;
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("no meta.json in the bundle");
}

const ownersLines = (r: Run) => r.h.infos.filter((line) => line.includes("CODEOWNERS"));

/** The run uploaded, with no section and without reading the file. */
function expectUploadedWithout(r: Run, label: string) {
  expect(r.h.failed, label).toEqual([]);
  expect(r.report?.meta?.upload?.status, label).toBe("ok");
  expect(r.meta, label).toBeDefined();
  expect(Object.hasOwn(r.meta ?? {}, "codeowners"), label).toBe(false);
  expect(r.asked, label).toEqual([]);
}

// The first test of a file loads run() cold, which can take seconds on a loaded host.
describe("the upload-codeowners input", { timeout: 120_000 }, () => {
  it("unset, empty or false: a push run of the default branch sends no section, reads no file and logs nothing", async () => {
    for (const inputs of [{}, { "upload-codeowners": "" }, { "upload-codeowners": "false" }]) {
      const r = await ownersRun({ inputs });
      expectUploadedWithout(r, JSON.stringify(inputs));
      expect(ownersLines(r)).toEqual([]);
    }
  });

  it("true: a push run of the default branch sends the rules of the pushed commit, and no comment text anywhere", async () => {
    const r = await ownersRun({ inputs: { "upload-codeowners": "true" } });
    expect(r.h.failed).toEqual([]);
    expect(r.report?.meta?.upload?.status).toBe("ok");
    expect(r.asked).toEqual([PUSHED]);
    expect(r.meta?.codeowners).toEqual(SECTION);
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(
      JSON.parse(read("schema/upload-meta.v1.json")),
    );
    expect(validate(r.meta), JSON.stringify(validate.errors)).toBe(true);
    expect(ownersLines(r)).toEqual([
      "pharn-guard: the upload carries 30 CODEOWNERS rule(s); left out: 0 line(s) that could not be used, 0 rule(s) above such a line or over the limit, 0 owner(s) that could not be used",
    ]);

    expect(THIRTY, "control").toContain(COMMENT_WORD);
    const written = Object.values(r.h.written).join("");
    const log = [...r.h.infos, ...r.h.warnings].join("\n");
    for (const [label, text] of Object.entries({ bundle: r.bundle, posts: r.posts.join(""), written, log })) {
      expect(text.length, `control: ${label}`).toBeGreaterThan(0);
      expect(text, label).not.toContain(COMMENT_WORD);
    }
    expect(r.h.summary.join("")).not.toContain(COMMENT_WORD);
    // The rules are in meta.json alone: not in the requests, the log, report.json or the summary.
    for (const text of [...r.posts, written, log, r.h.summary.join("")]) expect(text).not.toContain("/apps/billing/");
    for (const text of [...r.posts, written, log, r.h.summary.join("")]) expect(text).not.toContain("@acme/");
  });

  it("true on any run that is not a push of the default branch: no section, no read, one info line and no warning", async () => {
    const push = (payload: Partial<ActionContext["payload"]>): ActionContext => ({
      ...PUSH,
      payload: { ...PUSH.payload, ...payload },
    });
    const event = (eventName: string, payload: Partial<ActionContext["payload"]> = {}) => ({
      ...push(payload),
      eventName,
    });
    const { default_branch: _none, ...noDefault } = REPOSITORY;
    const cases: [string, ActionContext, Record<string, string>?][] = [
      ["pull_request", PULL_REQUEST],
      ["a push to another branch", push({ ref: "refs/heads/feature" })],
      ["a branch whose name ends like the default one", push({ ref: "refs/heads/x/main" })],
      ["a tag named like the default branch", push({ ref: "refs/tags/main" })],
      ["a short ref", push({ ref: "main" })],
      ["no ref", push({ ref: undefined })],
      ["no default_branch", push({ repository: noDefault })],
      ["an empty default_branch", push({ ref: "refs/heads/", repository: { ...REPOSITORY, default_branch: "" } })],
      ["a default_branch that is no text", push({ repository: { ...REPOSITORY, default_branch: ["main"] } })],
      ["merge_group", event("merge_group", { merge_group: { base_sha: BEFORE, head_sha: PUSHED } })],
      ["workflow_dispatch", event("workflow_dispatch")],
      ["workflow_run", event("workflow_run")],
      ["a push with pr-number", PUSH, { "pr-number": "7" }],
    ];
    for (const [label, context, inputs] of cases) {
      const r = await ownersRun({ context, inputs: { "upload-codeowners": "true", "base-ref": BEFORE, ...inputs } });
      expectUploadedWithout(r, label);
      expect(ownersLines(r), label).toEqual([CODEOWNERS_NOT_DEFAULT_BRANCH_LINE]);
      expect(
        r.h.warnings.filter((w) => /codeowners/i.test(w)),
        label,
      ).toEqual([]);
    }
  });

  it("cannot be turned on from .pharn/ci.yml", async () => {
    const spellings = [
      "upload-codeowners: true",
      "upload_codeowners: true",
      "codeowners: true",
      "coverage:\n  upload-codeowners: true",
      "setup:\n  upload_codeowners: true",
    ];
    for (const text of spellings) {
      const r = await ownersRun({ files: { [`${WORKSPACE}/.pharn/ci.yml`]: `${text}\n` } });
      expect(r.asked, text).toEqual([]);
      expect([r.bundle, ...r.posts].join(""), text).not.toContain('"codeowners"');
      // An unknown key is an error of the config, so the step fails before anything is sent.
      expect(r.h.failed, text).toHaveLength(1);
    }
  });

  it("cannot be turned on by an org policy", async () => {
    const base = { uploadJunit: true, messageMaxBytes: 2048 };
    for (const settings of [base, { ...base, uploadCodeowners: true }, { ...base, "upload-codeowners": true }]) {
      const r = await ownersRun({ inputs: { policy: "auto" }, settings });
      expectUploadedWithout(r, JSON.stringify(settings));
    }
  });

  it("a file that is missing or cannot be read: the upload goes on without the section, with the same verdict", async () => {
    const on = { "upload-codeowners": "true" };
    const verdict = (await ownersRun()).report?.verdict;
    const unusable = (reason: string) =>
      `pharn-guard: the CODEOWNERS file could not be used (${reason}), so the upload carries no rules`;
    const cases: [string, Options, string][] = [
      ["no file", { owners: null }, CODEOWNERS_ABSENT_LINE],
      ["a git failure", { gitError: new Error("fatal: bad\nmore") }, unusable("git ls-tree failed: fatal: bad")],
      ["a binary file", { owners: "* @a\0" }, unusable("it is not UTF-8 text")],
      ["over 1 MiB", { owners: "#".repeat(1_048_577) }, unusable("it is over 1 MiB")],
    ];
    for (const [label, options, line] of cases) {
      const r = await ownersRun({ ...options, inputs: on });
      expect(r.asked, label).toEqual([PUSHED]);
      expect(r.report?.meta?.upload?.status, label).toBe("ok");
      expect(Object.hasOwn(r.meta ?? {}, "codeowners"), label).toBe(false);
      expect(r.report?.verdict, label).toBe(verdict);
      expect(r.h.failed, label).toEqual([]);
      expect(ownersLines(r), label).toEqual([line]);
    }
  });

  it("never sends an e-mail address or comment text that stands where a pattern does, and cuts the rules above", async () => {
    const texts = [
      "* @acme/pay\n/above/ @acme/pay\n    zanzibar@example.com\n/last/ @octocat\n",
      "* @acme/pay\n/above/ @acme/pay\n# call\rzanzibar@example.com for access\n/last/ @octocat\n",
      "* @acme/pay\n/above/ @acme/pay\n# call\rzanzibar for access\n/last/ @octocat\n",
    ];
    for (const owners of texts) {
      const r = await ownersRun({ inputs: { "upload-codeowners": "true" }, owners });
      const rules = [{ pattern: "/last/", owners: ["@octocat"] }];
      expect(r.meta?.codeowners, owners).toEqual({ rules, droppedRules: 2, droppedLines: 1, droppedOwners: 0 });
      const all = [r.bundle, ...r.posts, ...Object.values(r.h.written), ...r.h.infos, ...r.h.warnings].join("\n");
      expect(all, owners).not.toContain(COMMENT_WORD);
      expect(ownersLines(r), owners).toEqual([
        "pharn-guard: the upload carries 1 CODEOWNERS rule(s); left out: 1 line(s) that could not be used, 2 rule(s) above such a line or over the limit, 0 owner(s) that could not be used",
      ]);
    }
  });

  it("a git read that hangs is cut off in time for the upload, which goes on without the section", async () => {
    const on = { "upload-codeowners": "true" };
    const cases: [Options, number][] = [
      [{ hang: "ls-tree" }, CODEOWNERS_GIT_TIMEOUT_MS],
      [{ hang: "cat-file" }, CODEOWNERS_GIT_TIMEOUT_MS],
      // With less time left, each of the two reads gets a quarter of it.
      [{ hang: "ls-tree", deadlineMs: 8_000 }, 2_000],
      [{ hang: "cat-file", deadlineMs: 8_000 }, 2_000],
    ];
    for (const [options, limit] of cases) {
      const label = JSON.stringify(options);
      const r = await ownersRun({ ...options, inputs: on });
      expect(r.limits, label).toEqual([limit]);
      expect(r.report?.meta?.upload?.status, label).toBe("ok");
      expect(Object.hasOwn(r.meta ?? {}, "codeowners"), label).toBe(false);
      expect(r.h.failed, label).toEqual([]);
      expect(ownersLines(r), label).toEqual([
        expect.stringContaining(`timed out after ${limit / 1000} s), so the upload carries no rules`),
      ]);
    }
    expect(2 * CODEOWNERS_GIT_TIMEOUT_MS, "both reads leave most of the time").toBeLessThan(UPLOAD_DEADLINE_MS / 3);
  });

  it("sends a section with no rules for a file that has none", async () => {
    const r = await ownersRun({ inputs: { "upload-codeowners": "true" }, owners: "# nobody yet\n" });
    expect(r.meta?.codeowners).toEqual({ rules: [], droppedRules: 0, droppedLines: 0, droppedOwners: 0 });
  });

  it("never reads the file when nothing is uploaded: upload never, or no OIDC token", async () => {
    const never = await ownersRun({ inputs: { "upload-codeowners": "true", upload: "never" } });
    expect(never.asked).toEqual([]);
    expect(never.posts).toEqual([]);
    expect(ownersLines(never)).toEqual([CODEOWNERS_UPLOAD_NEVER_LINE]);

    const noToken = await ownersRun({ inputs: { "upload-codeowners": "true" }, token: false });
    expect(noToken.asked).toEqual([]);
    expect(noToken.posts).toEqual([]);
    expect(noToken.report?.meta?.upload?.status).toBe("skipped");
  });

  it("fails the step before anything is measured when the value is not a yes or a no", async () => {
    const r = await ownersRun({ inputs: { "upload-codeowners": "main" } });
    expect(r.h.failed).toEqual([expect.stringContaining("upload-codeowners must be true or false")]);
    expect(r.report).toBeUndefined();
    expect(r.h.gitCalls).toEqual([]);
  });
});

describe("isDefaultBranchPush", () => {
  it("compares the whole ref, for a default branch of any name", () => {
    const at = (ref: string, branch: string) =>
      isDefaultBranchPush({ ...PUSH, payload: { ref, repository: { default_branch: branch } } });
    expect(at("refs/heads/release/1.x", "release/1.x")).toBe(true);
    expect(at("refs/heads/Main", "main")).toBe(false);
    expect(isDefaultBranchPush({ ...PUSH, payload: {} })).toBe(false);
  });
});

describe("gatherUploadCodeowners", () => {
  it("gives no section and one fixed line when a step fails that should not", async () => {
    const infos: string[] = [];
    const deps = {
      git: async () => `100644 blob ${OWNERS_OID} 4\tCODEOWNERS\0`,
      gitBatch: async () => Buffer.from(`${OWNERS_OID} blob 4\n* @a\n`),
      info: (line: string) => {
        if (line.includes("carries 1 ")) throw new Error("zanzibar");
        infos.push(line);
      },
    };
    expect(await gatherUploadCodeowners(deps, PUSHED, CODEOWNERS_GIT_TIMEOUT_MS)).toBeUndefined();
    expect(infos).toEqual([
      "pharn-guard: the CODEOWNERS file could not be used (internal), so the upload carries no rules",
    ]);
  });
});
