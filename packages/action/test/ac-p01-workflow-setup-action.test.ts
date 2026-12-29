import type { Report } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { harness, PR_CONTEXT } from "./harness.js";

// CORE-1251. The workflow requires agent setup and expects gemini and cursor; the policy file requires setup and expects
// cursor. P01 of a policy file always blocks, so it speaks for what both ask for, and the workflow's own message names only
// the tool the policy does not expect. run() is loaded inside the test body, against the in-memory harness.

const SOURCES = ["README.md", "src/math.ts", "src/new.ts", "src/utils/new-name.ts"];
const FOUND = "No agent setup files (CLAUDE.md, AGENTS.md, .cursor/rules, ...) were found";
const SETUP_CODES = new Set(["NO_AGENT_SETUP_FILES", "AGENT_SETUP_EXPECTED_MISSING"]);

async function policyRun(lsFiles: string[]) {
  const { run } = await import("../src/run.js");
  const context = { ...PR_CONTEXT, payload: { ...PR_CONTEXT.payload, repository: { full_name: "acme/widgets" } } };
  const h = harness({
    policyFile: { version: 1, setup: { require: true, expect: ["cursor"] } },
    inputs: {
      "require-agent-setup": "true",
      "expect-agent-setup": "gemini\ncursor",
    },
    context: context as never,
    lsFiles,
  });
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  expect(text, "the Action wrote a report").toBeDefined();
  const report = JSON.parse(text as string) as Report;
  expectValidReport(report);
  return { h, report };
}

const setupMessages = (report: Report) =>
  report.messages
    .filter((m) => SETUP_CODES.has(m.code))
    .map(({ fix: _fix, ...message }) => message as Record<string, unknown>);
const expectedTools = [
  {
    level: "error",
    code: "AGENT_SETUP_EXPECTED_MISSING",
    text: "No agent setup file configures the expected tool: gemini.",
  },
  {
    level: "error",
    code: "AGENT_SETUP_EXPECTED_MISSING",
    text: "No agent setup file configures the tool the org policy expects: cursor.",
    rule: "P01",
  },
];

describe("the workflow and a policy file both require agent setup (CORE-1251)", () => {
  it("an empty inventory: one error for the requirement both have, one for each tool that is missing", async () => {
    const { h, report } = await policyRun(SOURCES);
    expect((report.policy?.violations ?? []).map((v) => `${v.id} ${v.severity} ${v.detail}`)).toEqual([
      "P01 block no agent setup files found",
      "P01 block no setup file for cursor",
    ]);
    expect(report.agentSetup.missing).toEqual(["cursor", "gemini"]);
    expect(setupMessages(report)).toEqual([
      {
        level: "error",
        code: "NO_AGENT_SETUP_FILES",
        text: `${FOUND}, and agent setup is required by the org policy.`,
        rule: "P01",
      },
      ...expectedTools,
    ]);
    expect(report.verdict).toBe("fail");
    expect(h.failed).toHaveLength(1);
  });

  it("with only CLAUDE.md the missing gemini and cursor the workflow expects fail the run", async () => {
    const { h, report } = await policyRun(["CLAUDE.md", ...SOURCES]);
    expect(report.agentSetup.missing).toEqual(["cursor", "gemini"]);
    expect(setupMessages(report)).toEqual(expectedTools);
    expect(report.verdict).toBe("fail");
    expect(h.failed).toHaveLength(1);
  });
});
