import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type JunitResults, parseJunitSources } from "../src/junit/results.js";
import type { ReportSpec } from "../src/report.js";
import { type DescriptionContract, readDescriptionContract } from "../src/spec/block.js";
import { parseTaskContract } from "../src/spec/parse.js";
import type { TaskContract } from "../src/spec/types.js";

// The task contract corpus (`fixtures/spec-corpus/`) and the script that measures SC02 and SC03 on it
// (scripts/spec-corpus-run.mjs, CORE-478). CI runs the tests before the build, so there is no `dist`: the script takes the
// contract reader, the JUnit reader, the install and the test runner as arguments, and gets core's from `src` here. The
// runs go over a small git repository built in a temporary directory, with the CLI bundled from source.

/**
 * Whether every pull request of the corpus has its description. False while they are being written: until then only the
 * descriptions that are there are checked. Set to true in the commit that adds the last ones, and never back.
 */
const ALL_DESCRIPTIONS_WRITTEN = true;

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CORPUS = join(ROOT, "fixtures/spec-corpus");
const REPO = "local/spec-corpus";
const TIMEOUT = 600_000;
const HAND_WRITTEN =
  "Written by hand for the precision corpus (CORE-478). The pull request itself had no task contract.";
const STANDING_LIST = [
  "packages/*/test/**",
  "fixtures/**",
  "docs/**",
  "CHANGELOG.md",
  "packages/action/dist/**",
  "pharn/**",
] as const;

type Row = Record<
  "repo" | "pr" | "signal" | "severity" | "path" | "line" | "code" | "detail" | "verdict" | "note",
  string
>;
type Pr = { number: number; mergedAt: string; openedSha: string; mergeCommitSha: string };
type RunOptions = {
  repo: string;
  root: string;
  corpus: string;
  out: string;
  cli: string;
  keep?: string;
  timeout: number;
};
type RunResult = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
};
type Deps = {
  readContract: (description: string) => DescriptionContract;
  parseResults: typeof parseJunitSources;
  install: (dir: string) => void;
  runTests: (dir: string, files: string[]) => RunResult;
  stopped?: () => boolean;
};
type Script = {
  ANCHOR_TEST: string;
  JUNIT_PATH: string;
  CONTRACT_PATH: string;
  loadCorpus: (dir: string) => { repo: string; prs: Pr[] };
  contractDocument: (contract: TaskContract) => object;
  testFilesOf: (contract: TaskContract) => string[];
  testEnv: (base: Record<string, string>) => Record<string, string>;
  passedIds: (results: Pick<JunitResults, "cases">) => string[];
  rowsFromSpecReport: (repo: string, pr: number, report: { spec?: ReportSpec }) => Row[];
  measurePullRequest: (options: RunOptions, pr: Pr, description: string, deps: Deps) => Row[];
  runCorpus: (options: RunOptions, selected: Pr[], kept: Row[], deps: Deps) => Promise<void>;
  installOffline: (dir: string, context: { env: NodeJS.ProcessEnv; timeout: number }) => void;
  runVitest: (dir: string, files: string[], context: { env: NodeJS.ProcessEnv; timeout: number }) => RunResult;
  idsAtOpening: (options: RunOptions, pr: Pr, deps: Deps) => { files: string[]; passed: string[]; others: number };
};
type Lib = { parseCsv: (text: string) => Row[] };

let script: Script;
let lib: Lib;
beforeAll(async () => {
  // Both are untyped JavaScript: Script and Lib name what these tests call.
  script = (await import(pathToFileURL(join(ROOT, "scripts/spec-corpus-run.mjs")).href)) as Script;
  lib = (await import(pathToFileURL(join(ROOT, "scripts/corpus-lib.mjs")).href)) as Lib;
});

const dirs: string[] = [];
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pharn-spec-corpus-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const wholeContract = (description: string): TaskContract => {
  const read = readDescriptionContract(description);
  if (read.kind !== "document" || read.document.form !== "whole")
    throw new Error(`not a whole contract: ${JSON.stringify(read)}`);
  return read.document.contract;
};

