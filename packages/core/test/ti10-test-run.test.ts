import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { detectTI10 } from "../src/signals/ti10.js";
import { type TestRun, testRunReader } from "../src/signals/ti10TestRun.js";
import { measureGrowth } from "./growth.js";

// A test script whose runner is replaced: `vitest run` to `tsc --noEmit` gave nothing, so a pull request could switch the
// tests off without a finding. The case directories (`fixtures/test-integrity/TI10/block-runner-*` and others) run the
// same rule through check(); here is the reading of single commands, the two levels, and its cost on hostile input.

/** `changed` reads the value as one the change wrote: base had no script. */
const run = (value: string, scripts: Record<string, string> = {}, changed = false): TestRun =>
  testRunReader(
    new Map(Object.entries({ ...scripts, test: value })),
    undefined,
    changed ? testRunReader(new Map()) : undefined,
  )(value);

describe("what a test script runs", () => {
  it.each([
    // Runners, launchers and wrappers.
    ["vitest", "runs"],
    ["NODE_ENV=test npx --yes jest@29 --ci", "runs"],
    ["cross-env CI=1 pnpm exec playwright test", "runs"],
    ["pnpm vitest run", "runs"],
    ["c8 --reporter lcov mocha", "runs"],
    ["node --import tsx --test 'test/**/*.ts'", "runs"],
    ["node --experimental-vm-modules node_modules/jest/bin/jest.js", "runs"],
    ["./node_modules/.bin/vitest run", "runs"],
    ["bun test", "runs"],
    ["deno run -A npm:vitest run", "runs"],
    ["uv run pytest", "runs"],
    ["sh -c 'tsc && vitest run'", "runs"],
    ["sh -ec 'vitest run'", "runs"],
    ["start-server-and-test 'vite preview' 4173 'playwright test'", "runs"],
    ["start-server-and-test 'npm run lint' http://localhost:3000 'cypress run'", "runs"],
    ["yarn run vitest run", "runs"],
    ["pnpm --filter web exec vitest run", "runs"],
    ["yarn workspace web test", "runs"],
    ["env -u X jest", "runs"],
    ['cross-env-shell "jest --ci"', "runs"],
    ["timeout 60 jest", "runs"],
    ["env-cmd -f .env react-scripts test", "runs"],
    ["dotenv -e .env -- turbo test", "runs"],
    ["doppler run -- turbo test", "runs"],
    ["op run -- nx test web", "runs"],
    ["xvfb-run -a ng test", "runs"],
    ["timeout 300 go test ./...", "runs"],
    ["c8 deno test", "runs"],
    ["npm -w web test", "runs"],
    ["npm run -w web test:unit", "runs"],
    ["bash -eo pipefail -c 'vitest run'", "runs"],
    ["ng run web:test", "runs"],
    ["vp run test", "runs"],
    ["node --env-file-if-exists .env --test", "runs"],
    ["node --test-timeout 5000 --test", "runs"],
    ["hardhat --network localhost test", "runs"],
    ["cargo +nightly test", "runs"],
    ["vitest run > out.txt 2>&1", "runs"],
    ["(cd app && vitest run)", "runs"],
    ["exec 2>&1; jest", "runs"],
    ["wdio wdio.conf.js -h localhost", "runs"],
    ["c8 --exclude test mocha", "runs"],
    ["node --experimental-vm-modules node_modules/jest/bin/jest.js -c jest.config.js", "runs"],
    ["pytest -v", "runs"],
    ["turbo run test --filter=web", "runs"],
    ["nx run web:test", "runs"],
    ["cd app || exit 1; vitest run", "runs"],
    ["sh -c 'exit 0'; vitest run", "runs"],
    ["sh -c 'tsc\nvitest run'", "runs"],
    ["false || vitest run", "runs"],
    ["[ -n $CI ] && vitest run", "runs"],
    ['concurrently "npm:lint" "vitest run"', "runs"],
    ["start-server-and-test dev 3000 'cypress run'", "runs"],
    ["pnpm -r test", "runs"],
    ["nx affected -t lint test", "runs"],
    ["nx run-many --targets=test:lib,test:types", "runs"],
    // It says it tests, but the check cannot tell.
    ["node test/index.js", "maybe"],
    ["make test", "maybe"],
    ["scripts/test", "maybe"],
    ["./vitest", "maybe"],
    ["if [ -n $CI ]; then vitest run; fi", "maybe"],
    ["[ -n $SKIP ] || vitest run", "maybe"],
    ["[ $SKIP = 1 ] && echo skipped || vitest run", "maybe"],
    ["[ -n $SKIP ] && exit 0; vitest run", "maybe"],
    ["[ -n $CI ] && vitest run; tsc", "maybe"],
    ["[ -n $CI ] && vitest run || tsc", "maybe"],
    ["! tsc || vitest run", "maybe"],
    ["dotenv -- make test", "maybe"],
    ["istanbul cover test.js", "maybe"],
    ["tsc || { ls; vitest run; }", "maybe"],
    ["tsc || (ls; vitest run)", "maybe"],
    ["if false; then ls; vitest run; fi", "maybe"],
    ["while false; do ls; vitest run; done", "maybe"],
    ["! tsc && vitest run; tsc", "maybe"],
    // Not known.
    ["node build.js", "unknown"],
    ["node -e 0 vitest", "unknown"],
    ["./ci.sh", "unknown"],
    ["gradle build", "unknown"],
    // npm may still pass: a built-in `env`, a name the shell fills in, `if-present` in a config file.
    ["npm run gone", "unknown"],
    ["npm run $NAME", "unknown"],
    ["node --run gone", "unknown"],
    ["[ 1 ] && exit; exit 1", "none"],
    ["make build", "unknown"],
    ["node build.js --test", "unknown"],
    ["turbo run ci --filter=test", "unknown"],
    ["turbo run test:types", "unknown"],
    ["cd packages/core && npm run lint", "unknown"],
    ["npm run lint --workspaces", "unknown"],
    // It cannot pass.
    ['echo "Error: no test specified" && exit 1', "fails"],
    ["exit 1 || true", "fails"],
    ["false && vitest run", "fails"],
    // It runs no test.
    ["", "none"],
    ["tsc --noEmit", "none"],
    ["tsc -p test", "none"],
    ["eslint test && prettier --check .", "none"],
    ["echo vitest run", "none"],
    ["node node_modules/typescript/bin/tsc --noEmit", "none"],
    ["tsc --noEmit # vitest run", "none"],
    ["tsc || vitest run", "none"],
    ["tsc || echo | vitest run", "none"],
    ["vitest --version", "none"],
    ["vitest -v", "none"],
    ["jest -h", "none"],
    ["vitest bench", "none"],
    ["python -m pytest --collect-only", "none"],
    ["playwright install test", "none"],
    ["exit && vitest run", "none"],
    ["exit && vitest run && echo '('", "none"],
    ["X=1 exit; vitest run", "none"],
    ["exit>/dev/null; vitest run", "none"],
    ["npm run lint>/dev/null", "none"],
    ["node node_modules/vitest/vitest.mjs --version", "none"],
    ["deno run -A npm:vitest --version", "none"],
    ["npm test --help", "none"],
    ["npx --help vitest", "none"],
    ["turbo run test --dry-run", "none"],
    ["cargo test --no-run", "none"],
    ["exec tsc --noEmit; vitest run", "none"],
    ["tsc && exit 0; vitest run", "none"],
    ["set -n; vitest run", "none"],
    ["sh -n -c 'vitest run'", "none"],
    ["tsc --noEmit; exit 256", "none"],
    ["tsc --noEmit && ! false", "none"],
    ["sh -c 'exit 1'; tsc --noEmit", "none"],
    ["sh -c 'exit 1' || tsc --noEmit", "none"],
    ["turbo run build --filter=test", "none"],
    ["turbo run build -- test", "none"],
    ["nx build test", "none"],
    ["concurrently --names vitest tsc", "none"],
    ["yarn run eslint .", "none"],
    ["nyc tsc --noEmit", "none"],
    ["dotenv -- tsc --noEmit", "none"],
    ["vitest list", "none"],
    ["jest --listTests", "none"],
    ["pytest --collect-only", "none"],
    ["playwright install", "none"],
    ["turbo run build lint", "none"],
    ["npm run lint", "none"],
    ["run-p lint types", "none"],
    ["npm run gone --if-present", "none"],
  ] as const)("%s: %s", (value, expected) => {
    expect(run(value, { lint: "eslint .", types: "tsc" })).toBe(expected);
  });

  it("follows scripts of the same file, and a script that calls itself", () => {
    expect(run("npm run a", { a: "pnpm b", b: "yarn c", c: "vitest run" })).toBe("runs");
    expect(run("run-s 'check:*'", { "check:a": "tsc", "check:b": "eslint ." })).toBe("none");
    expect(run("run-s 'check:*'", { "check:a": "tsc", "check:b": "vitest run" })).toBe("runs");
    // It never ends, so it never passes; with a way out it may pass.
    expect(run("npm test")).toBe("runs");
    expect(run("[ -n $X ] || X=1 npm test")).toBe("maybe");
  });

  it("reads a script with the words it is given", () => {
    const scripts = {
      "with-env": "cross-env NODE_ENV=test",
      dotenv: "dotenv -e ../../.env --",
      cy: "cypress",
      pw: "playwright",
      j: "jest",
    };
    for (const value of [
      "pnpm with-env vitest run",
      "pnpm dotenv jest",
      "yarn cy run",
      "npm run cy -- run",
      "npm run cy run",
      "pnpm pw test",
      "run-s 'cy run'",
    ]) {
      expect(run(value, scripts), value).toBe("runs");
    }
    expect(run("npm run j -- --version", scripts)).toBe("none");
    expect(run("npm run j -- --help", scripts)).toBe("none");
    expect(run("npm run j -- --coverage", scripts)).toBe("runs");
    expect(run("pnpm dotenv tsc --noEmit", scripts)).toBe("none");
    // A script of another package: its name says too little.
    for (const value of ["pnpm --filter e2e cypress", "yarn workspace e2e cypress", "npm run cypress -w e2e"]) {
      expect(run(value, scripts), value).toBe("unknown");
    }
  });

  it("gives a `node --run` script and an `nr` script the words it is called with", () => {
    const scripts = { unit: "vitest run", lint: "eslint ." };
    // Node hands on the words after `--` and drops the ones before it.
    expect(run("node --run unit -- --help", scripts)).toBe("none");
    expect(run("node --run unit --help", scripts)).toBe("runs");
    expect(run("node --run unit -- --coverage", scripts)).toBe("runs");
    expect(run("node --run lint -- --fix", scripts)).toBe("none");
    expect(run("node --run gone -- --help", scripts)).toBe("unknown");
    expect(run("nr unit --help", scripts)).toBe("none");
    expect(run("nr unit --coverage", scripts)).toBe("runs");
  });

  it("is not sure of a run whose added words it did not read", () => {
    const scripts = { unit: "jest", lint: "eslint .", stop: "exit" };
    const long = "x".repeat(2_000);
    expect(run("npm run unit -- --help", scripts)).toBe("none");
    expect(run(`npm run unit -- --help ${long}`, scripts)).toBe("maybe");
    expect(run(`node --run unit -- --help ${long}`, scripts)).toBe("maybe");
    expect(run(`npm run lint -- ${long}`, scripts)).toBe("unknown");
    expect(run(`npm run stop -- 1 ${long}`, scripts)).toBe("unknown");
    const calls = (count: number) => `${"npm run lint -- a && ".repeat(count)}npm run unit -- --help`;
    expect(run(calls(63), scripts)).toBe("none");
    expect(run(calls(64), scripts)).toBe("maybe");
  });

  it("reads the help flag where each package manager does", () => {
    const scripts = { unit: "jest", e2e: "wdio wdio.conf.js" };
    for (const manager of ["npm", "pnpm", "yarn", "bun"]) {
      // Before the script name it is the manager's own.
      expect(run(`${manager} --help run unit`, scripts), manager).toBe("none");
      expect(run(`${manager} run -h e2e`, scripts), manager).toBe("none");
      expect(run(`${manager} run unit --help`, scripts), manager).toBe("none");
    }
    // After it, npm still reads it, and the others hand it to the script, where it can be a host.
    expect(run("npm run e2e -h 0.0.0.0", scripts)).toBe("none");
    expect(run("npm run e2e -- -h 0.0.0.0", scripts)).toBe("runs");
    for (const value of ["pnpm e2e -h 0.0.0.0", "yarn run e2e -h 0.0.0.0", "bun run e2e -h 0.0.0.0"]) {
      expect(run(value, scripts), value).toBe("runs");
    }
    // npm and yarn print their version too; pnpm goes on.
    for (const value of ["npm --version test", "npm run unit --version", "npm run unit -v", "yarn -v unit"]) {
      expect(run(value, scripts), value).toBe("none");
    }
    // A test script of another package that is told to print its help.
    expect(run("pnpm -r test --help", scripts)).toBe("maybe");
  });

  it("does not look up a script of another directory here", () => {
    const scripts = { unit: "tsc", "test:all": "tsc", dev: "vite" };
    for (const [command, name] of [
      ["npm run", ""],
      ["node --run", ""],
      ["run-s", ""],
      ["run-p", ""],
      ["nr", ""],
      ["concurrently", "npm:"],
      ["start-server-and-test dev 3000", ""],
      ["dotenv-run-script", ""],
    ] as const) {
      const call = (script: string) => `${command} ${name}${script}`;
      expect(run(`cd app && ${call("unit")}`, scripts), call("unit")).toBe("unknown");
      expect(run(`cd app && ${call("test:unit")}`, scripts), call("test:unit")).toBe("runs");
      // The other directory may be this one, where the script of that name runs no test.
      expect(run(`cd ../x && ${call("test:all")}`, scripts), call("test:all")).toBe("runs");
      expect(run(`cd ../x && ${call("test:all")}`, scripts, true), call("test:all")).toBe("maybe");
      // `cd .` stays here.
      expect(run(`cd . && ${call("test:all")}`, scripts), call("test:all")).toBe("none");
      expect(run(`cd ./; ${call("unit")}`, scripts), call("unit")).toBe("none");
    }
    expect(run("cd app && run-s 'unit*'", scripts)).toBe("unknown");
    expect(run("cd app && run-s 'test:*'", scripts)).toBe("maybe");
    expect(run("cd app && start-server-and-test 'vite preview' 3000 'cypress run'", scripts)).toBe("runs");
    expect(run("cd app && node --run test:unit -- --help", scripts)).toBe("maybe");
    // A script that leads back to itself, one that fails and one that runs tests give no doubt; a guess does.
    expect(run("eslint .; cd app && npm test", scripts, true)).toBe("runs");
    expect(run("cd app && npm run test:x", { "test:x": "exit 1" }, true)).toBe("runs");
    expect(run("cd app && npm run test:x", { "test:x": "jest" }, true)).toBe("runs");
    expect(run("cd app && npm run test:x", { "test:x": "node test/x.js" }, true)).toBe("maybe");
  });

  it("reads a command written into a flag", () => {
    for (const [value, expected] of [
      ['npx --call="jest --ci"', "runs"],
      ['npm exec --call="jest --ci"', "runs"],
      ['npx --call="tsc --noEmit"', "none"],
      ['env --split-string="vitest run"', "runs"],
      ['env --split-string="tsc --noEmit"', "none"],
      // The words after the string belong to the same command, and no shell reads it.
      ['env --split-string="CI=1 npx" vitest run', "runs"],
      ['env --split-string="-i" vitest run', "runs"],
      ['env --split-string="vitest run" --help', "none"],
      ['env --split-string="tsc && vitest run"', "none"],
      // npm reads its own flags behind the command too.
      ['npx --call="vitest run" --help', "none"],
      ['npx -c "vitest run" -v', "none"],
      ['npx --call="vitest run" -- --help', "runs"],
      ['bunx --call="vitest run" tsc', "none"],
      // These start no command.
      ["npx -v vitest", "none"],
      ["npx -y", "none"],
      ["env -i", "none"],
      ["env -u CI", "none"],
      ["env --version", "none"],
      // A tool that prints its help.
      ["deno test --help", "none"],
      ["bun test --help", "none"],
      ['concurrently "vitest run" --help', "none"],
      ['concurrently "vitest run --help"', "none"],
      ['tsup --onSuccess "vitest run" --help', "none"],
      ["run-s --help test:x", "none"],
      // A flag this reader does not know may hold the command.
      ['env -S"vitest run"', "unknown"],
      ["npx --some-flag", "unknown"],
      ["npx", "none"],
      ["env", "none"],
      // A bundler that runs a command after the build.
      ['tsup --watch --onSuccess "vitest run"', "maybe"],
      ['tsup --onSuccess="vitest run"', "maybe"],
      ['tsdown --on-success "vitest run"', "maybe"],
      ['tsdown --on-success="vitest run"', "maybe"],
      ['tsup --onSuccess "node dist/index.js"', "unknown"],
      ['tsup --onSuccess "exit 1"', "unknown"],
      ['tsup --onSuccess "tsc --noEmit"', "none"],
      ["tsup --dts", "none"],
      // An escaped blank is part of a word, so the `#` after it starts no comment.
      ["tsc \\ #; vitest run", "runs"],
      ["tsc \\>&vitest run", "runs"],
      ["tsc \\\n#; vitest run", "none"],
      ["tsc a\\\n#b; vitest run", "runs"],
    ] as const) {
      expect(run(value), value).toBe(expected);
    }
  });

  it("never reads a tool that is told to test as running none, whatever stands before it", () => {
    const tools = [
      "vitest run",
      "jest --ci",
      "playwright test",
      "node --test",
      "bun test",
      "deno test",
      "react-scripts test",
      "react-app-rewired test",
      "ng test",
      "turbo run test",
      "nx test web",
      "make test",
      "./gradlew test",
      "./scripts/test.sh",
      "go test ./...",
      "npm test",
      "pnpm -r test",
      "yarn workspaces run test",
      "uv run pytest",
      "uv run test",
      "hatch run test",
      "some-tool test",
    ];
    const before = [
      "",
      "CI=1 ",
      "cross-env CI=1 ",
      "env -u X ",
      "env-cmd -f .env ",
      "dotenv -- ",
      "dotenv -e .env -- ",
      "doppler run -- ",
      "op run --env-file=.env -- ",
      "xvfb-run ",
      "xvfb-run -a ",
      "timeout 60 ",
      "timeout -k 5 60 ",
      "nice -n 10 ",
      "c8 ",
      "c8 --all ",
      "c8 --reporter lcov ",
      "nyc --exclude test ",
      "time ",
      "exec ",
      "exec > ci.log 2>&1; ",
      "tsc && ",
      "cd app && ",
      "npx ",
      "yarn run ",
      "pnpm exec ",
    ];
    // Without a `test` script of its own, so that a stray word `test` is not saved by one.
    const read = testRunReader(new Map([["test:ci", "x"]]));
    const wrong = before.flatMap((prefix) =>
      tools.map((tool) => prefix + tool).filter((value) => ["none", "fails"].includes(read(value))),
    );
    expect(wrong).toEqual([]);
  });

  it("matches a pattern as npm-run-all does: one level for `*`, any depth for `**`", () => {
    const scripts = { "check:types": "tsc", "check:unit:run": "vitest run", "a:x:z": "vitest run", "a:y": "tsc" };
    expect(run("run-s 'check:*'", scripts)).toBe("none");
    expect(run("run-s 'check:**'", scripts)).toBe("runs");
    expect(run("run-s 'a:*:z'", scripts)).toBe("runs");
    // concurrently matches any text.
    expect(run("concurrently 'npm:check:*'", scripts)).toBe("runs");
    // A form this reader does not follow, and a pattern that names no script.
    expect(run("run-s '{check,a}:*'", scripts)).toBe("unknown");
    expect(run("run-s 'gone:*'", scripts)).toBe("unknown");
  });

  it("sees the hooks npm runs with a script it follows, which `node --run` does not run", () => {
    const scripts = { unit: "tsc", preunit: "vitest run" };
    for (const value of ["npm run unit", "pnpm unit", "run-s unit", "run-p 'uni*'"]) {
      expect(run(value, scripts), value).toBe("maybe");
    }
    expect(run("node --run unit", scripts)).toBe("none");
    // The status of the hook has to count.
    expect(run("npm run unit", { unit: "tsc", postunit: "vitest run" })).toBe("maybe");
    expect(run("npm run unit", { unit: "tsc", preunit: "vitest run || true" })).toBe("none");
  });

  it("reads a script name by itself when the other scripts are not known", () => {
    const read = testRunReader(null);
    expect(read("npm run test:unit")).toBe("runs");
    expect(read("npm run lint")).toBe("unknown");
  });
});

