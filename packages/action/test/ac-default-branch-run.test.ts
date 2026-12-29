import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import type { ActionContext, GitHubApi } from "../src/run.js";
import { harness } from "./harness.js";

// CORE-463 (L1.2): the contract of a run on the default branch, a `push` event, as a whole. run() is loaded inside each
// test body, like the other AC tests. The Action runs against the in-memory harness (a local git diff of the golden
// fixtures) with comments on, a GitHub API that records every call and answers none, and a fetch that records every
// request. No network. Decisions (CORE-462): a `fail` verdict fails the step on push too (D1); a push with no previous
// commit reports DIFF_UNAVAILABLE in a whole, valid report (D3).

const BEFORE = "a".repeat(40);
const PUSHED = "c".repeat(40);

const PUSH: ActionContext = {
  eventName: "push",
  sha: PUSHED,
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  actor: "octocat",
  payload: { repository: { full_name: "acme/widgets", id: 42 }, before: BEFORE },
};
/** The first push of a branch, or a force push GitHub reports with a zero `before`. */
const FIRST_PUSH: ActionContext = { ...PUSH, payload: { ...PUSH.payload, before: "0".repeat(40) } };

/** A GitHub API whose every call is recorded by name and rejects: a push run has no pull request to read or comment on. */
function recordingApi(calls: string[]): GitHubApi {
  return new Proxy({} as GitHubApi, {
    get: (_target, name) =>
      typeof name !== "string" || name === "then"
        ? undefined
        : async () => {
            calls.push(name);
            throw new Error(`no GitHub API call is expected on push (${name})`);
          },
  });
}

async function pushRun(options: { context?: ActionContext; inputs?: Record<string, string> } = {}) {
  const { run } = await import("../src/run.js");
  const h = harness({
    context: options.context ?? PUSH,
    inputs: { threshold: "50", comment: "true", ...options.inputs },
  });
  const apiCalls: string[] = [];
  h.deps.api = recordingApi(apiCalls);
  const requests: string[] = [];
  h.deps.fetch = async (url) => {
    requests.push(url);
    throw new TypeError("fetch failed");
  };
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  if (text === undefined) throw new Error(`no report.json was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return { h, report, apiCalls, requests };
}

const codes = (report: Report) => report.messages.map((m) => `${m.level} ${m.code}`);

// The first test of a file loads run() cold, which can take seconds on a loaded host.
describe("a run on the default branch (push)", { timeout: 120_000 }, () => {
  it("AC-1: a push run records meta.event push, prNumber null, the pushed commit as headSha and before as baseSha, and diffs against before", async () => {
    const { h, report } = await pushRun();
    expect(report.meta).toMatchObject({ event: "push", prNumber: null, headSha: PUSHED, baseSha: BEFORE });
    expect(h.gitCalls.find((a) => a[0] === "diff")?.at(-1)).toBe(`${BEFORE}...HEAD`);
    expect(report.verdict).toBe("pass");
    expect(h.failed).toEqual([]);
  });

  it("AC-2: a push run sends no request", async () => {
    const { report, requests } = await pushRun();
    expect(requests).toEqual([]);
    expect(report.meta?.upload).toEqual({ status: "skipped" });
  });

  it("AC-3: a push run with comments on makes no GitHub API call: no comment, no accept-label read, no commits list", async () => {
    const { h, apiCalls } = await pushRun({ inputs: { "test-integrity": "block" } });
    expect(apiCalls).toEqual([]);
    expect(h.posted).toEqual([]);
    expect(h.summary).toHaveLength(1);
  });

  it("AC-4: a push run whose verdict is fail fails the step with the default fail-on-verdict", async () => {
    const { h, report } = await pushRun({ inputs: { threshold: "100" } });
    expect(report.verdict).toBe("fail");
    expect(codes(report)).toContain("error DIFF_COVERAGE_BELOW_THRESHOLD");
    expect(h.outputs.verdict).toBe("fail");
    expect(h.failed).toHaveLength(1);
    expect(h.failed[0]).toMatch(/^pharn-guard: /);
  });

  it("AC-5: with fail-on-verdict false, what the documented expression gives on push, the same fail report does not fail the step", async () => {
    const failing = await pushRun({ inputs: { threshold: "100" } });
    const reporting = await pushRun({ inputs: { threshold: "100", "fail-on-verdict": "false" } });
    expect(reporting.report).toEqual(failing.report);
    expect(reporting.h.outputs.verdict).toBe("fail");
    expect(reporting.h.failed).toEqual([]);
  });

  it("AC-6: a push with no previous commit reports DIFF_UNAVAILABLE with meta.baseSha null, and fails the step with a threshold", async () => {
    const { h, report, apiCalls } = await pushRun({ context: FIRST_PUSH });
    expect(report.meta).toMatchObject({ event: "push", prNumber: null, headSha: PUSHED, baseSha: null });
    expect(codes(report)).toContain("error DIFF_UNAVAILABLE");
    expect(report.verdict).toBe("fail");
    expect(h.failed).toHaveLength(1);
    expect(h.gitCalls.filter((a) => a[0] === "diff")).toEqual([]);
    expect(apiCalls).toEqual([]);
  });
});
