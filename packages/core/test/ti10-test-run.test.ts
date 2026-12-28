import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { detectTI10 } from "../src/signals/ti10.js";
import { type TestRun, testRunReader } from "../src/signals/ti10TestRun.js";
import { measureGrowth } from "./growth.js";

// A test script whose runner is replaced: `vitest run` to `tsc --noEmit` gave nothing, so a pull request could switch the
// tests off without a finding. The case directories (`fixtures/test-integrity/TI10/block-runner-*` and others) run the
// same rule through check(); here is the reading of single commands, the two levels, and its cost on hostile input.

const run = (value: string, scripts: Record<string, string> = {}): TestRun =>
  testRunReader(new Map(Object.entries({ ...scripts, test: value })))(value);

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
    ["sh -c 'tsc\nvitest run'", "runs"],
    ["false || vitest run", "runs"],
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
    // Not known.
    ["node build.js", "unknown"],
    ["node -e 0 vitest", "unknown"],
    ["./ci.sh", "unknown"],
    ["nx run test:types", "unknown"],
    ["cd packages/core && npm run lint", "unknown"],
    ["npm run lint --workspaces", "unknown"],
    // It cannot pass.
    ['echo "Error: no test specified" && exit 1', "fails"],
    ["exit 1 || true", "none"],
    // It runs no test.
    ["", "none"],
    ["tsc --noEmit", "none"],
    ["tsc -p test", "none"],
    ["eslint test && prettier --check .", "none"],
    ["echo vitest run", "none"],
    ["node node_modules/typescript/bin/tsc --noEmit", "none"],
    ["tsc --noEmit # vitest run", "none"],
    ["tsc || vitest run", "none"],
    ["vitest --version", "none"],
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

  it("matches a pattern as npm-run-all does: one level for `*`, any depth for `**`", () => {
    const scripts = { "check:types": "tsc", "check:unit:run": "vitest run", "a:x:z": "vitest run", "a:y": "tsc" };
    expect(run("run-s 'check:*'", scripts)).toBe("none");
    expect(run("run-s 'check:**'", scripts)).toBe("runs");
    expect(run("run-s 'a:*:z'", scripts)).toBe("runs");
    // concurrently matches any text.
    expect(run("concurrently 'npm:check:*'", scripts)).toBe("runs");
    // A form this reader does not follow, and a pattern that names no script, which fails the run.
    expect(run("run-s '{check,a}:*'", scripts)).toBe("unknown");
    expect(run("run-s 'gone:*'", scripts)).toBe("maybe");
  });

  it("sees the hooks npm runs with a script it follows, which `node --run` does not run", () => {
    const scripts = { unit: "tsc", preunit: "vitest run" };
    for (const value of ["npm run unit", "pnpm unit", "run-s unit", "run-p 'uni*'"]) {
      expect(run(value, scripts), value).toBe("maybe");
    }
    expect(run("node --run unit", scripts)).toBe("none");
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
  const read = (scripts: Record<string, string>) => () => {
    const map = new Map(Object.entries(scripts));
    const reader = testRunReader(map);
    for (const value of map.values()) reader(value);
  };
  const names = (count: number) => Array.from({ length: count }, (_, i) => i);

  it.each<[string, (size: number) => Record<string, string>]>([
    ["comment signs inside one word", (n) => ({ test: "a#".repeat(n) })],
    ["redirections", (n) => ({ test: `a ${">&".repeat(n)}` })],
    ["a script that runs itself many times", (n) => ({ test: "npm run a", a: "npm run a && ".repeat(n / 13) })],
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
      expect(growth.largeMs, "one reading of 400,000 characters").toBeLessThan(2_000);
    },
    60_000,
  );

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
