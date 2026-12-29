import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/index.js";
import type { ResolveInputsResult } from "../src/inputs.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { expectValidReport } from "./schema.js";

// ti11-total-path-filter, AC-5. resolveInputs(), applyPolicy() and check() are loaded inside the test bodies: the tests
// are written before TI11 judges a pull request path filter, so nothing the build adds may run while this file loads.
// The case is AC-1's first diff (both copies of the workflow in full, `paths-ignore: ['**']` added under
// `pull_request:`); nothing the pull request carries may lower its block.

const REPO_ROOT = "/home/runner/work/demo/demo";
const CI = ".github/workflows/ci.yml";
const CONFIG = ".pharn/ci.yml";
const PASSING_LCOV = "SF:src/cart.ts\nDA:1,1\nend_of_record\n";
const TEXT = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

const BASE = [
  "name: CI",
  "on:",
  "  pull_request:",
  "jobs:",
  "  unit-xyz:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - run: pnpm test",
];
const ADDED = "    paths-ignore: ['**']";
const HEAD = [...BASE.slice(0, 3), ADDED, ...BASE.slice(3)];
const WORKFLOW_DIFF = [
  `diff --git a/${CI} b/${CI}`,
  "index 1111111..2222222 100644",
  `--- a/${CI}`,
  `+++ b/${CI}`,
  "@@ -3,0 +4,1 @@",
  `+${ADDED}`,
];
const CONFIG_DIFF = [
  `diff --git a/${CONFIG} b/${CONFIG}`,
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  `+++ b/${CONFIG}`,
  "@@ -0,0 +1,2 @@",
  "+test_integrity:",
  "+  mode: warn",
];

const text = (lines: readonly string[]) => `${lines.join("\n")}\n`;

const CASE: Pick<CheckInput, "repoFiles" | "testSources"> = {
  repoFiles: [CI, "src/cart.ts"],
  testSources: {
    base: { files: [{ path: CI, text: text(BASE) }], dropped: [] },
    head: { files: [{ path: CI, text: text(HEAD) }], dropped: [] },
  },
};

// The signal ids are keys of a record, so the cast says it is a policy document.
const filePolicy: ResolvedPolicy = {
  source: "file",
  path: ".pharn/policy.json",
  document: { version: 1, test_integrity: { signals: { TI11: "warn" } } } as PolicyDocument,
};

const ti11 = (report: Report) => report.testIntegrity.signals.filter((s) => String(s.id) === "TI11");

describe("TI11: nothing the pull request carries lowers a total path filter's block", () => {
  it("AC-5: with the input block, a .pharn/ci.yml in the diff setting mode warn, and separately a file: policy setting TI11 to warn, the TI11 signal stays block and the verdict fails", async () => {
    const { check } = await import("./text-coverage.js");
    const configured = check({
      version: "0.1.0",
      coverage: { text: PASSING_LCOV, format: "lcov" },
      diff: { text: `${[...WORKFLOW_DIFF, ...CONFIG_DIFF].join("\n")}\n` },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: [CONFIG, CI, "src/cart.ts"],
      testSources: CASE.testSources,
      testIntegrityMode: { input: "block", config: "warn" },
    });
    expectValidReport(configured);
    expect(
      ti11(configured).map((s) => s.severity),
      "ci.yml warn: severity",
    ).toEqual(["block"]);
    expect(configured.verdict, "ci.yml warn: verdict").toBe("fail");

    const { resolveInputs } = await import("../src/inputs.js");
    const { applyPolicy } = await import("../src/policy/apply.js");
    const raw = { coverageFile: "coverage/lcov.info", testIntegrity: "block" };
    const resolved = resolveInputs({}, raw, TEXT);
    expect(resolved.ok).toBe(true);
    const application = applyPolicy(
      { resolved: (resolved as Extract<ResolveInputsResult, { ok: true }>).inputs },
      filePolicy,
    );
    const policed = check({
      version: "0.1.0",
      coverage: { text: PASSING_LCOV, format: "lcov" },
      diff: { text: `${WORKFLOW_DIFF.join("\n")}\n` },
      repoRoot: REPO_ROOT,
      threshold: 80,
      ...CASE,
      ...(application.inputs.testIntegrityMode === undefined
        ? {}
        : { testIntegrityMode: application.inputs.testIntegrityMode }),
      policy: filePolicy,
      policyIgnored: application.ignored,
      signalOverrides: application.signalOverrides,
    });
    expectValidReport(policed);
    expect(
      ti11(policed).map((s) => s.severity),
      "file policy warn: severity",
    ).toEqual(["block"]);
    expect(policed.verdict, "file policy warn: verdict").toBe("fail");
  });
});
