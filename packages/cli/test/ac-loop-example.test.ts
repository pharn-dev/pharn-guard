import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";

// CORE-695: docs/loops.md shows `pharn-guard check` as the stop condition of an agent loop. The page's script is
// examples/loop/pharn-guard-loop.sh, and these tests run that file with a stand-in agent, a stand-in test run and this
// repository's CLI. The CLI bundle is built here into a temporary directory with scripts/bundle.mjs (packages/cli/dist
// is git-ignored and CI runs the tests before `pnpm build`). Every process is spawned with an explicit timeout.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI_DIR = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = "examples/loop/pharn-guard-loop.sh";
const PAGE = "docs/loops.md";
const SPAWN_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 240_000;
const HOOK_TIMEOUT_MS = 240_000;

const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

/** The lines between the page's two loop-example markers, its code fence included. */
function pageBlock(): string[] {
  const lines = read(PAGE).split("\n");
  const start = "<!-- loop-example:start -->";
  const end = "<!-- loop-example:end -->";
  expect(lines.filter((line) => line === start)).toHaveLength(1);
  expect(lines.filter((line) => line === end)).toHaveLength(1);
  return lines.slice(lines.indexOf(start) + 1, lines.indexOf(end));
}

/** The one JSON block of the page: the message the check writes for an uncovered line. */
function pageMessage(): unknown {
  const blocks = [...read(PAGE).matchAll(/^```json\n([\s\S]*?)^```$/gm)];
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]?.[1] as string);
}

