import { describe, expect, it } from "vitest";
import { checkTree, signalsOf, treeFixture } from "./tree-fixtures.js";

// CORE-1607: the test command keeps its text and what stands beside it changes. The command is followed to the step and job
// that run it now, whatever their ids and names, and what decides whether and how it runs is compared.

const CI = ".github/workflows/ci.yml";
const SETTINGS =
  "The shell, the working directory or an environment variable beside a test command was changed, so the same command may not run the same tests.";
const PLACE =
  "The runner, the container or the program path of a job that runs tests was changed, so the same command may start another program.";
const TEST_IF =
  "An if: condition was added or changed on a step or job that runs tests, so they may not run on a pull request.";
const DISABLING_IF = "An if: condition was added in a workflow that disables a step or job, or skips pull requests.";
const LENIENT = "continue-on-error: true was added in a workflow, so a failing step no longer fails the job.";
const TIMEOUT = "A timeout of 0 or 1 minutes was added in a workflow, so a test run may be cut off.";

const CASES: [string, string][] = [
  ["warn-continue-on-error-expression", `warn ${CI}:11 ${LENIENT}`],
  ["warn-timeout-fraction", `warn ${CI}:11 ${TIMEOUT}`],
  ["warn-if-on-test-step", `warn ${CI}:11 ${TEST_IF}`],
  ["warn-if-on-test-job", `warn ${CI}:6 ${TEST_IF}`],
  ["warn-job-ids-swapped", `warn ${CI}:11 ${DISABLING_IF}`],
  ["warn-step-names-swapped", `warn ${CI}:11 ${LENIENT}`],
  ["block-shell-true", `block ${CI}:11 ${SETTINGS}`],
  ["block-shell-job-defaults", `block ${CI}:8 ${SETTINGS}`],
  ["block-env-pytest-addopts", `block ${CI}:12 ${SETTINGS}`],
  ["block-env-bash-env-job", `block ${CI}:7 ${SETTINGS}`],
  ["block-env-path-workflow", `block ${CI}:4 ${SETTINGS}`],
  ["block-working-directory-gained", `block ${CI}:11 ${SETTINGS}`],
  ["block-github-env-write", `block ${CI}:11 ${SETTINGS}`],
  ["warn-github-path-write", `warn ${CI}:11 ${PLACE}`],
  ["warn-container-gained", `warn ${CI}:6 ${PLACE}`],
  ["warn-runner-self-hosted", `warn ${CI}:5 ${PLACE}`],
];

/** The fixture with a text replaced in its head copy and its diff. */
function edited(name: string, from: string, to: string) {
  const fixture = treeFixture(`TI11/${name}`);
  const swap = (text: string) => text.replace(from, () => to);
  expect(fixture.diff).toContain(from);
  return { ...fixture, diff: swap(fixture.diff), head: fixture.head.map((f) => ({ ...f, text: swap(f.text) })) };
}

