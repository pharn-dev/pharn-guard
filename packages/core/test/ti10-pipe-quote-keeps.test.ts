import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSourceDrop, TestSourceFile } from "../src/testSources.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// CORE-591: what the pipe exception (Rule 1) and the quote model (Rule 2) leave as it was, and every stricter choice of
// the plan, each on the diff-line reading and on the scripts-object comparison. A value is raw JSON string text: the
// text of `JSON.stringify(value)`, or an array recipe for the two escape values (no backslash is ever written in front
// of the letter u in this file). Each change is the `test` key on line 7 of a ten-line package.json, run through
// check() in mode block, which is loaded inside each test body.

const REPO_ROOT = "/home/runner/work/demo/demo";
const PATH = "package.json";
const REPO_FILES = ["package.json", "src/a.ts", "src/a.test.ts"];
const BS = String.fromCharCode(92);
const BT = String.fromCharCode(96);
const PIPE =
  "A test script now pipes a command's output or runs a command in the background, so its exit status is no longer the test run's.";
const IGNORED_STATUS = "A test script now ignores the exit status of a command, so it passes even when the tests fail.";
const SKIP_FILES = "A test script now makes the run skip the test files matching a pattern, so those tests do not run.";
const NO_TESTS = "A test script now lets a run that finds no tests pass.";
const NAME_PATTERN =
  "A test script now limits the run to the tests whose names match a pattern, so the other tests do not run.";
const ECHO =
  "A test script now prints a message in place of running the tests, or after a failing run, so it can pass without the tests passing.";
const FORCED_EXIT = "A test script now forces a successful exit status, so it passes whatever the tests do.";

type Reading = "diff lines" | "scripts objects";
const READINGS: readonly Reading[] = ["diff lines", "scripts objects"];

/** A ten-line package.json whose `test` script, on line 7, is the raw JSON string text `rawTest`. */
const packageJson = (rawTest: string) =>
  [
    "{",
    '  "name": "a",',
    '  "private": true,',
    '  "scripts": {',
    '    "build": "tsc",',
    '    "lint": "eslint .",',
    `    "test": ${rawTest},`,
    '    "typecheck": "tsc --noEmit"',
    "  }",
    "}",
    "",
  ].join("\n");

/** A diff that changes the `test` script on line 7 from the raw text `base` to the raw text `head`. */
const diffFor = (base: string, head: string) =>
  [
    "diff --git a/package.json b/package.json",
    "index 1111111..2222222 100644",
    "--- a/package.json",
    "+++ b/package.json",
    "@@ -7 +7 @@",
    `-    "test": ${base},`,
    `+    "test": ${head},`,
    "",
  ].join("\n");

const side = (text: string): { files: TestSourceFile[]; dropped: TestSourceDrop[] } => ({
  files: [{ path: PATH, text }],
  dropped: [],
});

/** The TI10 signals of the change from the raw text `base` to the raw text `head`, in mode block, on one reading. */
async function ti10(base: string, head: string, reading: Reading) {
  const { check } = await import("./text-coverage.js");
  const report: Report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diffFor(base, head) },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: REPO_FILES,
    testIntegrityMode: { input: "block" },
    ...(reading === "scripts objects"
      ? { testSources: { base: side(packageJson(base)), head: side(packageJson(head)) } }
      : {}),
  });
  expectValidReport(report);
  return report.testIntegrity.signals.filter((signal) => String(signal.id) === "TI10");
}

/** One change: `sentence` is the one block TI10 it gives at line 7, or null when it gives none. */
interface Case {
  name: string;
  base?: string;
  head: string;
  sentence: string | null;
  only?: Reading;
}

const text = (value: string) => JSON.stringify(value);
const BASE = text("vitest run");

/** A case from plain values (base `vitest run` unless named). */
const plain = (head: string, sentence: string | null, base = "vitest run", name = head): Case => ({
  name,
  base: text(base),
  head: text(head),
  sentence,
});

