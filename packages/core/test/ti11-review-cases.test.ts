import { describe, expect, it } from "vitest";
import { measureGrowth } from "./growth.js";
import { checkTree, modifiedFile, signalsOf } from "./tree-fixtures.js";

// CORE-1607: the cases the second review of the TI11 changes reproduced. `none` was a false block on an honest change,
// or must stay quiet; `block` was a way past the rule, or a removal that a misread script hid.

const CI = ".github/workflows/ci.yml";

const job = (id: string, steps: readonly string[], keys: readonly string[] = []) => [
  `  ${id}:`,
  "    runs-on: ubuntu-latest",
  ...keys.map((key) => `    ${key}`),
  "    steps:",
  ...steps.map((step) => step.split("\n").join("\n        ").replace(/^/, "      - ")),
];
const workflow = (...jobs: string[][]) => ["on: [pull_request]", "jobs:", ...jobs.flat(), ""].join("\n");
const script = (...lines: string[]) => `run: |\n  ${lines.join("\n  ")}`;
const inDir = (dir: string, run = "npm test") => `run: ${run}\nworking-directory: ${dir}`;
const named = (name: string, dir: string) => `name: ${name}\nrun: npm test\nworking-directory: ${dir}`;

function levels(before: string, after: string): string[] {
  const report = checkTree(modifiedFile(CI, before, after));
  return signalsOf(report, "TI11").map((signal) => signal.split(" ")[0] as string);
}

const GUARD = ['if [[ "$GITHUB_REF" =~ ^refs/(heads|tags)/v1 ]]; then', "  echo skip", "  exit 0", "fi"];
const TRY = ["try {", "  npm ci", "} catch {", "  exit 1", "}"];

