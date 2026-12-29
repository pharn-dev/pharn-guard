import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";

// E3 item 22 (policy rules), AC-13. check() is loaded inside the test body: the AC test is written before the build
// adds the rules, so nothing the build adds may run while this file loads. The golden inputs are passed as
// packages/core/test/golden.test.ts passes them, and the reports are compared byte for byte with the committed
// golden, never through a file snapshot.

const ROOT = new URL("../../../", import.meta.url);
const REPO_ROOT = "/home/runner/work/demo/demo";
const asFile = (report: unknown) => `${JSON.stringify(report, null, 2)}\n`;

describe("reports without a policy in force", { timeout: 60_000 }, () => {
  it("AC-13: no policy and a source-none policy write no policy key and match the golden byte for byte; a policy file writes one", async () => {
    const { check } = await import("./text-coverage.js");
    const golden = readFileSync(new URL("fixtures/golden/report.json", ROOT), "utf8");
    const inputs: TextCheckInput = {
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: fixture("golden/pr.diff") },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: fixture("golden/files.txt").trim().split("\n"),
    };

    const plain = check(inputs);
    expectValidReport(plain);
    expect("policy" in plain).toBe(false);
    expect(asFile(plain)).toBe(golden);

    const none = check({ ...inputs, policy: { source: "none", document: null } });
    expectValidReport(none);
    expect("policy" in none).toBe(false);
    expect(asFile(none)).toBe(golden);

    const file = check({ ...inputs, policy: { source: "file", path: "policy/org.json", document: { version: 1 } } });
    expectValidReport(file);
    expect("policy" in file).toBe(true);
  });

  it("a policy file's policy.rules.P10 is valid and changes nothing (CORE-1927)", async () => {
    const { check } = await import("./text-coverage.js");
    const { validatePolicy } = await import("../src/policy/validate.js");
    const run = (document: PolicyDocument) =>
      check({
        version: "0.1.0",
        coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
        diff: { text: fixture("golden/pr.diff") },
        repoRoot: REPO_ROOT,
        threshold: 80,
        repoFiles: fixture("golden/files.txt").trim().split("\n"),
        policy: { source: "file", path: "policy/org.json", document },
      });
    for (const P10 of ["block", "warn", "off"] as const) {
      const document: PolicyDocument = { version: 1, policy: { rules: { P10 } } };
      expect(validatePolicy(document)).toEqual({ ok: true, policy: document });
      expect(run(document), P10).toEqual(run({ version: 1 }));
    }
  });
});