async function expectCase(c: Case, reading: Reading) {
  const label = `${c.name} (${reading})`;
  const signals = await ti10(c.base ?? BASE, c.head, reading);
  if (c.sentence === null) {
    expect.soft(signals, label).toEqual([]);
    return;
  }
  expect.soft(signals, label).toHaveLength(1);
  const [signal] = signals;
  expect.soft(signal?.severity, `${label}: severity`).toBe("block");
  expect.soft(signal?.path, `${label}: path`).toBe(PATH);
  expect.soft(signal?.line, `${label}: line`).toBe(7);
  expect.soft(signal?.detail, `${label}: detail`).toBe(c.sentence);
}

function run(title: string, cases: readonly Case[]) {
  describe(title, () => {
    for (const c of cases) {
      for (const reading of READINGS) {
        if (c.only !== undefined && c.only !== reading) continue;
        it(`${c.name} (${reading})`, async () => {
          await expectCase(c, reading);
        });
      }
    }
  });
}

const UPLOAD = "vitest run && cat coverage/lcov.info | coveralls";
const NL = "\n";

/** The two JSON-escape values, built without writing a backslash before the letter u. */
const RAW_SQ = ['"vitest run ', "'a", BS, "u0027 | tee log ", BS, "u0027b'", '"'].join("");
const RAW_DQ = ['"vitest run ', BS, '"a', BS, "u0022 | tee log ", BS, "u0022b", BS, '"', '"'].join("");
const PARAM = ['"', "$", '{x:-"', "'", '"}"'].join("");

describe("the two JSON-escape values are what the test says they are", () => {
  it("holds the escapes as written and reads as quoted text under JSON.parse", () => {
    expect(RAW_SQ.includes(`${BS}u0027`)).toBe(true);
    expect(RAW_DQ.includes(`${BS}u0022`)).toBe(true);
    expect(JSON.parse(RAW_SQ)).toBe("vitest run 'a' | tee log 'b'");
    expect(JSON.parse(RAW_DQ)).toBe('vitest run "a" | tee log "b"');
  });
});