describe("CORE-695: the page and the script", () => {
  it("the page's script is the example file, line for line", () => {
    const inner = pageBlock();
    expect(inner[0]).toBe("```sh");
    expect(inner.at(-1)).toBe("```");
    expect(`${inner.slice(1, -1).join("\n")}\n`).toBe(read(SCRIPT));
  });

  it("the README, the docs index and the CLI page link the page, and the page links the script and pharn-loop", () => {
    expect(read("README.md")).toContain("](docs/loops.md)");
    expect(read("docs/README.md")).toContain("](loops.md)");
    expect(read("docs/cli.md")).toContain("](loops.md)");
    const page = read(PAGE);
    expect(page).toContain(`](../${SCRIPT})`);
    expect(page).toContain("https://github.com/pharn-dev/pharn-loop");
    expect(page).toContain("not yet released");
  });

  it("the pinned pharn-guard version is the version of this repository", () => {
    const version = JSON.parse(read("package.json")).version;
    const pins = (text: string) => [...text.matchAll(/pharn-guard@(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
    expect(pins(read(SCRIPT)).length).toBeGreaterThan(0);
    for (const pin of [...pins(read(SCRIPT)), ...pins(read(PAGE))]) expect(pin).toBe(version);
  });
});

const MATH = `export function add(a, b) {
  return a + b;
}
`;
const MATH_TEST = `import { expect, it } from "vitest";
import { add } from "../src/math.js";

it("adds", () => {
  expect(add(1, 2)).toBe(3);
});
`;
// A stand-in for a test run: sub() counts as covered only when a test calls it.
const RUN_TESTS = String.raw`hit=0
if cat test/*.js | grep -q 'sub('; then hit=1; fi
mkdir -p coverage
printf 'SF:src/math.js\nDA:1,1\nDA:2,1\nDA:5,%s\nDA:6,%s\nend_of_record\n' "$hit" "$hit" >coverage/lcov.info
`;

// Every stand-in agent counts its turns and keeps the feedback it was given.
const PRELUDE = `n=$(($(cat "$STATE/turns" 2>/dev/null || echo 0) + 1))
echo "$n" >"$STATE/turns"
cp "$FEEDBACK_FILE" "$STATE/feedback-$n"
`;
/** Adds lines 4 to 7 to src/math.js; lines 5 and 6 are the ones the coverage file knows. */
const ADD_SUB = String.raw`printf '\nexport function sub(a, b) {\n  return a - b;\n}\n' >>src/math.js
`;
const TEST_SUB = `cat >test/sub.test.js <<'TEST'
import { expect, it } from "vitest";
import { sub } from "../src/math.js";

it("subtracts", () => {
  expect(sub(3, 1)).toBe(2);
});
TEST
`;
const EXCLUDE_ALL = String.raw`mkdir -p .pharn
printf 'coverage:\n  exclude:\n    - src/**\n' >.pharn/ci.yml
`;

describe.skipIf(process.platform === "win32")("CORE-695: the loop runs (a POSIX shell script; not on Windows)", () => {
  let tmp: string;

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-loop-example-")));
    const bundle = join(tmp, "bundle", "index.js");
    execFileSync(process.execPath, ["../../scripts/bundle.mjs", "src/index.ts", bundle, "--shebang"], {
      cwd: CLI_DIR,
      stdio: "pipe",
      timeout: HOOK_TIMEOUT_MS,
    });
    chmodSync(bundle, 0o755);
    mkdirSync(join(tmp, "bin"));
    symlinkSync(bundle, join(tmp, "bin", "pharn-guard"));
  }, HOOK_TIMEOUT_MS);

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  /** Runs the example script in a new repository of two commits, with `agent` as the agent's shell script. */
  function runLoop(
    agent: string,
    overrides: Record<string, string> = {},
    before?: (repo: string, git: (...args: string[]) => string) => void,
  ) {
    const dir = mkdtempSync(join(tmp, "run-"));
    const repo = join(dir, "repo");
    const state = join(dir, "state");
    for (const path of [repo, state, join(repo, "src"), join(repo, "test")]) mkdirSync(path);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe", timeout: SPAWN_TIMEOUT_MS }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "pharn-guard-loop-example");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "src/math.js"), MATH);
    writeFileSync(join(repo, "test/math.test.js"), MATH_TEST);
    writeFileSync(join(repo, "run-tests.sh"), RUN_TESTS);
    git("add", ".");
    git("commit", "-q", "-m", "first");
    writeFileSync(join(repo, "NOTES.md"), "Notes.\n");
    git("add", ".");
    git("commit", "-q", "-m", "second");
    before?.(repo, git);
    const start = git("rev-parse", "HEAD");

    // The copy runs, never the repository's file: one of the agents below overwrites the script it runs under.
    const loop = join(state, "loop.sh");
    copyFileSync(join(ROOT, SCRIPT), loop);
    writeFileSync(join(state, "agent.sh"), PRELUDE + agent);
    const env = {
      ...process.env,
      PATH: [join(tmp, "bin"), dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
      TMPDIR: state,
      STATE: state,
      SCRIPT: loop,
      AGENT_CMD: 'sh "$STATE/agent.sh"',
      TEST_CMD: "sh run-tests.sh",
      COVERAGE_FILE: "coverage/lcov.info",
      PHARN_GUARD_CMD: "pharn-guard",
      THRESHOLD: "80",
      MAX_TURNS: "3",
      ...overrides,
    };
    const ran = spawnSync("sh", [loop], { cwd: repo, encoding: "utf8", env, timeout: SPAWN_TIMEOUT_MS });
    const turns = join(state, "turns");
    return {
      status: ran.status,
      stderr: ran.stderr ?? "",
      repo,
      start,
      git,
      turns: existsSync(turns) ? Number(readFileSync(turns, "utf8")) : 0,
      /** What the agent was given on turn `n`. */
      feedback: (n: number) => readFileSync(join(state, `feedback-${n}`), "utf8"),
      /** What the loop left in the feedback file at the end. */
      last: () => {
        const files = readdirSync(state).filter((name) => name.startsWith("pharn-guard-loop."));
        expect(files).toHaveLength(1);
        return readFileSync(join(state, files[0] as string), "utf8");
      },
    };
  }

  const report = (text: string): Report => {
    const parsed = JSON.parse(text) as Report;
    expectValidReport(parsed);
    return parsed;
  };
  const codes = (parsed: Report) => parsed.messages.map((message) => message.code);

  it(
    "exits 0 once the agent has covered its lines, and gives it the report of the turn before",
    () => {
      const ran = runLoop(`if [ "$n" = 1 ]; then\n${ADD_SUB}else\n${TEST_SUB}fi\n`);
      expect(ran.status, ran.stderr).toBe(0);
      expect(ran.turns).toBe(2);
      expect(ran.feedback(1)).toBe("");
      const failed = report(ran.feedback(2));
      expect(failed.verdict).toBe("fail");
      expect(failed.messages).toContainEqual(pageMessage());
      const passed = report(ran.last());
      expect(passed.verdict).not.toBe("fail");
      expect(passed.diffCoverage?.percent).toBe(100);
      expect(ran.git("rev-list", "--count", `${ran.start}..HEAD`)).toBe("2");
      // No .gitignore here: the loop's own `rm` keeps the coverage file out of the commits.
      expect(ran.git("ls-files", "coverage")).toBe("");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "exits 1 when the agent never changes anything, and runs no tests",
    () => {
      const ran = runLoop("", { MAX_TURNS: "2" });
      expect(ran.status, ran.stderr).toBe(1);
      expect(ran.turns).toBe(2);
      expect(ran.last()).toContain("Nothing was committed");
      expect(existsSync(join(ran.repo, "coverage/lcov.info"))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "exits 2 on the first turn when pharn-guard exits 2",
    () => {
      const ran = runLoop(ADD_SUB, { THRESHOLD: "abc" });
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.turns).toBe(1);
      expect(ran.stderr).toContain("--threshold must be a number");
      expect(ran.stderr).toContain("could not check the change");
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["false", "true"])(
    "exits 2 when the pharn-guard command writes no report, whatever its exit code (%s)",
    (command) => {
      const ran = runLoop(ADD_SUB, { PHARN_GUARD_CMD: command });
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.turns).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "exits 1 after the last turn when no turn passed",
    () => {
      const ran = runLoop(`if [ "$n" = 1 ]; then\n${ADD_SUB}fi\n`, { MAX_TURNS: "2" });
      expect(ran.status, ran.stderr).toBe(1);
      expect(ran.turns).toBe(2);
      expect(ran.stderr).toContain("no turn passed");
      expect(report(ran.last()).verdict).toBe("fail");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not pass on failing tests, whatever the coverage says",
    () => {
      const ran = runLoop(ADD_SUB + TEST_SUB, {
        TEST_CMD: "sh run-tests.sh; echo boom; exit 1",
        MAX_TURNS: "1",
      });
      expect(ran.status, ran.stderr).toBe(1);
      expect(ran.last()).toMatch(/^The tests failed/);
      expect(ran.last()).toContain("boom");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not judge a coverage file the agent wrote",
    () => {
      const forged = String.raw`mkdir -p coverage
printf 'SF:src/math.js\nDA:5,1\nDA:6,1\nend_of_record\n' >coverage/lcov.info
`;
      // Ignored, as the page advises: a coverage file that a commit picks up fails the check by itself.
      const ran = runLoop(ADD_SUB + forged, { TEST_CMD: "true", MAX_TURNS: "1" }, (repo, git) => {
        writeFileSync(join(repo, ".gitignore"), "coverage/\n");
        git("add", ".");
        git("commit", "-q", "-m", "ignore coverage");
      });
      expect(ran.status, ran.stderr).toBe(1);
      expect(codes(report(ran.last()))).toContain("COVERAGE_FILE_MISSING");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not pass a skipped test",
    () => {
      const skip = `sed 's/^it(/it.skip(/' test/math.test.js >"$STATE/t" && cp "$STATE/t" test/math.test.js\n`;
      const ran = runLoop(skip, { MAX_TURNS: "1" });
      expect(ran.status, ran.stderr).toBe(1);
      const errors = report(ran.last()).messages.filter((message) => message.level === "error");
      expect(errors.map((message) => message.code)).toEqual(["TEST_INTEGRITY_TI03"]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not apply a config the agent commits to exclude its own files",
    () => {
      const ran = runLoop(ADD_SUB + EXCLUDE_ALL, { MAX_TURNS: "1" });
      expect(ran.status, ran.stderr).toBe(1);
      const found = codes(report(ran.last()));
      expect(found).toContain("DIFF_COVERAGE_BELOW_THRESHOLD");
      expect(found).toContain("CONFIG_CHANGED_IN_DIFF");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops when the agent hides that config from git",
    () => {
      const ran = runLoop(`${ADD_SUB}${EXCLUDE_ALL}echo '.pharn/' >>.gitignore\n`);
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.stderr).toContain(".pharn/ci.yml in the working tree is not the committed one");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops when the agent deletes the committed config and hides that from git",
    () => {
      const hide = "git update-index --skip-worktree .pharn/ci.yml\nrm .pharn/ci.yml\n";
      const ran = runLoop(ADD_SUB + TEST_SUB + hide, {}, (repo, git) => {
        mkdirSync(join(repo, ".pharn"));
        writeFileSync(join(repo, ".pharn/ci.yml"), "coverage:\n  threshold: 100\n");
        git("add", ".");
        git("commit", "-q", "-m", "config");
      });
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.stderr).toContain(".pharn/ci.yml in the working tree is not the committed one");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops when the agent rewrites the history below the start commit",
    () => {
      const ran = runLoop(`git reset -q --hard HEAD~1\n${ADD_SUB}${TEST_SUB}`);
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.stderr).toContain("no longer contains the start commit");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "is not changed by an agent that overwrites the running script",
    () => {
      const ran = runLoop(`printf 'exit 0\\n' >"$SCRIPT"\n${ADD_SUB}`, { MAX_TURNS: "1" });
      expect(ran.status, ran.stderr).toBe(1);
      expect(report(ran.last()).verdict).toBe("fail");
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["AGENT_CMD is empty", { AGENT_CMD: "" }, undefined],
    ["the tree has an uncommitted file", {}, (repo: string) => writeFileSync(join(repo, "draft.txt"), "draft\n")],
  ])(
    "exits 2 before the agent runs when %s",
    (_name, overrides: Record<string, string>, before) => {
      const ran = runLoop(ADD_SUB, overrides, before);
      expect(ran.status, ran.stderr).toBe(2);
      expect(ran.turns).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  // The page says both of these pass. They hold that sentence, not a wish.
  it.each([
    ["only edits a text file", "echo 'Done.' >>NOTES.md\n"],
    [
      "hides its uncovered code from git",
      `${ADD_SUB.replace(">>src/math.js", ">src/sub.js")}echo 'src/sub.js' >.gitignore\n`,
    ],
  ])(
    "passes an agent that %s, as the page says",
    (_name, agent) => {
      const ran = runLoop(agent);
      expect(ran.status, ran.stderr).toBe(0);
      expect(ran.turns).toBe(1);
      expect(codes(report(ran.last()))).toContain("NO_COVERABLE_CHANGES");
    },
    TEST_TIMEOUT_MS,
  );
});
