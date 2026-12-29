import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { fixture, harness, WORKSPACE } from "./harness.js";

// Flaky tests (A6) in the Action: the junit-paths input. The in-memory harness gets a directory listing
// built from its files, so the JUnit globs walk it.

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

/** A directory listing of the harness's files: each workspace path's directories and files, symbolic links as named. */
function listDirOf(files: Record<string, string>, symlinks: string[] = []) {
  return async (dir: string) => {
    const prefix = `${dir.replace(/\/$/, "")}/`;
    const entries = new Map<string, "file" | "directory" | "symlink">();
    for (const path of [...Object.keys(files), ...symlinks]) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      const name = slash === -1 ? rest : rest.slice(0, slash);
      entries.set(name, slash !== -1 ? "directory" : symlinks.includes(path) ? "symlink" : "file");
    }
    return entries.size === 0 ? null : [...entries].map(([name, kind]) => ({ name, kind }));
  };
}

async function actionRun(options: {
  inputs: Record<string, string>;
  files?: Record<string, string>;
  symlinks?: string[];
}) {
  const { run } = await import("../src/run.js");
  const h = harness({
    inputs: options.inputs,
    files: options.files ?? {},
    context: META_CONTEXT as never,
  });
  h.deps.api = {
    ...h.deps.api,
    listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
  } as typeof h.deps.api;
  const allFiles = { [`${WORKSPACE}/coverage/lcov.info`]: fixture("golden/coverage.info"), ...options.files };
  h.deps.listDir = listDirOf(allFiles, options.symlinks) as typeof h.deps.listDir;
  const returned = await run(h.deps);
  const written = h.written[h.outputs["report-path"] ?? ""];
  if (written === undefined) throw new Error(`no report was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(written) as Report;
  expectValidReport(report);
  return { h, report, returned };
}

const FAILING = { [`${WORKSPACE}/reports/junit/api.xml`]: fixture("junit/failing.xml") };

describe("action: JUnit results", { timeout: 120_000 }, () => {
  it("reads the junit-paths glob, fills flaky and the Flaky section, and never fails for a failed test", async () => {
    const { h, report } = await actionRun({ inputs: { "junit-paths": "reports/**/*.xml" }, files: FAILING });
    expect(report.flaky).toEqual({
      uploaded: false,
      testCount: 3,
      failed: 2,
      quarantined: [],
      quarantinedFailures: 0,
      unquarantinedFailures: 2,
      unquarantined: ["api.orders::cancels an order", "api.users::creates a user"],
    });
    expect(h.failed).toEqual([]);
    expect(h.infos).toContain("pharn-guard: read 1 JUnit XML file(s) with 3 test case(s)");
    expect(h.summary[0]).toContain("### 🧫 Flaky\n\n3 tests · 2 failed\n");
  });

  it("adds nothing without junit-paths", async () => {
    const { report, h } = await actionRun({ inputs: {}, files: FAILING });
    expect(report.flaky).toBeUndefined();
    expect(report.messages.some((m) => m.code.startsWith("JUNIT_"))).toBe(false);
    expect(h.infos.some((line) => line.includes("JUnit"))).toBe(false);
  });

  it("warns JUNIT_NOT_FOUND when nothing matched, and never reads through a symbolic link", async () => {
    const { report } = await actionRun({
      inputs: { "junit-paths": "reports/linked.xml" },
      files: {},
      symlinks: [`${WORKSPACE}/reports/linked.xml`],
    });
    expect(report.messages.filter((m) => m.code.startsWith("JUNIT_")).map((m) => [m.level, m.code])).toEqual([
      ["warn", "JUNIT_NOT_FOUND"],
    ]);
    expect(report.flaky).toBeUndefined();
  });

  it("refuses a pattern outside the workspace before anything is read", async () => {
    const { run } = await import("../src/run.js");
    for (const pattern of ["../other/*.xml", "/etc/junit.xml"]) {
      const h = harness({ inputs: { "junit-paths": pattern, policy: "never" } });
      await run(h.deps);
      expect(h.failed).toHaveLength(1);
      expect(h.failed[0]).toContain('junit-paths "');
      expect(h.outputs["report-path"]).toBeUndefined();
    }
  });
});