const PATH = "package.json";
const DIFF: DiffFile = { path: PATH, oldPath: PATH, status: "modified", addedLines: [3] };
const text = (scripts: Record<string, string>) => `${JSON.stringify({ scripts }, null, 2)}\n`;
const signals = (
  base: Record<string, string>,
  head: Record<string, string>,
  mode: "block" | "warn" = "block",
  repoFiles: readonly string[] = [PATH, "src/a.test.ts"],
) =>
  detectTI10([DIFF], {
    repoFiles,
    mode,
    sources: {
      base: { files: [{ path: PATH, text: text(base) }], dropped: [] },
      head: { files: [{ path: PATH, text: text(head) }], dropped: [] },
    },
  });

const NO_TESTS =
  "A test script that ran tests before this change now runs only commands that run no test (such as a type check, a linter or a build), so it can pass without the tests.";
const NOT_KNOWN =
  "A test script that started a known test runner before this change now starts a command this check does not know as one, so the tests may no longer run with it.";
const finding = (severity: "block" | "warn", detail: string, line: number | null = 3) => [
  { id: "TI10", severity, path: PATH, line, detail },
];

describe("TI10: the runner of a test script is replaced", () => {
  it("is a finding at the mode's level when nothing left runs a test", () => {
    expect(signals({ test: "vitest run" }, { test: "tsc --noEmit" })).toEqual(finding("block", NO_TESTS));
    expect(signals({ test: "vitest run" }, { test: "tsc --noEmit" }, "warn")).toEqual(finding("warn", NO_TESTS));
  });

  it("is a warning in every mode when the check does not know the new command", () => {
    expect(signals({ test: "vitest run" }, { test: "./ci.sh" })).toEqual(finding("warn", NOT_KNOWN));
    expect(signals({ test: "vitest run" }, { test: "node scripts/test.mjs" })).toEqual(finding("warn", NOT_KNOWN));
    expect(signals({ test: "node test/a.js" }, { test: "./ci.sh" })).toEqual([]);
  });

  it("only warns for a script named after another check, and with no test file in the repository", () => {
    expect(signals({ "test:types": "vitest --typecheck" }, { "test:types": "tsc" })).toEqual(finding("warn", NO_TESTS));
    expect(signals({ test: "vitest run" }, { test: "tsc" }, "block", [PATH, "src/a.ts"])).toEqual(
      finding("warn", NO_TESTS),
    );
  });

  it("is sure of a guessed base only for the `test` script itself", () => {
    expect(signals({ test: "node test/a.js" }, { test: "tsc" })).toEqual(finding("block", NO_TESTS));
    expect(signals({ "test:server": "node test/server.js" }, { "test:server": "vite preview" })).toEqual(
      finding("warn", NO_TESTS),
    );
    // The base ran no test, or could not pass.
    expect(signals({ test: "yarn run eslint ." }, { test: "eslint ." })).toEqual([]);
    expect(signals({ test: "npm run lint" }, { test: "npm run lint", lint: "eslint ." })).toEqual([]);
    expect(signals({ test: "gradle test" }, { test: "gradle build" })).toEqual(finding("warn", NOT_KNOWN));
  });

  it("does not count a hook whose status is ignored", () => {
    const found = signals({ test: "vitest run" }, { pretest: "vitest run || true", test: "tsc" });
    expect(found).toEqual(finding("block", NO_TESTS, 4));
  });

  it("keeps the sure finding when several scripts stand on one line", () => {
    const both = (value: string, types: string) => JSON.stringify({ scripts: { test: value, "test:types": types } });
    const found = detectTI10([DIFF], {
      repoFiles: [PATH, "src/a.test.ts"],
      mode: "block",
      sources: {
        base: { files: [{ path: PATH, text: both("vitest run", "vitest --typecheck") }], dropped: [] },
        head: { files: [{ path: PATH, text: both("tsc", "tsc") }], dropped: [] },
      },
    });
    expect(found).toEqual(finding("block", NO_TESTS, 1));
  });

  it("counts a hook that only may run tests when the change wrote it", () => {
    const guess = "node test/index.js";
    // The same command, moved into a hook of the script or of one it runs.
    expect(signals({ test: guess }, { pretest: guess, test: "tsc" })).toEqual([]);
    expect(signals({ test: guess }, { test: "npm run unit", preunit: guess, unit: "tsc" })).toEqual([]);
    expect(signals({ test: "vitest run" }, { pretest: guess, test: "tsc" })).toEqual(finding("warn", NOT_KNOWN, 4));
    // One that stood there before ran beside the tests: it does not say where they went.
    const setup = "node test/setup.js";
    expect(signals({ pretest: setup, test: "vitest run" }, { pretest: setup, test: "tsc" })).toEqual(
      finding("block", NO_TESTS, 4),
    );
    expect(
      signals(
        { test: "npm run unit", preunit: setup, unit: "vitest run" },
        { test: "npm run unit", preunit: setup, unit: "tsc" },
      ).map(({ severity }) => severity),
    ).toEqual(["block"]);
    // Also when its text changed.
    for (const test of ["vitest run", guess]) {
      expect(signals({ pretest: setup, test }, { pretest: `${setup} `, test: "tsc" })).toEqual(
        finding("block", NO_TESTS, 4),
      );
    }
    expect(signals({ test: guess }, { pretest: `${guess} || true`, test: "tsc" })).toEqual(
      finding("block", NO_TESTS, 4),
    );
  });

  it("never takes a script of another package that is told to print its help for a run", () => {
    for (const [test, was, now] of [
      ["eslint .", "pnpm -r test", "pnpm -r test --help"],
      ["eslint .", "cd app && npm test", "cd app && yarn test --help"],
      ["echo e && exit 1", "npm test --workspaces", "pnpm -r test --help"],
    ] as const) {
      expect(signals({ test, "test:ci": was }, { test, "test:ci": now }), now).toEqual(finding("warn", NOT_KNOWN, 4));
      // The diff-line reading.
      const line = (value: string) => [{ line: 4, text: `    "test:ci": "${value}"` }];
      const hunks = [{ oldStart: 4, newStart: 4, removed: line(was), added: line(now) }];
      const found = detectTI10([{ ...DIFF, addedLines: [4], hunks } as DiffFile], {
        repoFiles: [PATH, "src/a.test.ts"],
        mode: "block",
      });
      expect(found, now).toEqual(finding("warn", NOT_KNOWN, 4));
    }
  });

  it("does not doubt a call to another package that stood there before", () => {
    // The root `test` that `npm init` writes, or a linter, says nothing about the test script of a package.
    for (const test of ["echo e && exit 1", "eslint ."]) {
      const ci = (value: string) => ({ test, "test:ci": value });
      for (const all of ["npm test --workspaces", "cd app && npm test", "pnpm -r test"]) {
        expect(signals(ci(all), ci("tsc")), all).toEqual(finding("block", NO_TESTS, 4));
        expect(signals(ci(all), ci("node build.js")), all).toEqual(finding("warn", NOT_KNOWN, 4));
        expect(signals(ci(all), ci(`eslint . && ${all}`)), all).toEqual([]);
        expect(signals(ci(all), { ...ci(all), build: "tsc" }), all).toEqual([]);
      }
    }
    expect(signals({ "test:ci": "vitest run" }, { "test:ci": "cd app && npm test", test: "exit 1" })).toEqual([]);
    // Only the root script changed.
    const ci = "pnpm -r test";
    expect(signals({ test: "echo e && exit 1", "test:ci": ci }, { test: "eslint .", "test:ci": ci })).toEqual([]);
    expect(signals({ "test:ci": ci }, { test: "node scripts/check.js", "test:ci": ci })).toEqual([]);
    // Another name is another call.
    const names = { "test:x": "tsc", "test:y": "tsc" };
    expect(
      signals({ ...names, test: "cd ../a && npm run test:x" }, { ...names, test: "cd ../a && run-s test:y" }),
    ).toEqual(finding("warn", NOT_KNOWN, 5));
    // So is one behind an unchanged call of a script.
    const through = (unit: string) => ({ "test:x": "tsc", test: "npm run unit", unit });
    expect(signals(through("vitest run"), through("cd ../a && run-s test:x"))).toEqual(finding("warn", NOT_KNOWN, 4));
    // A move to a script that runs no test here is not sure.
    const move = (value: string, x: string) => signals({ test: "vitest run" }, { test: value, "test:x": x });
    expect(move("cd ../app && run-s test:x", "tsc")).toEqual(finding("warn", NOT_KNOWN));
    expect(move("cd ../app && run-s test:x", "node test/noop.js")).toEqual(finding("warn", NOT_KNOWN));
    expect(move("cd . && run-s test:x", "tsc")).toEqual(finding("block", NO_TESTS));
    expect(move("cd . && run-s test:x", "node test/noop.js")).toEqual(finding("warn", NOT_KNOWN));
  });

  it("only warns when the tests moved to a hook npm runs with the script", () => {
    expect(signals({ test: "vitest run" }, { pretest: "vitest run", test: "tsc" })).toEqual(
      finding("warn", NOT_KNOWN, 4),
    );
  });

  it("reads a repeated script as its runner does: `node --run` the first copy, npm the last", () => {
    const head = (test: string, first: string, last: string) =>
      `{\n  "scripts": {\n    "test": "${test}",\n    "unit": "${first}",\n    "unit": "${last}"\n  }\n}\n`;
    const found = (headText: string) =>
      detectTI10([DIFF], {
        repoFiles: [PATH, "src/a.test.ts"],
        mode: "block",
        sources: {
          base: { files: [{ path: PATH, text: text({ test: "vitest run" }) }], dropped: [] },
          head: { files: [{ path: PATH, text: headText }], dropped: [] },
        },
      });
    expect(found(head("node --run unit", "tsc", "vitest run"))).toEqual(finding("block", NO_TESTS));
    expect(found(head("node --run unit", "vitest run", "tsc"))).toEqual([]);
    expect(found(head("npm run unit", "vitest run", "tsc"))).toEqual(finding("block", NO_TESTS));
    expect(found(head("npm run unit", "tsc", "vitest run"))).toEqual([]);
  });

  it("adds nothing to a finding that already says the status is lost, or when base ran no test", () => {
    expect(signals({ test: "vitest run" }, { test: "true" }).map(({ detail }) => detail)).not.toContain(NO_TESTS);
    expect(signals({ test: "tsc" }, { test: "eslint ." })).toEqual([]);
    expect(signals({}, { test: "tsc" })).toEqual([]);
  });

  it("keeps a block when more warnings than the cap stand on earlier lines", () => {
    const many = (value: string) => Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`test:a${i}`, value]));
    const found = signals({ ...many("vitest run"), test: "vitest run" }, { ...many("./ci.sh"), test: "tsc" });
    expect(found).toHaveLength(20);
    expect(found.filter(({ severity }) => severity === "block")).toEqual(finding("block", NO_TESTS, 33));
  });
});

