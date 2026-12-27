import { describe, expect, it } from "vitest";
import { measureGrowth } from "./growth.js";
import { checkTree, modifiedFile, signalsOf } from "./tree-fixtures.js";

// CORE-1607: ten cases a review of the TI11 changes reproduced. `block` was a way past the rule, `none` a false block.

const CI = ".github/workflows/ci.yml";

const workflow = (steps: readonly string[], on = "on: [pull_request]") =>
  [
    on,
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...steps.map((step) => step.split("\n").join("\n        ").replace(/^/, "      - ")),
    "",
  ].join("\n");
const script = (...lines: string[]) => `run: |\n  ${lines.join("\n  ")}`;

function levels(before: string, after: string): string[] {
  const report = checkTree(modifiedFile(CI, before, after));
  return signalsOf(report, "TI11").map((signal) => signal.split(" ")[0] as string);
}

const PYTEST = "run: pytest";
const PATH_WRITE = 'echo "PYTHONPATH=src" >> $GITHUB_ENV';

describe("TI11: the last review's cases", () => {
  it.each([
    ["exit before a printed done", [script("pytest", "echo done")], [script("exit 0", "pytest", "echo done")]],
    ["exit before printed block words", [PYTEST], [script("exit 0", "pytest", "echo if fi esac")]],
    [
      "a group with a one-line if",
      [PYTEST],
      [script("{", 'echo "PYTEST_ADDOPTS=-k x"', "if true; then echo A=1; fi", "} >> $GITHUB_ENV"), PYTEST],
    ],
    [
      "a group with a one-line loop and a subshell",
      [PYTEST],
      [script("{", 'echo "PATH=./ci"', "for a in b; do echo $a; done", "( echo B=1; )", "} >> $GITHUB_ENV"), PYTEST],
    ],
    ["a subshell over lines", [PYTEST], [script('(echo "PATH=./ci"', 'echo "A=1"', ") >> $GITHUB_ENV"), PYTEST]],
    [
      "the directory of the second test command",
      [script("npm test", "cd app", "pytest")],
      [script("npm test", "cd empty", "pytest")],
    ],
    ["a write moved in front of the tests", [PYTEST, `run: ${PATH_WRITE}`], [`run: ${PATH_WRITE}`, PYTEST]],
    [
      "a changed value under a marker",
      [script('echo "PYTEST_ADDOPTS<<X" >> $GITHUB_ENV', 'echo "-v" >> $GITHUB_ENV', "echo X >> $GITHUB_ENV"), PYTEST],
      [
        script('echo "PYTEST_ADDOPTS<<X" >> $GITHUB_ENV', 'echo "-k x" >> $GITHUB_ENV', "echo X >> $GITHUB_ENV"),
        PYTEST,
      ],
    ],
    ["another value written", [`run: ${PATH_WRITE}`, PYTEST], [`run: ${PATH_WRITE.replace("src", "ci")}`, PYTEST]],
    [
      "a known line whose output now goes to the environment",
      [script("{", '  echo "PATH=./ci"', "} >> notes.txt"), PYTEST],
      [script("{", '  echo "PATH=./ci"', "} >> $GITHUB_ENV"), PYTEST],
    ],
    ["a filter behind -q", [PYTEST], [`${PYTEST}\nenv:\n  PYTEST_ADDOPTS: -qknothing`]],
    ["a filter behind -v", [PYTEST], [`${PYTEST}\nenv:\n  PYTEST_ADDOPTS: -vmslow`]],
    ["a filter written to the environment", [PYTEST], ['run: echo "PYTEST_ADDOPTS=-qkx" >> $GITHUB_ENV', PYTEST]],
  ])("%s blocks", (_name, before, after) => {
    expect(levels(workflow(before), workflow(after))).toEqual(["block"]);
  });

  it.each([
    ["a test command in front of another", [script("cd app", "pytest")], [script("npm test", "cd app", "pytest")]],
    [
      "an escaped quote in $'…'",
      [script("pytest", "echo 'ok'")],
      [script("printf $'don\\'t panic\\n'", "pytest", "echo 'ok'")],
    ],
    [
      "another variable beside an old write",
      [`run: ${PATH_WRITE}`, PYTEST],
      [script(PATH_WRITE, 'echo "FOO=1" >> $GITHUB_ENV'), PYTEST],
    ],
    [
      "quotes around the environment file",
      [`run: ${PATH_WRITE}`, PYTEST],
      [`run: ${PATH_WRITE.replace("$GITHUB_ENV", '"$GITHUB_ENV"')}`, PYTEST],
    ],
    [
      "quotes around the path file",
      ['run: echo "/a" >> $GITHUB_PATH', PYTEST],
      ['run: echo "/a" >> "${GITHUB_PATH}"', PYTEST],
    ],
    [
      "old writes put in a group",
      [script(PATH_WRITE, 'echo "FOO=1" >> $GITHUB_ENV'), PYTEST],
      [script("{", '  echo "PYTHONPATH=src"', '  echo "FOO=1"', '} >> "$GITHUB_ENV"'), PYTEST],
    ],
    ["a print option in the environment", [PYTEST], ['run: echo "PYTEST_ADDOPTS=-v" >> $GITHUB_ENV', PYTEST]],
    ["short print options in one word", [PYTEST], [`${PYTEST}\nenv:\n  PYTEST_ADDOPTS: -vvrA -qq`]],
    [
      "exit in a brace group that ends in fi",
      [PYTEST],
      [script('if [ -n "$A" ]; then', "{ echo a", "exit 0; } fi", "pytest")],
    ],
  ])("%s gives nothing", (_name, before, after) => {
    expect(levels(workflow(before), workflow(after))).toEqual([]);
  });

  it.each([
    ["types", "", "    types: [labeled]\n", []],
    ["paths", "", "    paths: ['nowhere/**']\n", []],
    ["branches", "", "    branches: [none]\n", []],
    ["types beside a trigger for main", "    branches: [main]\n", "    types: [labeled]\n", []],
    ["types beside a narrow trigger", "    types: [labeled]\n", "    types: [labeled]\n", ["block"]],
    ["types beside a trigger with paths", "    paths: ['src/**']\n", "    types: [labeled]\n", ["block"]],
    ["types beside a trigger for another branch", "    branches: [none]\n", "    types: [labeled]\n", ["block"]],
  ])("pull_request_target narrowed: %s", (_name, own, filter, expected) => {
    const on = (target: string) => `on:\n  pull_request:\n${own}  pull_request_target:\n${target}`.trimEnd();
    expect(levels(workflow(["run: npm test"], on("")), workflow(["run: npm test"], on(filter)))).toEqual(expected);
  });

  it("pull_request narrowed beside pull_request_target still blocks", () => {
    const on = (types: string) => `on:\n  pull_request_target:\n  pull_request:${types}`;
    const steps = ["run: npm test"];
    expect(levels(workflow(steps, on("")), workflow(steps, on("\n    types: [closed]")))).toEqual(["block"]);
  });

  it("stays linear in the writes and the tests of a job", async () => {
    const run = (count: number) => {
      const steps = Array.from({ length: count }, (_, at) => [`run: echo "PATH=/${at}" >> $GITHUB_ENV`, PYTEST]).flat();
      const fixture = modifiedFile(CI, workflow(steps), workflow([...steps, "run: echo a"]));
      return () => void checkTree(fixture);
    };
    const growth = await measureGrowth(run(300), run(1_200));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 600_000);

  it("stays linear in one line and one marker of many variables", async () => {
    const run = (count: number) => {
      const wide = `echo "${"PATH=a ".repeat(count)}" >> $GITHUB_ENV`;
      const tall = ["{", ...Array.from({ length: count }, () => "echo 'PATH<<X'"), "} >> $GITHUB_ENV"];
      const fixture = modifiedFile(CI, workflow([PYTEST]), workflow([`run: ${wide}`, script(...tall), PYTEST]));
      return () => void checkTree(fixture);
    };
    const growth = await measureGrowth(run(1_000), run(4_000));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 600_000);
});