const descriptionOf = (contract: object) =>
  `\`\`\`pharn-task-contract\n${JSON.stringify(contract, null, 2)}\n\`\`\`\n\nWords below the block.\n`;

const row = (pr: number, fields: Partial<Row>): Row => ({
  repo: REPO,
  pr: String(pr),
  signal: "",
  severity: "",
  path: "",
  line: "",
  code: "",
  detail: "",
  verdict: "",
  note: "",
  ...fields,
});

describe("fixtures/spec-corpus", () => {
  const descriptions = existsSync(join(CORPUS, "descriptions")) ? readdirSync(join(CORPUS, "descriptions")) : [];

  it("lists at least 20 pull requests, newest merge first, each with two full shas of its own", () => {
    const { repo, prs } = script.loadCorpus(CORPUS);
    expect(repo).toBe("pharn-dev/pharn-guard");
    expect(prs.length).toBeGreaterThanOrEqual(20);
    const shas = prs.flatMap(({ openedSha, mergeCommitSha }) => [openedSha, mergeCommitSha]);
    for (const sha of shas) expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(shas).size).toBe(shas.length);
    expect(prs.map(({ mergedAt }) => mergedAt)).toEqual(
      prs
        .map(({ mergedAt }) => mergedAt)
        .sort()
        .reverse(),
    );
    for (const { mergedAt } of prs) expect(mergedAt < "2026-12-22T12:30:00Z").toBe(true);
  });

  it("has one description per pull request, and none for another", () => {
    const expected = script.loadCorpus(CORPUS).prs.map(({ number }) => `${number}.md`);
    expect(descriptions.filter((name) => !expected.includes(name))).toEqual([]);
    if (ALL_DESCRIPTIONS_WRITTEN) expect(expected.filter((name) => !descriptions.includes(name))).toEqual([]);
  });

  it("holds descriptions that read as whole contracts and follow the writing rules", () => {
    for (const name of descriptions) {
      const text = readFileSync(join(CORPUS, "descriptions", name), "utf8");
      const contract = wholeContract(text);
      expect(text.startsWith("```pharn-task-contract\n"), `${name}: the block comes first`).toBe(true);
      expect(text.trimEnd().split("\n").at(-1), `${name}: last line`).toBe(HAND_WRITTEN);
      expect(contract.taskId, name).toBe(`pr-${name.replace(/\.md$/, "")}`);

      expect(contract.criteria.length, `${name}: criteria`).toBeGreaterThanOrEqual(2);
      expect(contract.criteria.length, `${name}: criteria`).toBeLessThanOrEqual(8);
      expect(Math.max(...contract.criteria.map(({ tests }) => tests.length)), `${name}: tests`).toBeLessThanOrEqual(10);
      expect(contract.criteria.flatMap(({ tests }) => tests).length, `${name}: names a test`).toBeGreaterThan(0);
      expect(contract.testsDeclaredBy, name).toBe("agent");

      const allowed = contract.allowedPaths ?? [];
      expect(allowed, `${name}: the standing list`).toEqual(expect.arrayContaining([...STANDING_LIST]));
      const own = allowed.filter((glob) => !STANDING_LIST.some((standing) => standing === glob));
      expect(own.length, `${name}: paths of its own`).toBeGreaterThan(0);
      // `packages/<name>/*` names the files directly in a package's folder (`*` never crosses a `/`), which is not wider
      // than `packages/<name>/src/**`; a globstar at that level is.
      const tooWide = /^(?:\*.*|packages\/\*.*|packages\/[^/]+\/\*\*.*)$/;
      expect(
        own.filter((glob) => tooWide.test(glob)),
        `${name}: too wide`,
      ).toEqual([]);
    }
  });
});

