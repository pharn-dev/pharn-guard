import { readFileSync } from "node:fs";
import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness, PR_CONTEXT, WORKSPACE } from "./harness.js";

// run() and the fixtures under fixtures/policy-precedence/root-pkg/ are loaded inside the test body. The root-pkg fixture
// holds the case the test describes: a change under pkg/ and coverage paths relative to pkg.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

async function orderedRun(files: Record<string, string>, policyFile?: unknown) {
  const { run } = await import("../src/run.js");
  const dir = "fixtures/policy-precedence/root-pkg";
  const diff = read(`${dir}/pr.diff`);
  const context = { ...PR_CONTEXT, payload: { ...PR_CONTEXT.payload, repository: { full_name: "acme/widgets" } } };
  const workspaceFiles: Record<string, string> = { [`${WORKSPACE}/coverage/lcov.info`]: read(`${dir}/coverage.info`) };
  for (const [path, text] of Object.entries(files)) workspaceFiles[`${WORKSPACE}/${path}`] = text;
  const h = harness({
    inputs: { threshold: "80" },
    ...(policyFile === undefined ? {} : { policyFile }),
    files: workspaceFiles,
    lsFiles: read(`${dir}/files.txt`).trim().split("\n"),
    context: context as never,
  });
  const git = h.deps.git;
  h.deps.git = async (args) => (args[0] === "diff" ? diff : git(args));
  h.deps.api = { ...h.deps.api, compareDiff: async () => diff };
  const reads: string[] = [];
  const { readFile } = h.deps;
  h.deps.readFile = async (path) => {
    reads.push(path);
    return readFile(path);
  };
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  return { h, report: text === undefined ? undefined : (JSON.parse(text) as Report), reads };
}

describe("the policy file is read after the config", () => {
  it("AC-27: a policy file's coverage.root never applies to the coverage paths; a .pharn/ci.yml that does not parse fails the step before the policy file is read", async () => {
    const dir = "fixtures/policy-precedence/root-pkg";
    expect(read(`${dir}/pr.diff`)).toContain("+++ b/pkg/src/a.ts");
    expect(read(`${dir}/files.txt`).split("\n")).toContain("pkg/src/a.ts");
    expect(read(`${dir}/coverage.info`)).toContain("SF:src/a.ts");

    const policy = { version: 1, coverage: { root: "pkg" } };
    const unmatched = (report: Report) => report.messages.filter((m) => m.code === "COVERAGE_PATHS_UNMATCHED");

    // Without the policy the pkg-relative coverage paths match no tracked file; with it the same, and the root is named.
    const never = await orderedRun({});
    expect(unmatched(never.report as Report)).toHaveLength(1);
    const applied = await orderedRun({}, policy);
    expect(applied.reads).toContain(`${WORKSPACE}/policy.json`);
    const report = applied.report as Report;
    expectValidReport(report);
    expect(unmatched(report)).toHaveLength(1);
    expect(report.messages.find((m) => m.code === "POLICY_OVERRIDE_IGNORED")?.text).toContain("coverage.root");

    const broken = await orderedRun({ ".pharn/ci.yml": "coverage:\n\tthreshold: 90\n" }, policy);
    expect(broken.h.failed).toHaveLength(1);
    expect(broken.h.failed[0]).toContain(".pharn/ci.yml");
    expect(broken.reads).not.toContain(`${WORKSPACE}/policy.json`);
  });
});
