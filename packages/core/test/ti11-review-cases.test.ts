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
    ["exit in a group", [script("npm ci", "npm test")], [script("npm ci", "{ exit 0; }", "npm test")]],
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