describe("the rows of a report", () => {
  const spec = (fields: Partial<ReportSpec>): { spec: ReportSpec } => ({
    spec: {
      source: "file",
      taskId: "pr-7",
      testResults: { checked: true, passed: 3, notPassed: 0 },
      scope: { checked: true, paths: 9, outside: 0, protected: 0 },
      signals: [],
      ...fields,
    },
  });
  const rowsOf = (report: { spec?: ReportSpec }) => script.rowsFromSpecReport(REPO, 7, report);
  const sc02None = row(7, { signal: "none", code: "TASK_CONTRACT_SC02", detail: "3 tests passed" });
  const sc03None = row(7, { signal: "none", code: "TASK_CONTRACT_SC03", detail: "9 paths, 0 generated" });

  it("gives one `none` row per check that ran and found nothing", () => {
    expect(rowsOf(spec({}))).toEqual([sc02None, sc03None]);
    const generated = spec({ scope: { checked: true, paths: 69, outside: 0, protected: 0, generated: 3 } });
    expect(rowsOf(generated)[1]?.detail).toBe("69 paths, 3 generated");
  });

  it.each(["missing", "failed", "skipped", "quarantined"] as const)("gives an SC02 row for a %s test", (result) => {
    const test = 'packages/core/test/a.test.ts::group > says "a::b" <c>, once';
    const rows = rowsOf(
      spec({
        testResults: { checked: true, passed: 2, notPassed: 1 },
        signals: [{ id: "SC02", severity: "warn", criterion: "C1", test, result }],
      }),
    );
    expect(rows).toEqual([
      row(7, {
        signal: "SC02",
        severity: "block",
        path: "packages/core/test/a.test.ts",
        code: "TASK_CONTRACT_SC02",
        detail: `${result} C1: ${test}`,
      }),
      sc03None,
    ]);
  });

  it("keeps a test id of 500 characters whole", () => {
    const test = `packages/core/test/a.test.ts::${"x".repeat(470)}`;
    const signals: ReportSpec["signals"] = [{ id: "SC02", severity: "warn", criterion: "C1", test, result: "missing" }];
    const rows = rowsOf(spec({ testResults: { checked: true, passed: 0, notPassed: 1 }, signals }));
    expect(rows[0]?.detail).toBe(`missing C1: ${test}`);
  });

  it("gives an SC03 row for each rule", () => {
    const rows = rowsOf(
      spec({
        scope: { checked: true, paths: 9, outside: 1, protected: 1 },
        signals: [
          { id: "SC03", severity: "warn", path: "src/other.ts", rule: "outside-allowed" },
          { id: "SC03", severity: "warn", path: ".github/workflows/ci.yml", rule: "protected" },
        ],
      }),
    );
    const finding = { signal: "SC03", severity: "block", code: "TASK_CONTRACT_SC03" };
    expect(rows).toEqual([
      row(7, { ...finding, path: "src/other.ts", detail: "outside-allowed" }),
      row(7, { ...finding, path: ".github/workflows/ci.yml", detail: "protected" }),
      sc02None,
    ]);
  });

  it("gives an `error` row, never `none`, for a check that did not run or did not see everything", () => {
    const error = (detail: string) => row(7, { signal: "error", detail });
    expect(rowsOf(spec({ testResults: { checked: false, reason: "no-results" } }))).toEqual([
      error("SC02 not checked: no-results"),
      sc03None,
    ]);
    expect(rowsOf(spec({ scope: { checked: false, reason: "no-diff" } }))).toEqual([
      sc02None,
      error("SC03 not checked: no-diff"),
    ]);
    expect(rowsOf(spec({ testResults: { checked: true, passed: 3, notPassed: 0, incomplete: true } }))).toEqual([
      error("SC02 incomplete: some test results were not read"),
      sc03None,
    ]);
    expect(rowsOf(spec({ signalsOmitted: 4 }))).toContainEqual(error("the report left out 4 findings"));
    expect(rowsOf(spec({ source: "none", reason: "unusable" }))).toEqual([
      error("the CLI used no task contract: unusable"),
    ]);
    expect(rowsOf({})).toEqual([error("the CLI used no task contract: no spec in the report")]);
  });
});

