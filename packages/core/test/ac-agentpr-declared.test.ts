import { describe, expect, it } from "vitest";
import { detectAgentPr } from "../src/agents.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// CORE-811. A caller declaration is exclusive: it does not invent labels, logins or an incomplete reason.

const STUB = { author: null, labels: [] as string[], commits: [] as [] };

describe("a caller-declared agent pull request", () => {
  it("counts as an agent PR by caller-declared evidence alone, and does not when the facts name no pull request", () => {
    expect(detectAgentPr({ declaredByCaller: true, pr: STUB })).toEqual({
      isAgentPr: true,
      agentHint: null,
      evidence: ["caller-declared"],
      incomplete: null,
      coAuthors: [],
    });
    const none = detectAgentPr({ declaredByCaller: true, pr: null });
    expect(none.isAgentPr).toBe(false);
    expect(none.evidence).toEqual([]);
    expect(none.incomplete).toBeNull();
  });

  it("check() with the declaration reports P11 and names the evidence as a declaration by the caller", async () => {
    const { check } = await import("./text-coverage.js");
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -2,0 +3 @@",
      "+x",
      "",
    ].join("\n");
    const report = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: diff },
      repoRoot: "/home/runner/work/demo/demo",
      threshold: null,
      repoFiles: ["AGENTS.md", "src/a.ts"],
      policy: {
        source: "file",
        version: null,
        path: "policy/org.json",
        document: { version: 1, agents: { protected_paths: ["src/**"] } },
      },
      agentPrFacts: { declaredByCaller: true, pr: STUB },
    });
    expectValidReport(report);
    expect((report.policy?.violations ?? []).filter((v) => v.id === "P11").map((v) => v.path)).toEqual(["src/a.ts"]);
    const text = report.messages.find((m) => m.code === "POLICY_P11")?.text ?? "";
    expect(text.endsWith(" It counts as an agent PR by: a declaration by the caller."), text).toBe(true);
    expect(text).not.toContain("could not read");
  });
});