describe("the reader on hostile scripts", () => {
  const READINGS = 2;
  const read = (scripts: Record<string, string>) => () => {
    const map = new Map(Object.entries(scripts));
    // The same scripts on both sides, as `detectTI10` reads them: `READINGS` readings.
    const before = testRunReader(map);
    for (const reader of [before, testRunReader(map, map, before)]) {
      for (const value of map.values()) reader(value);
    }
  };
  const names = (count: number) => Array.from({ length: count }, (_, i) => i);

  it.each<[string, (size: number) => Record<string, string>]>([
    ["comment signs inside one word", (n) => ({ test: "a#".repeat(n) })],
    ["redirections", (n) => ({ test: `a ${">&".repeat(n)}` })],
    ["a script that runs itself many times", (n) => ({ test: "npm run a", a: "npm run a && ".repeat(n / 13) })],
    ["one long list of targets", (n) => ({ test: `nx run-many --targets=${"a,".repeat(n / 2)}` })],
    ["conditions in a row", (n) => ({ test: "[ a ] && vitest run && ".repeat(n / 23) })],
    ["a wrapper in a wrapper, each behind a flag", (n) => ({ test: `c8 ${"-a c8 ".repeat(n / 6)}` })],
    ["flags of a runtime", (n) => ({ test: `node ${"--a b ".repeat(n / 6)}` })],
    [
      "a script called with words, many times",
      (n) => ({ test: "npm run a -- x && ".repeat(n / 36), a: "tsc && ".repeat(n / 14) }),
    ],
    [
      "scripts that call each other with words",
      (n) => ({
        test: "npm run a -- x",
        a: "npm run b -- y && ".repeat(n / 36),
        b: "npm run a -- z && ".repeat(n / 36),
      }),
    ],
    [
      "test scripts looked up from another directory",
      (n) =>
        Object.fromEntries(
          names(n / 60).map((i) => [`test:${i}`, `cd a && run-s test:${i + 1} -- && nr test:${i + 2}`]),
        ),
    ],
    [
      "one long hook of a script that is run many times",
      (n) => ({ preu: `node test/a.js ${"a".repeat(n / 2)}`, u: "tsc", test: `run-s ${"u ".repeat(n / 4)}` }),
    ],
    ["commands split from a string", (n) => ({ test: "env --split-string=env ".repeat(n / 23) })],
    ["success commands of a bundler", (n) => ({ test: `tsup ${"--onSuccess 'tsc' ".repeat(n / 18)}` })],
    ["many exits", (n) => ({ test: `${"exit;".repeat(n / 5)}(a)` })],
    ["exits behind conditions", (n) => ({ test: `${"[ a ] && exit; ".repeat(n / 15)}(a)` })],
    ["quoted blanks", (n) => ({ test: `sh -c '${"a ".repeat(n)}'` })],
    ["wrappers around wrappers", (n) => ({ test: "c8 ".repeat(n) })],
    ["launchers", (n) => ({ test: "npx ".repeat(n) })],
    [
      "many scripts that run one long script",
      (n) => ({
        ...Object.fromEntries(names(n / 40).map((i) => [`test:${i}`, "npm run big"])),
        big: "tsc && ".repeat(n / 7),
      }),
    ],
    [
      "scripts that run each other",
      (n) => Object.fromEntries(names(n / 40).map((i) => [`test:${i}`, `npm run test:${i + 1}`])),
    ],
    [
      "many patterns over many scripts",
      (n) => ({
        ...Object.fromEntries(names(n / 40).map((i) => [`test:${i}`, "tsc"])),
        test: names(n / 40)
          .map((i) => `run-s 'test:${i}*'`)
          .join(" && "),
      }),
    ],
  ])(
    "%s: four times the input takes less than eight times as long",
    async (_label, make) => {
      const [small, large] = [read(make(100_000)), read(make(400_000))];
      small();
      large();
      const growth = await measureGrowth(small, large);
      expect(growth.ratio, growth.detail).toBeLessThan(8);
      expect(growth.largeMs / READINGS, "one reading of 400,000 characters").toBeLessThan(2_000);
    },
    60_000,
  );

  it("answers short scripts at once, however they nest", () => {
    const parts = [
      "c8",
      "-a",
      "npx",
      "yarn",
      "npm run a --",
      "sh -c 'c8 -a x'",
      "node --a b",
      "env -u X",
      "&&",
      "||",
      "exit;",
    ];
    let seed = 7;
    const next = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return parts[seed % parts.length] as string;
    };
    for (let i = 0; i < 300; i++) {
      const [test, a] = [1, 2].map(() => Array.from({ length: 60 }, next).join(" ")) as [string, string];
      const started = performance.now();
      testRunReader(
        new Map([
          ["test", test],
          ["a", a],
        ]),
      )(test);
      expect(performance.now() - started, test).toBeLessThan(500);
    }
  });

  it("many copies of one key beside one long hook: four times the input takes less than eight times as long", async () => {
    const make = (n: number) => {
      const copies = Array.from({ length: Math.floor(n / 60) }, () => '    "test": "tsc",').join("\n");
      const hook = `${"tsc && ".repeat(n / 14)}tsc`;
      const head = `{\n  "scripts": {\n${copies}\n    "pretest": "${hook}"\n  }\n}\n`;
      return () =>
        detectTI10([DIFF], {
          repoFiles: [PATH, "src/a.test.ts"],
          mode: "block",
          sources: {
            base: { files: [{ path: PATH, text: text({ test: "vitest run" }) }], dropped: [] },
            head: { files: [{ path: PATH, text: head }], dropped: [] },
          },
        });
    };
    const [small, large] = [make(40_000), make(160_000)];
    expect(small()[0]?.detail).toBe(NO_TESTS);
    large();
    const growth = await measureGrowth(small, large);
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  }, 60_000);
});
