import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness, PR_CONTEXT } from "./harness.js";

// run() and the fixtures under fixtures/accept-label/ are loaded inside the test body. The run
// uses a real temporary workspace (the file: policy reader lstats each path segment) and the fake GitHub API of the
// accept-label tests: the PR author is a bot, the PR carries the label org/ok, and its issue events show that label
// applied by a user who is not the author, so today's accept-label rules honour org/ok when the step looks for it.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const acceptFixture = (name: string) => read(`fixtures/accept-label/${name}`);

const APP_LABEL = "org/ok";
const INPUT_LABEL = "team/ok";
const GOLDEN_ROOT = "/home/runner/work/demo/demo";

async function realReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

const EVENTS = [
  {
    id: 2001,
    event: "labeled",
    actor: { login: "Reviewer-1", type: "User" },
    label: { name: APP_LABEL, color: "0e8a16" },
    created_at: "2026-10-20T10:00:00Z",
  },
];

async function labelRun(dir: string, policy: string, label = INPUT_LABEL) {
  const { run } = await import("../src/run.js");
  const diff = acceptFixture("block.diff");
  const context = { ...PR_CONTEXT, payload: { ...PR_CONTEXT.payload, repository: { full_name: "acme/widgets" } } };
  const h = harness({
    inputs: { policy, "test-integrity": "block", "accept-label": label },
    lsFiles: acceptFixture("files.txt").trim().split("\n"),
    context: context as never,
  });
  const git = h.deps.git;
  h.deps.git = async (args) => (args[0] === "diff" ? diff : git(args));
  h.deps.api = {
    ...h.deps.api,
    async compareDiff() {
      return diff;
    },
    async getPullRequestSignoff() {
      return {
        author: { login: "claude[bot]", type: "Bot" },
        labels: [{ name: APP_LABEL, color: "0e8a16" }],
        commits: undefined,
      };
    },
    async listIssueEvents(_issue: number, page: number) {
      return { events: page === 1 ? EVENTS : [], hasNext: false };
    },
  };
  Object.assign(h.deps, { workspace: dir, readFile: realReadFile });
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  if (text === undefined) throw new Error(`${policy}: no report was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return { h, report };
}

const blocks = (report: Report) => report.testIntegrity.signals.filter((s) => s.severity === "block");

it("AC-23: a policy file's accept_label never replaces the accept-label input and is recorded", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-policy3-label-")));
  try {
    mkdirSync(join(dir, "coverage"), { recursive: true });
    writeFileSync(join(dir, "coverage/lcov.info"), read("fixtures/golden/coverage.info").replaceAll(GOLDEN_ROOT, dir));
    mkdirSync(join(dir, "policy"), { recursive: true });
    writeFileSync(
      join(dir, "policy/org.json"),
      JSON.stringify({ version: 1, test_integrity: { accept_label: APP_LABEL } }),
    );

    // Controls: with no policy the step looks for team/ok, which the PR does not carry, and the blocks stay; the label
    // the PR carries lifts them when the input names it.
    const never = await labelRun(dir, "never");
    expect(blocks(never.report).length).toBeGreaterThan(0);
    expect(never.report.testIntegrity.accepted ?? null).toBeNull();
    const named = await labelRun(dir, "never", APP_LABEL);
    expect(named.report.testIntegrity.accepted).toEqual({ label: APP_LABEL, by: "Reviewer-1" });

    const fileRun = await labelRun(dir, "file:policy/org.json");
    expect(fileRun.report.testIntegrity.accepted ?? null).toBeNull();
    expect(fileRun.report.testIntegrity.acceptLabel).toBe(INPUT_LABEL);
    expect(blocks(fileRun.report)).toEqual(blocks(never.report));
    const ignored = fileRun.report.messages.filter((m) => m.code === "POLICY_OVERRIDE_IGNORED");
    expect(ignored).toHaveLength(1);
    // CORE-123: the setting and no layer (it was "test_integrity.accept_label (policy-file)").
    expect(ignored[0]?.text).toContain("applies: test_integrity.accept_label.");
    expect(ignored[0]?.text).not.toContain(APP_LABEL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