describe("the contract and the tests handed on", () => {
  const ODD_IDS = [
    'packages/core/test/a.test.ts::group > says "yes" <b> & more',
    "packages/core/test/a.test.ts::a::b",
    "packages/cli/test/b.test.ts::x",
  ];

  it("hands the CLI the contract the reader returned", () => {
    const fields = JSON.parse(readFileSync(join(ROOT, "fixtures/task-contract/valid/all-fields.json"), "utf8"));
    const odd = { ...fields, criteria: [{ id: "C1", text: "Odd ids.", tests: ODD_IDS }] };
    for (const document of [fields, odd]) {
      const contract = wholeContract(descriptionOf(document));
      expect(script.contractDocument(contract)).toEqual(document);
      expect(parseTaskContract(JSON.stringify(script.contractDocument(contract)))).toEqual({
        ok: true,
        document: { form: "whole", contract },
      });
    }
  });

  it("runs each named file once, and always the anchor", () => {
    const criteria = [
      { id: "C1", text: "One.", tests: ODD_IDS },
      { id: "C2", text: "Two.", tests: [] },
    ];
    expect(script.testFilesOf({ taskId: "t", criteria })).toEqual([
      "packages/core/test/a.test.ts",
      "packages/cli/test/b.test.ts",
      script.ANCHOR_TEST,
    ]);
    expect(existsSync(join(ROOT, script.ANCHOR_TEST))).toBe(true);
  });

  it("lists an id only when every case of it passed", () => {
    const one = (id: string, status: "passed" | "failed" | "skipped") => ({
      id,
      suite: "",
      classname: "",
      name: id,
      time: null,
      status,
    });
    const cases = [one("b", "passed"), one("a", "passed"), one("c", "skipped"), one("a", "failed"), one("b", "passed")];
    expect(script.passedIds({ cases })).toEqual(["b"]);
  });

  it("gives the tests the caller's environment without git's location, and without settings for their own git", () => {
    const env = { PATH: "/bin", HOME: "/h", GIT_DIR: "/x", GIT_INDEX_FILE: "/y", PHARN_TEST_RESULTS: "/z" };
    expect(script.testEnv(env)).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("a test run that is stopped", () => {
  it.each([
    ["exits 143", "process.exit(143);\n"],
    ["is killed by SIGTERM", 'process.kill(process.pid, "SIGTERM");\nsetInterval(() => {}, 1000);\n'],
  ])("ends the whole run when vitest %s", (_, vitest) => {
    const dir = freshDir();
    mkdirSync(join(dir, "node_modules/vitest"), { recursive: true });
    writeFileSync(join(dir, "node_modules/vitest/vitest.mjs"), vitest);
    const run = () => script.runVitest(dir, [], { env: process.env, timeout: 60 });
    expect(run).toThrow(expect.objectContaining({ message: "interrupted", code: 130 }));
  });
});

describe("a run over a local git repository", () => {
  const ANCHOR = "packages/core/test/purity.test.ts";
  const FEATURE = "packages/core/test/feature.test.ts";
  const KEPT = 'keeps "quotes", <tags> and a::b';
  const DROPPED = 'drops "quotes", <tags> and a::b';
  const source = (...names: string[]) => names.map((name) => `it(${JSON.stringify(name)}, () => {});\n`).join("");
  const xml = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

  type Fixture = { options: RunOptions; faithful: Pr; strayed: Pr; env: NodeJS.ProcessEnv };
  let fx: Fixture;

  const git = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const worktrees = () => git(fx.env, fx.options.root, "worktree", "list").split("\n");

  const contract = (number: number) => ({
    schema: "task-contract.v1",
    task: { id: `pr-${number}` },
    criteria: [
      { id: "C1", text: "It keeps.", tests: [`${FEATURE}::${KEPT}`] },
      { id: "C2", text: "It drops.", tests: [`${FEATURE}::${DROPPED}`] },
    ],
    tests_declared_by: "agent",
    allowed_paths: ["packages/*/test/**", "packages/core/src/**"],
    protected_paths: [".github/**"],
  });

  /** Stands in for vitest: every `it("…")` of the files that exist is a passed test, in vitest's JUnit shape. */
  const runTests: Deps["runTests"] = (dir, files) => {
    const cases = files
      .filter((file) => existsSync(join(dir, file)))
      .flatMap((file) =>
        [...readFileSync(join(dir, file), "utf8").matchAll(/^it\((".*"), \(\) => \{\}\);$/gm)].map(
          (match) => `<testcase classname="${xml(file)}" name="${xml(JSON.parse(match[1] as string))}" time="0"/>`,
        ),
      );
    writeFileSync(
      join(dir, script.JUNIT_PATH),
      `<testsuites><testsuite name="s">${cases.join("")}</testsuite></testsuites>`,
    );
    return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, spawnError: null };
  };
  const deps = (overrides: Partial<Deps> = {}): Deps => ({
    readContract: readDescriptionContract,
    parseResults: parseJunitSources,
    install: () => undefined,
    runTests,
    ...overrides,
  });

  beforeAll(() => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const dir = freshDir();
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    writeFileSync(
      join(dir, "gitconfig"),
      "[user]\n\tname = Corpus Test\n\temail = corpus-test@example.invalid\n[commit]\n\tgpgsign = false\n",
    );
    const cli = join(dir, "cli.js");
    execFileSync(process.execPath, ["scripts/bundle.mjs", "packages/cli/src/index.ts", cli, "--shebang"], {
      cwd: ROOT,
    });

    const root = join(dir, "repo");
    mkdirSync(root);
    git(env, root, "init", "-q", "-b", "main");
    git(env, root, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(env, root, "remote", "add", "origin", root);
    /** One commit on top of `parent` with these files written (null deletes one). */
    const commit = (parent: string | null, files: Record<string, string | null>) => {
      if (parent !== null) git(env, root, "checkout", "-q", "--detach", parent);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        if (text === null) rmSync(join(root, path));
        else writeFileSync(join(root, path), text);
      }
      git(env, root, "add", "-A");
      git(env, root, "commit", "-q", "-m", "change");
      return git(env, root, "rev-parse", "HEAD");
    };
    const base = commit(null, {
      ".gitignore": "/coverage/\n",
      [ANCHOR]: source("is pure"),
      "packages/core/src/feature.ts": "export const feature = 1;\n",
      "packages/core/test/old.test.ts": source("is old"),
    });
    const opened = commit(base, {
      [FEATURE]: source(KEPT, DROPPED),
      "packages/core/src/feature.ts": "export const feature = 2;\n",
      "packages/core/test/old.test.ts": null,
    });
    const faithful = commit(base, {
      [FEATURE]: source(KEPT, DROPPED),
      "packages/core/src/feature.ts": "export const feature = 3;\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    });
    const strayed = commit(base, {
      [FEATURE]: source(KEPT),
      "packages/core/src/feature.ts": "export const feature = 4;\n",
      "packages/cli/src/other.ts": "export const other = 1;\n",
      ".github/workflows/ci.yml": "on: push\n",
    });
    const mergedAt = "2026-12-01T00:00:00Z";
    const corpus = join(dir, "corpus");
    mkdirSync(join(corpus, "descriptions"), { recursive: true });
    for (const number of [1, 2])
      writeFileSync(join(corpus, "descriptions", `${number}.md`), descriptionOf(contract(number)));
    fx = {
      env,
      options: { repo: REPO, root, corpus, out: join(dir, "out.csv"), cli, timeout: 120 },
      faithful: { number: 1, mergedAt, openedSha: opened, mergeCommitSha: faithful },
      strayed: { number: 2, mergedAt, openedSha: opened, mergeCommitSha: strayed },
    };
  }, TIMEOUT);
  afterAll(() => {
    vi.restoreAllMocks();
  });

  const strayedRows = () => [
    row(2, {
      signal: "SC02",
      severity: "block",
      path: FEATURE,
      code: "TASK_CONTRACT_SC02",
      detail: `missing C2: ${FEATURE}::${DROPPED}`,
    }),
    row(2, {
      signal: "SC03",
      severity: "block",
      path: ".github/workflows/ci.yml",
      code: "TASK_CONTRACT_SC03",
      detail: "protected",
    }),
    row(2, {
      signal: "SC03",
      severity: "block",
      path: "packages/cli/src/other.ts",
      code: "TASK_CONTRACT_SC03",
      detail: "outside-allowed",
    }),
  ];

  it(
    "the control fires: a merge that leaves the scope and drops a named test gives exactly those rows",
    async () => {
      const keep = freshDir();
      const out = join(freshDir(), "out.csv");
      await script.runCorpus({ ...fx.options, out, keep }, [fx.faithful, fx.strayed], [], deps());
      expect(lib.parseCsv(readFileSync(out, "utf8"))).toEqual([
        row(1, { signal: "none", code: "TASK_CONTRACT_SC02", detail: "2 tests passed" }),
        row(1, { signal: "none", code: "TASK_CONTRACT_SC03", detail: "3 paths, 1 generated" }),
        ...strayedRows(),
      ]);
      expect(readdirSync(keep).sort()).toEqual(["1.junit.xml", "1.report.json", "2.junit.xml", "2.report.json"]);
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "a rerun skips what the CSV holds and keeps the verdicts typed into it",
    async () => {
      const out = join(freshDir(), "out.csv");
      await script.runCorpus({ ...fx.options, out }, [fx.strayed], [], deps());
      const typed = readFileSync(out, "utf8").replace(
        "outside-allowed,,",
        'outside-allowed,FP,"list: too narrow, by one"',
      );
      expect(typed).toContain("FP");
      writeFileSync(out, typed);

      const refuse = () => {
        throw new Error("#2 must not run again");
      };
      await script.runCorpus({ ...fx.options, out }, [fx.strayed], lib.parseCsv(typed), deps({ readContract: refuse }));
      expect(readFileSync(out, "utf8")).toBe(typed);

      await script.runCorpus({ ...fx.options, out }, [fx.faithful, fx.strayed], lib.parseCsv(typed), deps());
      const rows = lib.parseCsv(readFileSync(out, "utf8"));
      expect(rows.filter(({ pr }) => pr === "1")).toHaveLength(2);
      expect(rows.filter(({ pr }) => pr === "2")).toEqual(lib.parseCsv(typed));
    },
    TIMEOUT,
  );

  it("gives an `error` row for a contract that cannot be read, without a checkout", () => {
    const refuse = () => {
      throw new Error("no install for an unreadable contract");
    };
    const rows = (description: string) =>
      script.measurePullRequest(fx.options, fx.faithful, description, deps({ install: refuse }));
    const error = (detail: string) => [row(1, { signal: "error", detail })];
    expect(rows("No block.\n")).toEqual(error("no task contract block in the description"));
    expect(rows("```pharn-task-contract\n{\n```\n")).toEqual(error("the task contract cannot be used: not-json"));
    const invalid = { ...contract(1), task: { id: "not an id" } };
    expect(rows(descriptionOf(invalid))).toEqual(error("the task contract cannot be used: invalid at task.id"));
    const reference = { schema: "task-contract.v1", task: { id: "pr-1" } };
    expect(rows(descriptionOf(reference))).toEqual(error("the task contract holds only a task id"));
  });

  it(
    "gives an `error` row and leaves no worktree when a step fails",
    () => {
      const rows = (overrides: Partial<Deps>, pr = fx.faithful) =>
        script.measurePullRequest(fx.options, pr, descriptionOf(contract(1)), deps(overrides));
      const failing = () => {
        throw new Error("pnpm install: no");
      };
      expect(rows({ install: failing })).toEqual([row(1, { signal: "error", detail: "pnpm install: no" })]);
      const silent = { code: 1, signal: null, stdout: "", stderr: "it broke\n", timedOut: false, spawnError: null };
      expect(rows({ runTests: () => silent })).toEqual([
        row(1, { signal: "error", detail: "the test run gave no result: it broke" }),
      ]);
      const unknown = rows({}, { ...fx.faithful, mergeCommitSha: "0".repeat(40) });
      expect(unknown.map(({ signal }) => signal)).toEqual(["error"]);
      expect(unknown[0]?.detail).toMatch(/^git worktree: /);
      // A JUnit file that holds no result: SC02 is not checked, SC03 is.
      const noResults: Deps["runTests"] = (dir, files) => {
        const result = runTests(dir, files);
        writeFileSync(join(dir, script.JUNIT_PATH), "not XML");
        return result;
      };
      expect(rows({ runTests: noResults })).toEqual([
        row(1, { signal: "error", detail: "SC02 not checked: no-results" }),
        row(1, { signal: "none", code: "TASK_CONTRACT_SC03", detail: "3 paths, 1 generated" }),
      ]);
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "stops without a row when the store lacks a package, and names the commit of the lockfile",
    async () => {
      const bin = freshDir();
      writeFileSync(join(bin, "pnpm"), "#!/bin/sh\necho ' ERR_PNPM_NO_OFFLINE_TARBALL  no tarball of a@1'\nexit 1\n");
      chmodSync(join(bin, "pnpm"), 0o755);
      const env = { PATH: `${bin}:${process.env.PATH}` };
      const install: Deps["install"] = (dir) => script.installOffline(dir, { env, timeout: 60 });
      const out = join(freshDir(), "out.csv");
      const run = script.runCorpus({ ...fx.options, out }, [fx.faithful], [], deps({ install }));
      // The merge commit is the one that brought the lockfile.
      await expect(run).rejects.toThrow(`lacks a package of the lockfile of ${fx.faithful.mergeCommitSha} (ERR_PNPM_`);
      expect(existsSync(out)).toBe(false);
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "writes no row for a pull request whose tests a stop cut short",
    async () => {
      const out = join(freshDir(), "out.csv");
      // Vitest exits 1 after Ctrl-C, as it does after a failed test, but leaves no JUnit file.
      const cutShort = { code: 1, signal: null, stdout: "", stderr: "", timedOut: false, spawnError: null };
      const run = script.runCorpus(
        { ...fx.options, out },
        [fx.faithful],
        [],
        deps({ runTests: () => cutShort, stopped: () => true }),
      );
      await expect(run).rejects.toMatchObject({ message: "interrupted", code: 130 });
      expect(existsSync(out)).toBe(false);
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "keeps the rows of a pull request that was measured before the stop, and starts no other",
    async () => {
      const out = join(freshDir(), "out.csv");
      const selected = [fx.strayed, fx.faithful];
      const run = script.runCorpus({ ...fx.options, out }, selected, [], deps({ stopped: () => true }));
      await expect(run).rejects.toMatchObject({ message: "interrupted", code: 130 });
      expect(lib.parseCsv(readFileSync(out, "utf8"))).toEqual(strayedRows());
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "lists the tests that passed at the opening head, in the test files changed by then",
    () => {
      expect(script.idsAtOpening(fx.options, fx.strayed, deps())).toEqual({
        files: [FEATURE],
        passed: [`${FEATURE}::${KEPT}`, `${FEATURE}::${DROPPED}`],
        others: 0,
      });
      expect(worktrees()).toHaveLength(1);
    },
    TIMEOUT,
  );
});

describe("a wrong command line", () => {
  it.each([
    [[], "--out is required"],
    [["--bogus"], "unknown option --bogus"],
    [["--out"], "missing value for --out"],
    [["--out", "a.csv", "--out", "b.csv"], "--out given twice"],
    [["--out", "a.csv", "--pr", "0"], "--pr needs a positive integer, got 0"],
    [["--out", "a.csv", "--timeout", "soon"], "--timeout needs a positive integer, got soon"],
    [["--ids"], "--ids needs --pr"],
    [["--ids", "--pr", "465", "--out", "a.csv"], "--out does not go with --ids"],
  ])("%j exits 2 before any git call", (args, message) => {
    const dir = freshDir();
    writeFileSync(join(dir, "git"), `#!/bin/sh\ntouch "${dir}/called"\nexit 1\n`);
    chmodSync(join(dir, "git"), 0o755);
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/spec-corpus-run.mjs"), ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: dir },
    });
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain(`spec-corpus-run: ${message}\nusage: `);
    expect(existsSync(join(dir, "called"))).toBe(false);
    expect(existsSync(join(dir, "a.csv"))).toBe(false);
  });
});