describe("TI11: the second review's cases", () => {
  it.each([
    ["a test removed after a guard over a pattern", [script(...GUARD, "npm test")], [script(...GUARD, "echo done")]],
    ["a test removed after a PowerShell try", [script(...TRY, "npm test")], [script(...TRY, "echo done")]],
    ["exit in a group", [script("npm ci", "npm test")], [script("npm ci", "{ exit 0; }", "npm test")]],
    [
      "set -e dropped by a shell template",
      [script("npm test", "echo done")],
      [`${script("npm test", "echo done")}\nshell: bash {0}`],
    ],
    ["a shell template that runs a file", ["run: npm test"], ["run: npm test\nshell: bash -e pipefail {0}"]],
    ["a cd before the tests", [script("npm ci", "npm test")], [script("npm ci", "cd /tmp/fake", "npm test")]],
    [
      "a variable after an escaped line feed",
      ["run: pytest"],
      ["run: printf 'A=1\\nPYTHONPATH=ci\\n' >> $GITHUB_ENV", "run: pytest"],
    ],
    [
      "a variable in a heredoc to the environment",
      ["run: pytest"],
      [script("cat <<EOF >> $GITHUB_ENV", "PYTEST_ADDOPTS=--co", "EOF"), "run: pytest"],
    ],
    [
      "a variable in a group to the environment",
      ["run: pytest"],
      [script("{", '  echo "PATH=./ci"', '} >> "$GITHUB_ENV"'), "run: pytest"],
    ],
  ])("%s blocks", (_name, before, after) => {
    expect(levels(workflow(job("test", before)), workflow(job("test", after)))).toEqual(["block"]);
  });

  it("a variable of the container blocks", () => {
    const image = ["container:", "  image: node:22"];
    const step = ["run: pytest"];
    const before = workflow(job("test", step, image));
    expect(levels(before, workflow(job("test", step, [...image, "  env:", "    BASH_ENV: ci/x.sh"])))).toEqual([
      "block",
    ]);
  });

  it.each([
    ["a guard over a pattern added", [script("npm ci", "npm test")], [script("npm ci", ...GUARD, "npm test")]],
    ["a PowerShell try added", [script("npm ci", "npm test")], [script(...TRY, "npm test")]],
    [
      "a PATH exported beside another variable",
      ["run: pytest"],
      [script('export PATH="$HOME/.local/bin:$PATH"', 'echo "VERSION=1" >> "$GITHUB_ENV"'), "run: pytest"],
    ],
    [
      "another variable written beside a prefix",
      ["run: PYTHONPATH=src python gen.py", "run: pytest"],
      [script("PYTHONPATH=src python gen.py", 'echo "V=1" >> $GITHUB_ENV'), "run: pytest"],
    ],
    ["cd that became working-directory", ["run: cd app && npm test"], [inDir("app")]],
    ["working-directory that became cd", [inDir("./app/")], [script("cd app", "npm test")]],
    ["the workspace as working-directory", ["run: npm test"], [inDir("${{ github.workspace }}")]],
    ["two steps swapped", [inDir("web"), inDir("api")], [inDir("api"), inDir("web")]],
    ["a step added in front", [inDir("web"), inDir("api")], [inDir("lib"), inDir("web"), inDir("api")]],
    [
      "steps renamed and reordered",
      [named("Web", "web"), named("API", "api")],
      [named("Web", "api"), named("Site", "web")],
    ],
    ["a lower-case variable", ["run: npm test"], ["run: npm test\nenv:\n  path: docs"]],
    [
      "options that only report",
      ["run: pytest"],
      ['run: pytest\nenv:\n  PYTEST_ADDOPTS: "--junitxml=out.xml --color yes"'],
    ],
    ["a login shell for one command", ["run: pytest"], ["run: pytest\nshell: bash -l {0}"]],
  ])("%s gives nothing", (_name, before, after) => {
    expect(levels(workflow(job("test", before)), workflow(job("test", after)))).toEqual([]);
  });

  it("a job added while another is renamed gives nothing, and one moved elsewhere blocks", () => {
    const before = workflow(job("web", [inDir("web")]));
    expect(levels(before, workflow(job("api", [inDir("api")]), job("frontend", [inDir("web")])))).toEqual([]);
    expect(levels(before, workflow(job("api", [inDir("api")])))).toEqual(["block"]);
  });

  it.each([
    ["on:\n  pull_request: {types: [closed]}", ["block"]],
    ["on: {pull_request: {types: [closed]}, push: }", ["block"]],
    ["on:\n  pull_request: {types: closed}", ["block"]],
    ["on:\n  pull_request: {types: [opened, synchronize]}", []],
  ])("a trigger as a flow mapping: %s", (on, expected) => {
    const body = ["jobs:", ...job("test", ["run: npm test"]), ""].join("\n");
    expect(levels(`on:\n  pull_request:\n${body}`, `${on}\n${body}`)).toEqual(expected);
  });

  // Whatever a script holds before its test command, removing the command must block, as it did before this reading of
  // scripts, and adding the guard in front of a command that stays must not.
  it.each([
    ["a function with its brace on a line of its own", ["function die", "{", "  exit 1", "}"]],
    ["a PowerShell catch with braces on their own lines", ["try", "{", "  npm ci", "}", "catch", "{", "  exit 1", "}"]],
    ["a PowerShell loop with a brace on its own line", ["foreach ($a in $b)", "{", "  exit 1", "}"]],
    ["a group in a pipe", ["{", "  npm run build", "  exit 0", "} | tee log"]],
    ["a group in the background", ["{", "  exit 0", "} &"]],
    ["a subshell after a test", ['if [[ "$A" == 1 ]]; then', "  echo a", "fi", "(", "  exit 1", ") || true"]],
    ["an || over two lines after a test", ['if [[ "$A" == 1 ]]; then', "  echo a", "fi", "npm ci ||", "  exit 1"]],
    ["a guard over a pattern", GUARD],
    ["a PowerShell try", TRY],
    ["an if in PowerShell", ["if ($a) {", "  exit 0", "}"]],
  ])("with %s in front", (_name, guard) => {
    const at = (...lines: string[]) => workflow(job("test", [script(...lines)]));
    expect(levels(at(...guard, "npm test"), at(...guard, "echo done")), "the command removed").toEqual(["block"]);
    expect(levels(at("npm ci", "npm test"), at("npm ci", ...guard, "npm test")), "the guard added").toEqual([]);
  });

  it.each([
    ["exit after a closed test", ['if [[ "$A" == 1 ]]; then echo a; fi', "exit 0"]],
    ["exit before a block that opens after it", ["exit 0", "if [ -n x ]; then", "  echo a", "fi"]],
    ["exit after a PowerShell if", ["if ($a) {", "  echo a", "}", "exit 0"]],
  ])("%s ends the script", (_name, lines) => {
    const at = (...rest: string[]) => workflow(job("test", [script(...rest)]));
    expect(levels(at("npm ci", "npm test"), at("npm ci", ...lines, "npm test"))).toEqual(["block"]);
  });

  it.each([
    ["a heredoc", ["bash <<EOF", "npm test", "EOF"]],
    ["a line after an exit", ["npm ci", "exit 0", "npm test"]],
    ["a string", ['docker run img sh -c "', "npm test", '"']],
  ])("a test that starts to run where it was %s does not make up for a removed one", (_name, lines) => {
    const unit = "name: Unit\nrun: npm test";
    const db = `name: DB\n${script(...lines)}`;
    const now = "name: DB\nrun: npm test";
    expect(levels(workflow(job("test", [unit, db])), workflow(job("test", [now])))).toEqual(["block"]);
    expect(
      levels(
        workflow(job("a", [unit, "run: npm ci"]), job("b", [db])),
        workflow(job("a", ["run: npm ci"]), job("b", [now])),
      ),
    ).toEqual(["block"]);
  });

  it.each([
    ["a function on one line", ["function die { echo x; exit 1; }"]],
    ["a group in a pipe on one line", ["{ npm run build; exit 0; } | tee log"]],
    ["a PowerShell try on one line", ["try { npm ci } catch { Write-Host x; exit 1 }"]],
    ["a PowerShell loop on one line", ["foreach ($f in $a) { Write-Host x; exit 1 }"]],
  ])("%s added above the tests gives nothing", (_name, lines) => {
    const at = (...rest: string[]) => workflow(job("test", [script(...rest)]));
    expect(levels(at("npm ci", "npm test"), at("npm ci", ...lines, "npm test"))).toEqual([]);
  });

  it.each([
    ["a heredoc", script("bash <<EOF", "npm test", "EOF"), []],
    ["a removed step", "run: echo done", ["block"]],
  ])("a step in a workflow the reader refuses moved to a readable one: %s", (_name, now, expected) => {
    const DB = ".github/workflows/db.yml";
    const step = script("bash <<EOF", "npm test", "EOF");
    const anchored = (...steps: string[]) => workflow(job("test", steps, ["env: &e", "  A: 1"]));
    const [from, to] = [
      modifiedFile(CI, anchored("run: npm ci", step), anchored("run: npm ci")),
      modifiedFile(DB, workflow(job("db", ["run: npm ci"])), workflow(job("db", ["run: npm ci", now]))),
    ];
    const report = checkTree({
      diff: from.diff + to.diff,
      base: [...from.base, ...to.base],
      head: [...from.head, ...to.head],
    });
    expect(signalsOf(report, "TI11").map((signal) => signal.split(" ")[0])).toEqual(expected);
  });

  it("coverage switched on for a command in a heredoc gives nothing, as on a line of its own", () => {
    const at = (command: string) => workflow(job("test", [script("docker exec -i web bash <<EOF", command, "EOF")]));
    expect(levels(at("pytest"), at("pytest --cov=src"))).toEqual([]);
    expect(levels(at("pytest"), at("pytest -k one"))).toEqual(["block"]);
  });

  it.each([
    ["a job timeout", [], ["timeout-minutes: 20"], "web"],
    ["a job variable", [], ["env:", "  CI: true"], "web"],
  ])("a package added in front of others together with %s gives nothing", (_name, steps, keys) => {
    const before = workflow(job("test", [inDir("web"), inDir("api")]));
    const after = workflow(job("test", [...steps, inDir("lib"), inDir("web"), inDir("api")], keys));
    expect(levels(before, after)).toEqual([]);
  });

  it("a removed command behind an exit still counts as removed", () => {
    const at = (last: string) => workflow(job("test", [script("npm ci", "exit 0", last)]));
    expect(levels(at("npm test"), at("echo done"))).toEqual(["block"]);
  });

  it.each([
    ["prepares its environment", ["run: echo PYTEST_ADDOPTS=--co >> $GITHUB_ENV", "run: pytest"], []],
    ["has a matrix of its own", ["run: pytest"], ["strategy:", "  matrix:", "    a: ${{ fromJSON('[]') }}"]],
  ])("a second job that %s does not stand in for the test job", (_name, steps, keys) => {
    const before = workflow(job("test", ["run: pytest"]));
    const after = workflow(job("test", ['run: pytest\nshell: "true {0}"']), job("other", steps, keys));
    expect(levels(before, after)).toContain("block");
  });

  it("one command run twice in a step hides no other step", () => {
    const twice = script("cd a", "npm test", "cd ../b", "npm test");
    const before = workflow(job("one", [twice]), job("c", [inDir("c")]));
    expect(levels(before, workflow(job("one", [twice]), job("c", [inDir("a")])))).toEqual(["block"]);
  });

  it.each([
    [
      "a continued write to the environment",
      ["run: pytest"],
      [script('echo "PYTHONPATH=x" \\', "  >> $GITHUB_ENV"), "run: pytest"],
    ],
    [
      "a loop that writes to the environment",
      ["run: pytest"],
      [script("for a in b; do", '  echo "PATH=$a"', "done >> $GITHUB_ENV"), "run: pytest"],
    ],
    ["a cd that may fail", ["run: npm test"], [script("cd ci/fake || exit 1", "npm test")]],
    ["a cd with a comment", ["run: npm test"], [script("cd ci/fake # here", "npm test")]],
    ["a chain without -e", ["run: npm test; echo done"], ["run: npm test; echo done\nshell: bash {0}"]],
  ])("%s blocks too", (_name, before, after) => {
    expect(levels(workflow(job("test", before)), workflow(job("test", after)))).toEqual(["block"]);
  });

  it.each([
    [
      "GitHub's variable of several lines",
      ["run: pytest"],
      [
        script(
          'echo "NOTES<<EOF" >> $GITHUB_ENV',
          "cat notes >> $GITHUB_ENV",
          'echo "EOF" >> $GITHUB_ENV',
          'export PATH="$HOME/bin:$PATH"',
        ),
        "run: pytest",
      ],
    ],
    ["a cd and back", ["run: npm test"], ["run: cd docs && npm ci && cd - && npm test"]],
    ["a cd to the workspace", ["run: npm test"], ["run: cd ${{ github.workspace }} && npm test"]],
    [
      "a cd to the top of the repository",
      ["run: npm test"],
      ['run: cd "$(git rev-parse --show-toplevel)" && npm test'],
    ],
    ["working-directory that became a cd that may fail", [inDir("app")], [script("cd app || exit 1", "npm test")]],
    [
      "options that spread the same tests",
      ["run: pytest"],
      ['run: pytest\nenv:\n  PYTEST_ADDOPTS: "-n auto --cov=src"'],
    ],
  ])("%s gives nothing either", (_name, before, after) => {
    expect(levels(workflow(job("test", before)), workflow(job("test", after)))).toEqual([]);
  });

  it.each([
    ["on:\n  pull_request:", "on:\n  pull_request:\n  pull_request_target: {types: [labeled]}", []],
    ["on:\n  push:", "on:\n  push:\n  pull_request: {types: [closed]}", []],
    ["on:\n  pull_request:\n    types: [labeled]", "on:\n  pull_request: {types: [labeled]}", []],
    ["on:\n  pull_request: {branches: [main]}", "on:\n  pull_request: {branches: [main], types: [closed]}", ["block"]],
    ["on:\n  pull_request:", 'on:\n  pull_request: {types: [closed, "opened synchronize"]}', ["block"]],
  ])("flow types: %j to %j", (from, to, expected) => {
    const body = ["jobs:", ...job("test", ["run: npm test"]), ""].join("\n");
    expect(levels(`${from}\n${body}`, `${to}\n${body}`)).toEqual(expected);
  });

  it("follows a bounded number of directories", async () => {
    const run = (count: number) => {
      const fixture = modifiedFile(
        CI,
        workflow(job("test", ["run: pytest"])),
        workflow(job("test", [`run: ${"cd a&&".repeat(count)}pytest`])),
      );
      return () => void checkTree(fixture);
    };
    const growth = await measureGrowth(run(2_000), run(8_000));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 600_000);

  it("stays linear in a job's condition and its steps", async () => {
    const run = (steps: number) => {
      const list = Array.from({ length: steps }, () => "run: pytest");
      const condition = Array.from({ length: steps * 2 }, (_, at) => `a${at}`).join(" && ");
      const fixture = modifiedFile(CI, workflow(job("test", list)), workflow(job("test", list, [`if: ${condition}`])));
      return () => void checkTree(fixture);
    };
    const growth = await measureGrowth(run(300), run(1_200));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 600_000);

  it("stops comparing a paths filter past its budget", () => {
    const paths = (count: number) => Array.from({ length: count }, (_, at) => `      - "a${at}*"`).join("\n");
    const body = ["jobs:", ...job("test", ["run: npm test"]), ""].join("\n");
    const files = Array.from({ length: 200 }, (_, at) => ({ path: `src/f${at}.ts`, text: "" }));
    const at = (count: number) =>
      signalsOf(
        checkTree(
          modifiedFile(
            CI,
            `on:\n  pull_request:\n${body}`,
            `on:\n  pull_request:\n    paths:\n${paths(count)}\n${body}`,
            files,
          ),
        ),
        "TI11",
      ).length;
    expect(at(5)).toBe(1);
    expect(at(11_000)).toBe(0);
  });
});
