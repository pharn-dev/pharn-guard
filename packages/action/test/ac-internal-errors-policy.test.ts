import { describe, expect, it, vi } from "vitest";
import { harness, PR_CONTEXT, WORKSPACE } from "./harness.js";

// run() is loaded inside the test body: the AC test is written before the build removes the policy validator's
// catch-all, so nothing the build changes may run while the file loads. The Action runs against the in-memory harness
// with a valid policy file. The fault is injected into a helper the policy validator's
// walk calls (policy/grammar.ts codePointLength): while armed, the mock throws one TypeError.

const fault = vi.hoisted(() => ({
  armed: false,
  calls: 0,
  error: new TypeError("AC-3 injected fault in the policy validator"),
}));

vi.mock("../../core/src/policy/grammar.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../core/src/policy/grammar.ts")>();
  return {
    ...real,
    codePointLength: (...args: Parameters<typeof real.codePointLength>) => {
      if (fault.armed) {
        fault.calls++;
        throw fault.error;
      }
      return real.codePointLength(...args);
    },
  };
});

const REPO = "acme/widgets";

/** A change adding two covered lines to src/a.ts. */
const CHANGE = {
  diff: [
    "diff --git a/src/a.ts b/src/a.ts",
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/src/a.ts",
    "@@ -0,0 +1,2 @@",
    "+export const a = 1;",
    "+export const b = 2;",
    "",
  ].join("\n"),
  files: ["AGENTS.md", "src/a.ts"],
  coverage: "TN:\nSF:src/a.ts\nDA:1,1\nDA:2,1\nend_of_record\n",
};

describe("the Action: an exception from our own policy validator", () => {
  it("AC-3: a fault in the policy validator on a valid policy file fails the step with a pharn-guard: message, and no report, summary or comment is written", async () => {
    const { run } = await import("../src/run.js");
    const h = harness({
      inputs: { threshold: "80" },
      policyFile: { version: 1, agents: { labels: ["agent"] } },
      files: { [`${WORKSPACE}/coverage/lcov.info`]: CHANGE.coverage },
      context: { ...PR_CONTEXT, payload: { ...PR_CONTEXT.payload, repository: { full_name: REPO } } } as never,
      lsFiles: CHANGE.files,
    });
    const git = h.deps.git;
    h.deps.git = async (args) => (args[0] === "diff" ? CHANGE.diff : git(args));
    h.deps.api = { ...h.deps.api, compareDiff: async () => CHANGE.diff };
    let result: unknown;
    fault.armed = true;
    fault.calls = 0;
    try {
      result = await run(h.deps);
    } finally {
      fault.armed = false;
    }

    expect(fault.calls, "the injected fault was reached through the Action's policy file").toBeGreaterThan(0);
    expect(h.failed, "the step failed once").toHaveLength(1);
    expect(h.failed[0], "with a pharn-guard: message").toMatch(/^pharn-guard: /);
    expect(h.failed[0], "naming the validator's own error").toContain(fault.error.message);
    expect(result, "run() returned no report").toBeUndefined();
    expect(
      Object.keys(h.written).filter((path) => path.endsWith("report.json")),
      "no report.json was written",
    ).toEqual([]);
    expect(h.summary, "no job summary was written").toEqual([]);
    expect(h.posted, "no comment was created or updated").toEqual([]);
    expect(h.apiCalls.filter((c) => c.startsWith("create") || c.startsWith("update"))).toEqual([]);
  }, 60_000);
});