const PIPE_CASES: Case[] = [
  // The decisions' values.
  plain("vitest run | tee log.txt", PIPE),
  plain("vitest run --coverage | coveralls", PIPE, "vitest run --coverage"),
  plain("vitest run; cat coverage/lcov.info | coveralls", PIPE),
  plain("vitest run && ls | xargs vitest", PIPE),
  plain("vitest run && echo 'a | b", PIPE),
  plain('vitest run && echo "a | b', PIPE),
  // Rule 1: the shapes that keep the pipe sentence.
  plain("vitest run || cat coverage/lcov.info | coveralls", PIPE),
  plain("cat coverage/lcov.info | coveralls", PIPE),
  plain("tsc && cat coverage/lcov.info | coveralls", PIPE),
  plain("vitest run && cat a | npm test", PIPE),
  // A pipeline whose first command runs tests is not excused (G3-1).
  plain("vitest run && vitest run --coverage | coveralls", PIPE),
  plain("npm test && npm run test:cov | coveralls", PIPE),
  plain("vitest run && npm test | tee log", PIPE),
  plain("vitest run && cat list.txt | xargs node", PIPE),
  plain("vitest run && cat list.txt | /usr/bin/xargs node", PIPE),
  plain("vitest run && cat list.txt | env xargs node", PIPE),
  plain("vitest run && cat a | coveralls && cat b | codecov", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls &", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls & wait", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls & echo ok", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls && echo done & wait", PIPE),
  plain("tsc || vitest run && cat coverage/lcov.info | coveralls", PIPE),
  plain("start-server & vitest run && cat coverage/lcov.info | coveralls", PIPE),
  plain("(vitest run && cat coverage/lcov.info) | coveralls", PIPE),
  plain("! vitest run && cat coverage/lcov.info | coveralls", PIPE),
  plain("vitest run && { cat coverage/lcov.info | coveralls; } & wait", PIPE),
  plain("vitest run && if true; then cat a | coveralls; fi & wait", PIPE),
  plain("vitest run && while cat coverage/lcov.info | coveralls; do break; done & wait", PIPE),
  plain("vitest run && cat a >| log", PIPE),
  plain("vitest run && cat a |& coveralls", PIPE),
  plain(["vitest run", "cat coverage/lcov.info | coveralls"].join(NL), PIPE),
  // The switches of Rule 2 (the value is read as before the quote model).
  plain(["vitest run ", BS, "' | tee log ", BS, "'"].join(""), PIPE),
  plain(["vitest run $'a", BS, "'' | tee log ", BS, "'"].join(""), PIPE),
  plain(`vitest run "$(echo '"')" | tee log "$(echo '"')"`, PIPE),
  plain(`vitest run "${BT}echo '"'${BT}" | tee log "${BT}echo '"'${BT}"`, PIPE),
  plain(`vitest run ${PARAM} | tee log ${PARAM}`, PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls --sha $(git rev-parse HEAD)", PIPE),
  plain("vitest run && cat <<END | coveralls", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls # upload", PIPE),
  plain(["echo # vitest run &&", "cat coverage/lcov.info | coveralls"].join(NL), PIPE),
  plain(["echo # it's", "vitest run | tee log # it's"].join(NL), PIPE),
  plain(["cat <<EOF", "a ' b", "EOF", "vitest run | tee log", "cat <<E2", "'", "E2"].join(NL), PIPE),
  { name: "an escaped single quote in a JSON string", base: BASE, head: RAW_SQ, sentence: PIPE },
  { name: "an escaped double quote in a JSON string", base: BASE, head: RAW_DQ, sentence: PIPE },
  // This plan's stricter spellings, each excused but for the choice it pins.
  plain("vitest run && echo $'x' | tee log", PIPE),
  plain(`vitest run && cat "a$'b" | coveralls`, PIPE),
  plain('vitest run && echo "$[1]" | tee log', PIPE),
  plain("vitest run && cat $[1] | coveralls", PIPE),
  plain(["vitest run && cat $", "{F} | coveralls"].join(""), PIPE),
  plain(`vitest run && cat coverage/lcov.info | coveralls --sha ${BT}git rev-parse HEAD${BT}`, PIPE),
  plain('vitest run && echo "took $(date) | ok"', PIPE),
  plain("vitest run && cat <<< x | coveralls", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls >#log", PIPE),
  plain("vitest run && cat <#x coverage/lcov.info | coveralls", PIPE),
  plain("vitest run && cat coverage/lcov.info | coveralls;# x", PIPE),
  plain("vitest run && cat coverage/lcov.info | ''", PIPE),
  plain('vitest run && cat coverage/lcov.info | ""', PIPE),
  // The honest shapes that still block (G1-3).
  plain("vitest run && tsc && cat coverage/lcov.info | coveralls", PIPE),
  plain("istanbul cover _mocha && cat coverage/lcov.info | coveralls", PIPE),
];
run("CORE-591: values that keep the pipe sentence, on both readings", PIPE_CASES);

/** The 18 control words, one pin each: the value is excused but for that word's place in the set. */
const CONTROL_WORD_TABLE = [
  "{",
  "}",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "case",
  "esac",
  "select",
  "function",
  "coproc",
  "!",
  "done",
];

describe("CORE-591: one pin per control word", () => {
  it("the table holds 18 distinct words", () => {
    expect(CONTROL_WORD_TABLE).toHaveLength(18);
    expect(new Set(CONTROL_WORD_TABLE).size).toBe(18);
  });
  for (const word of CONTROL_WORD_TABLE) {
    for (const reading of READINGS) {
      it(`the control word ${word} keeps the pipe sentence (${reading})`, async () => {
        const head = `${UPLOAD} && echo ${word}`;
        await expectCase({ name: head, base: BASE, head: text(head), sentence: PIPE }, reading);
      });
    }
  }
});

run("CORE-591: compound values whose pipeline stands in the excusable position", [
  plain("vitest run && if cat a | coveralls; then echo; fi & wait", PIPE),
  plain("coproc vitest run && cat coverage/lcov.info | coveralls", PIPE),
]);

run("CORE-591: the quoted `mocha` does not suspend -t, a bare one does", [
  plain("'mocha' -t 5000", NAME_PATTERN, "'mocha'"),
  plain("mocha -t 5000", null, "mocha"),
]);

run("CORE-591: kinds kept from the old reading inside quotes", [
  plain("sh -c 'vitest run --exclude dist'", SKIP_FILES),
  plain("vitest run && echo 'skip with --exclude dist'", SKIP_FILES),
  plain("sh -c 'vitest run --pass-with-no-tests && tsc'", NO_TESTS),
  plain("vitest run && echo 'filter with --testNamePattern=x'", NAME_PATTERN),
  plain("sh -c 'vitest run || true; tsc'", IGNORED_STATUS),
  plain("sh -c 'vitest run || echo failed'", ECHO),
  plain("echo 'a || b' && vitest run", ECHO),
  plain("sh -c 'vitest run || exit 0; tsc'", FORCED_EXIT),
  plain("sh -c 'vitest run --exclude lib'", null, "sh -c 'vitest run --exclude dist'"),
]);

// CORE-591 pinned these uploads after an escaped line feed as blocking on the diff lines only, where the escape was read
// as a backslash. CORE-1291 (fifth review of #447) decodes JSON escapes on the diff lines as the scripts object does,
// so both readings now keep the pipe exception and neither blocks.
run("CORE-1291: an escaped line feed is a line feed on the diff lines too", [
  plain(["vitest run &&", "cat coverage/lcov.info | coveralls"].join(NL), null),
  plain(["tsc", "vitest run && cat coverage/lcov.info | coveralls"].join(NL), null),
]);

run("CORE-591: values that keep today's skip-files, quote and pipe results", [
  plain("c8 --exclude dist vitest run", SKIP_FILES, "c8 vitest run"),
  plain("vitest run --exclude dist", SKIP_FILES, "vitest run '--exclude' dist"),
  plain("vitest run '--exclude", null),
  plain("vitest run '--exclude' lib", null, "vitest run '--exclude' dist"),
  plain("vitest run --reporter=dot | tee log", null, "vitest run | tee log"),
]);

/** The command before `&&` must start the test run (its program is a runner), not merely name one (review of PR 343). */
run("CORE-591: only a command whose program is a test runner grants the pipe exception", [
  plain("printf vitest && false | cat", PIPE),
  plain("echo jest && false | cat", PIPE),
  plain("echo vitest && cat coverage/lcov.info | coveralls", PIPE),
  plain("dotenv -- vitest run && cat coverage/lcov.info | coveralls", PIPE),
  plain("npx vitest run --coverage && cat coverage/lcov.info | coveralls", null, "npx vitest run --coverage"),
  plain("npx --yes vitest run && cat lcov | coveralls", null, "npx --yes vitest run"),
  plain("NODE_ENV=test vitest run && cat lcov | coveralls", null, "NODE_ENV=test vitest run"),
  plain("cross-env CI=1 vitest run && cat lcov | coveralls", null, "cross-env CI=1 vitest run"),
  plain("pnpm test && cat lcov | coveralls", null, "pnpm test"),
  plain("npm run test:unit && cat lcov | coveralls", null, "npm run test:unit"),
  plain("pnpm exec jest && cat lcov | coveralls", null, "pnpm exec jest"),
  plain("yarn vitest run && cat lcov | coveralls", null, "yarn vitest run"),
  plain("./node_modules/.bin/vitest run && cat lcov | coveralls", null, "./node_modules/.bin/vitest run"),
  plain("node --test && cat lcov | coveralls", null, "node --test"),
]);