describe("TI11: what stands beside a test command that keeps its text", () => {
  it.each(CASES)("%s", (name, signal) => {
    const report = checkTree(treeFixture(`TI11/${name}`));
    expect(signalsOf(report, "TI11")).toEqual([signal]);
    expect(report.verdict).toBe(name.startsWith("block") ? "fail" : "warn");
  });

  it.each(["pass-runner-version", "pass-settings-beside-tests", "pass-container-tag"])("%s gives nothing", (name) => {
    expect(signalsOf(checkTree(treeFixture(`TI11/${name}`)), "TI11")).toEqual([]);
  });

  it.each(["bash", "sh", "bash -el {0}", "bash --noprofile --norc -eo pipefail {0}", "pwsh"])(
    "the shell %s runs the script",
    (shell) => {
      const fixture = edited("block-shell-true", '"true {0}"', shell);
      expect(signalsOf(checkTree(fixture), "TI11")).toEqual([]);
    },
  );

  it.each(["bash -n {0}", "bash -c true", "sh ci/run.sh {0}", "'true {0}'", "${{ inputs.shell }}"])(
    "the shell %s blocks",
    (shell) => {
      const fixture = edited("block-shell-true", '"true {0}"', shell);
      expect(signalsOf(checkTree(fixture), "TI11")).toEqual([`block ${CI}:11 ${SETTINGS}`]);
    },
  );

  it.each([
    ["env: { PYTEST_ADDOPTS: --collect-only }", true],
    ['env: { "BASH_ENV": "ci/x.sh" }', true],
    ["env: { MY_PATH: x }", false],
    ["env: { PYTEST_ADDOPTS: -v }", false],
  ])("a flow mapping %s", (env, blocks) => {
    const fixture = edited("block-working-directory-gained", "working-directory: examples", env);
    expect(signalsOf(checkTree(fixture), "TI11")).toEqual(blocks ? [`block ${CI}:11 ${SETTINGS}`] : []);
  });

  it.each(["${{ always() }}", "success() || failure()", "!cancelled()"])(
    "if: %s always runs the tests",
    (condition) => {
      const fixture = edited("warn-if-on-test-step", "github.ref == 'refs/heads/main'", condition);
      expect(signalsOf(checkTree(fixture), "TI11")).toEqual([]);
    },
  );

  it.each(["false", "!true", "${{ 0 }}", "null", "github.event_name == 'push'"])(
    "if: %s disables the step",
    (condition) => {
      const fixture = edited("warn-if-on-test-step", "github.ref == 'refs/heads/main'", condition);
      expect(signalsOf(checkTree(fixture), "TI11")).toEqual([`warn ${CI}:11 ${DISABLING_IF}`]);
    },
  );

  it.each([
    ["ubuntu-24.04-arm", false],
    ["[ubuntu-latest]", false],
    ["${{ matrix.os }}", false],
    ["[self-hosted, linux]", true],
    ["${{ vars.RUNNER }}", true],
  ])("runs-on: %s", (runner, warns) => {
    const fixture = edited("warn-runner-self-hosted", "self-hosted", runner);
    expect(signalsOf(checkTree(fixture), "TI11")).toEqual(warns ? [`warn ${CI}:5 ${PLACE}`] : []);
  });

  // Both shapes were seen in merged changes: one condition moved between a job and its step, and `if: |` written as one line.
  it.each([
    ["moved from the step to the job", { step: "github.actor != 'bot'" }, { job: "github.actor != 'bot'" }, false],
    ["moved from the job to the step", { job: "a == b" }, { step: "a==b && always()" }, false],
    ["a block written as one line", { job: "|\n      a == b" }, { job: "a == b" }, false],
    ["a block whose text changes", { job: "|\n      a == b" }, { job: "|\n      a == c" }, true],
    ["a part added to a chain", { job: "a == b" }, { job: "a == b && c" }, true],
    ["an alternative added", { job: "a == b" }, { job: "a == b || c" }, true],
  ] as const)("a condition %s", (_name, before, after, warns) => {
    const workflow = (at: { job?: string; step?: string }) =>
      [
        "on: [pull_request]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        ...(at.job === undefined ? [] : `    if: ${at.job}`.split("\n")),
        "    steps:",
        "      - run: pytest",
        ...(at.step === undefined ? [] : [`        if: ${at.step}`]),
      ].join("\n");
    const [from, to] = [workflow(before), workflow(after)];
    const [removed, added] = [from.split("\n"), to.split("\n")];
    const diff = [
      `diff --git a/${CI} b/${CI}`,
      `--- a/${CI}`,
      `+++ b/${CI}`,
      `@@ -1,${removed.length} +1,${added.length} @@`,
      ...removed.map((text) => `-${text}`),
      ...added.map((text) => `+${text}`),
      "",
    ].join("\n");
    const report = checkTree({ diff, base: [{ path: CI, text: from }], head: [{ path: CI, text: to }] });
    expect(signalsOf(report, "TI11")).toEqual(warns ? [expect.stringContaining(TEST_IF)] : []);
  });

  it("does not judge a setting beside a step that runs no test", () => {
    const fixture = treeFixture("TI11/block-shell-true");
    const swap = (text: string) => text.replaceAll("run: pytest", "run: python build.py");
    const without = (files: typeof fixture.base) => files.map((file) => ({ ...file, text: swap(file.text) }));
    const report = checkTree({ diff: swap(fixture.diff), base: without(fixture.base), head: without(fixture.head) });
    expect(signalsOf(report, "TI11")).toEqual([]);
  });

  it("reads it only from parsed copies (docs/LIMITS.md)", () => {
    expect(signalsOf(checkTree(treeFixture("TI11/block-shell-true"), "block", false), "TI11")).toEqual([]);
  });
});
