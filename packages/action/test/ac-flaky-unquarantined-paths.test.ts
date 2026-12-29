import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { fixture, harness, WORKSPACE } from "./harness.js";

// flaky-unquarantined-failures (CORE-419), AC-3: fixtures/junit/failing.xml holds two failed tests. The CLI (`check --junit`,
// real Node deps over a temporary git repository) and the Action (`junit-paths`) each write flaky.unquarantined with both
// ids and name them in the Flaky section.

const FAILED = ["api.orders::cancels an order", "api.users::creates a user"];
const BLOCK = [
  "<details><summary>2 failed tests</summary>",
  "",
  ...FAILED.map((id) => `- \`${id}\``),
  "",
  "</details>",
].join("\n");

/** The report's flaky.unquarantined, read without assuming the key is declared on the report's type. */
function unquarantinedOf(report: Report): unknown {
  const flaky: { testCount: number; unquarantined?: unknown } | undefined = report.flaky;
  return flaky?.unquarantined;
}

/** The text of the Flaky section: from its heading up to the next heading or the end. */
function flakySection(md: string): string {
  const start = md.indexOf("### 🧫 Flaky");
  expect(start, "the markdown has a Flaky section").toBeGreaterThanOrEqual(0);
  const next = md.indexOf("\n### ", start + 1);
  return md.slice(start, next === -1 ? md.length : next);
}

// --- The CLI, with its real Node deps over a temporary git repository ---

let dir: string;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-flaky-unq-")));
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/index.ts"), "export const a = 1;\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "base");
  sh("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/index.ts"), "export const a = 1;\nexport const b = 2;\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "add b");
  mkdirSync(join(dir, "coverage"));
  writeFileSync(join(dir, "coverage/lcov.info"), `SF:${dir}/src/index.ts\nDA:1,1\nDA:2,1\nend_of_record\n`);
  mkdirSync(join(dir, "reports"));
  writeFileSync(join(dir, "reports/api.xml"), fixture("junit/failing.xml"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function cli(format: "json" | "md"): Promise<string> {
  const { main } = await import("../../cli/src/main.js");
  const { nodeDeps } = await import("../../cli/src/nodeDeps.js");
  const deps = nodeDeps(dir);
  let out = "";
  let err = "";
  deps.stdout = (text) => {
    out += text;
  };
  deps.stderr = (text) => {
    err += text;
  };
  const argv = ["check", "--base", "main", "--coverage", "coverage/lcov.info", "--junit", "reports/*.xml"];
  const code = await main([...argv, "--format", format], deps as never);
  expect(code, err).not.toBe(2);
  return out;
}

// --- The Action, in the in-memory harness (the junit-action.test.ts pattern) ---

const META_CONTEXT = {
  eventName: "pull_request",
  sha: "merge000",
  workflow: "ci",
  job: "check",
  runId: 9,
  runAttempt: 1,
  actor: "octocat",
  payload: {
    repository: { full_name: "acme/widgets", id: 42 },
    pull_request: { number: 7, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } },
  },
};

/** A directory listing of the harness's files: each workspace path's directories and files. */
function listDirOf(files: Record<string, string>) {
  return async (path: string) => {
    const prefix = `${path.replace(/\/$/, "")}/`;
    const entries = new Map<string, "file" | "directory">();
    for (const file of Object.keys(files)) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      const slash = rest.indexOf("/");
      entries.set(slash === -1 ? rest : rest.slice(0, slash), slash === -1 ? "file" : "directory");
    }
    return entries.size === 0 ? null : [...entries].map(([name, kind]) => ({ name, kind }));
  };
}

describe("flaky.unquarantined through the CLI and the Action", { timeout: 120_000 }, () => {
  it("AC-3: the CLI's report and markdown, and the Action's report and job summary, hold both failed tests", async () => {
    const cliReport = JSON.parse(await cli("json")) as Report;
    expectValidReport(cliReport);
    expect(unquarantinedOf(cliReport)).toEqual(FAILED);
    expect(flakySection(await cli("md"))).toContain(BLOCK);

    const { run } = await import("../src/run.js");
    const files = { [`${WORKSPACE}/reports/junit/api.xml`]: fixture("junit/failing.xml") };
    const h = harness({ inputs: { "junit-paths": "reports/**/*.xml" }, files, context: META_CONTEXT as never });
    h.deps.api = {
      ...h.deps.api,
      listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
    } as typeof h.deps.api;
    h.deps.listDir = listDirOf({ [`${WORKSPACE}/coverage/lcov.info`]: fixture("golden/coverage.info"), ...files });
    await run(h.deps);
    const written = h.written[h.outputs["report-path"] ?? ""];
    expect(written, `the Action wrote no report; failed: ${JSON.stringify(h.failed)}`).toBeDefined();
    const actionReport = JSON.parse(written as string) as Report;
    expectValidReport(actionReport);
    expect(unquarantinedOf(actionReport)).toEqual(FAILED);
    expect(flakySection(h.summary[0] ?? "")).toContain(BLOCK);
  });
});
