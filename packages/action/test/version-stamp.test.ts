import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness } from "./harness.js";

// One version stamp (CORE-146): the root package.json is the one source of the version. scripts/bundle.mjs and
// vitest.config.ts define it for packages/core/src/version.ts, which holds no literal. A whole Action run
// (an in-memory harness) must report that one string in report.json `tool.version`. run() is loaded inside the test body.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

const CONTEXT = {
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

describe("one version stamp", { timeout: 60_000 }, () => {
  it("packages/core/src/version.ts holds no version literal", () => {
    expect(read("packages/core/src/version.ts")).not.toMatch(/\d+\.\d+\.\d+/);
  });

  it("report.json tool.version carries the root package.json version", async () => {
    const version: string = JSON.parse(read("package.json")).version;
    expect(version, "control: the root package.json has an X.Y.Z version").toMatch(/^\d+\.\d+\.\d+$/);

    const { run } = await import("../src/run.js");
    const h = harness({ inputs: { threshold: "50" }, context: CONTEXT as never });
    h.deps.api = {
      ...h.deps.api,
      listPullRequestCommits: async () => ({ commits: [], hasNext: false }),
    } as typeof h.deps.api;
    await run(h.deps);

    const text = h.written[h.outputs["report-path"] ?? ""];
    if (text === undefined) throw new Error(`no report.json was written; failed: ${JSON.stringify(h.failed)}`);
    const report = JSON.parse(text) as { tool: { version: string } };
    expectValidReport(report);
    expect(report.tool.version, "report.json tool.version").toBe(version);
  });
});
