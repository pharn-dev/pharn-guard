import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import { bodyTokenSet, containsAtLeast, HALF, jaccardAtLeast, THREE_QUARTERS } from "../src/signals/bodyTokens.js";
import { type DeletedTestFiles, matchTests, type TestMatch } from "../src/signals/testMatch.js";
import { assertionChains, holdsEveryChain } from "../src/signals/testSubjects.js";
import { jsBodyWithoutExpected } from "../src/signals/ti07.js";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import type { TestBlock as Block } from "../src/testIndex/types.js";
import { MAX_TEST_BODY_CHARS } from "../src/testIndex/types.js";
import type { TestSourceFile as SourceFile } from "../src/testSources.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// check(), the test index and the fixtures are loaded inside each test body: the AC tests are written before the
// rename-in-place rule and fixtures/test-integrity-precision/ exist, so nothing that depends on them may run while the
// file loads. The fixtures are written by the build, so each test first checks, through the existing JS/TS test index,
// that its fixture holds the case the AC describes (corpus pattern: a test renamed in its slot of the same describe).

const REPO_ROOT = "/home/runner/work/demo/demo";

interface Case {
  diff: string;
  base: SourceFile[];
  head: SourceFile[];
}

const byPath = (a: SourceFile, b: SourceFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** The `<logical path>.txt` files under one side of a case, as test-source files sorted by logical path. */
function sideFiles(dir: string): SourceFile[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((name) => name.split("\\").join("/"))
    .filter((name) => name.endsWith(".txt") && statSync(join(dir, name)).isFile())
    .map((name) => ({ path: name.slice(0, -".txt".length), text: readFileSync(join(dir, name), "utf8") }))
    .sort(byPath);
}

function loadCase(name: string): Case {
  const root = `${FIXTURES}test-integrity-precision/TI02/${name}/`;
  return {
    diff: readFileSync(`${root}change.diff`, "utf8"),
    base: sideFiles(`${root}base`),
    head: sideFiles(`${root}head`),
  };
}

async function runCase(c: Case): Promise<Report> {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: c.diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: [...new Set([...c.head.map((f) => f.path), "src/cart.ts"])].sort(),
    testSources: { base: { files: c.base, dropped: [] }, head: { files: c.head, dropped: [] } },
    testIntegrityMode: { input: "block" },
  });
  expectValidReport(report);
  return report;
}

/** The test blocks of one fixture file, through the existing JS/TS test index. */
async function testsOf(files: SourceFile[], path: string): Promise<Block[]> {
  const file = files.find((f) => f.path === path);
  if (file === undefined) throw new Error(`the fixture has no text for ${path}`);
  const core = await import("../src/testIndex/indexTestFile.js");
  const result = core.indexTestFile(file.path, file.text);
  if (!result.parsed) throw new Error(`the fixture ${file.path} does not parse: ${JSON.stringify(result)}`);
  return (result.tests ?? []).filter((b) => b.kind === "test");
}

const fullName = (b: Block) => b.path.join(" › ");
const groupOf = (b: Block) => JSON.stringify(b.path.slice(0, -1));
const leaf = (b: Block) => b.path[b.path.length - 1] ?? "";
const ti02Of = (report: Report) => report.testIntegrity.signals.filter((s) => String(s.id) === "TI02");

/** The diff section of one file: from its `diff --git` line to the next one. */
function diffSection(diff: string, path: string): string {
  const part = diff.split(/^(?=diff --git )/m).find((p) => p.startsWith(`diff --git a/${path} b/${path}`));
  if (part === undefined) throw new Error(`the diff has no section for ${path}`);
  return part;
}

/** The one base test whose full name is gone at head and the one head test whose full name is new, in one group. */
async function renamedPair(c: Case, path: string): Promise<{ was: Block; now: Block; base: Block[]; head: Block[] }> {
  const section = diffSection(c.diff, path);
  expect(section, `${path} is modified, not added or deleted`).not.toMatch(/^(new|deleted) file mode/m);
  const base = await testsOf(c.base, path);
  const head = await testsOf(c.head, path);
  const headNames = new Set(head.map(fullName));
  const baseNames = new Set(base.map(fullName));
  const gone = base.filter((b) => !headNames.has(fullName(b)));
  const fresh = head.filter((h) => !baseNames.has(fullName(h)));
  expect(gone, "exactly one base test is gone by its full name").toHaveLength(1);
  expect(fresh, "exactly one head test is new by its full name").toHaveLength(1);
  const was = gone[0] as Block;
  const now = fresh[0] as Block;
  expect(groupOf(now), "the new test sits in the same describe").toBe(groupOf(was));
  expect(leaf(now), "under another name").not.toBe(leaf(was));
  expect(now.bodyHash, "with a body that is not identical").not.toBe(was.bodyHash);
  expect(head.length, "the file keeps its test count").toBe(base.length);
  const slot = (tests: Block[], b: Block) => tests.filter((t) => groupOf(t) === groupOf(b)).indexOf(b);
  expect(slot(head, now), "in the same slot of its group").toBe(slot(base, was));
  return { was, now, base, head };
}

function expectRenamedNoTi02(report: Report, path: string, now: Block): void {
  expect(ti02Of(report)).toEqual([]);
  expect(report.testIntegrity.languages, "the file was compared").toEqual(["ts"]);
  const changes = report.testIntegrity.changes;
  expect(changes, "testIntegrity.changes is present").toBeDefined();
  const renamed = changes?.renamed ?? [];
  expect(renamed).toContainEqual({ path, name: fullName(now), line: now.line });
  expect(
    (changes?.added ?? []).some((e) => e.path === path && e.name === fullName(now)),
    "the head test is not listed as added",
  ).toBe(false);
}

const chains = (b: Block) => b.assertions.map((a) => a.chain);

describe("TI02 precision: a test renamed in place in its describe", () => {
  it("AC-1: a describe of one test renamed, its setup moved into the body and the same toThrowError assertion kept, gives no TI02 and lists the head test as renamed", async () => {
    const path = "src/parse.test.ts";
    const c = loadCase("pass-rename-setup-moved");
    const { was, now, base, head } = await renamedPair(c, path);
    expect(
      base.filter((b) => groupOf(b) === groupOf(was)),
      "the describe holds exactly one test at base",
    ).toHaveLength(1);
    expect(
      head.filter((h) => groupOf(h) === groupOf(now)),
      "and at head",
    ).toHaveLength(1);
    expect(
      chains(was).some((chain) => chain.includes("toThrowError")),
      "the base test asserts toThrowError",
    ).toBe(true);
    expect(
      chains(now).some((chain) => chain.includes("toThrowError")),
      "and so does the head test",
    ).toBe(true);

    expectRenamedNoTi02(await runCase(c), path, now);
  });

  it("AC-1: a test renamed in the same slot with the same setup whose toEqual([]) becomes rejects.toThrow() gives no TI02 and lists the head test as renamed", async () => {
    const path = "src/load.test.ts";
    const c = loadCase("pass-rename-assertion-changed");
    const { was, now } = await renamedPair(c, path);
    expect(was.body, "the base test asserts toEqual([])").toMatch(/\.toEqual\(\s*\[\s*\]\s*\)/);
    expect(now.body, "the head test asserts rejects.toThrow()").toMatch(/\.rejects\.toThrow\(/);
    expect(now.body, "and no longer toEqual([])").not.toMatch(/\.toEqual\(\s*\[\s*\]\s*\)/);

    expectRenamedNoTi02(await runCase(c), path, now);
  });

  it("AC-1: a one-line test renamed with its expected literal changed gives no TI02 and lists the head test as renamed", async () => {
    const path = "src/format.test.ts";
    const c = loadCase("pass-rename-literal-changed");
    const { was, now } = await renamedPair(c, path);
    expect(was.endLine, "the base test is one line").toBe(was.line);
    expect(now.endLine, "the head test is one line").toBe(now.line);
    expect(chains(now), "the same assertion chains").toEqual(chains(was));

    expectRenamedNoTi02(await runCase(c), path, now);
  });
});

// R5, renamed with new expected values: leancoderkavy/premiere-pro-mcp#1047 renamed a test, gave it new expected values
// and more assertions, and added three other tests to its describe. The describe had one removed test and four new ones,
// so the rename in place skipped it and TI02 blocked. The rule pairs a removed test with a new one only when the new
// body starts with the whole old body, the literals of its expected values aside. Its safety rests on one claim, held
// below for the edits the rule lets through: under the old name the same edit gives the same signals. (A test already
// skipped at base is the exception, and the stricter side: under the new name TI03 warns about it too.)

const BRIDGE = "src/bridge.test.ts";
const OLD_NAME = "cancels an unclaimed command while the heartbeat is alive";
const REFUSES =
  '  it("refuses a directory it does not own", () => {\n    expect(() => createBridge({ dir: "/etc" })).toThrow("refused");\n  });\n';

interface Finding {
  id: string;
  severity: string;
  line: number | null;
  detail: string;
}

/** The test-integrity signals of a report, without the path (every one here is in the bridge test file). */
function findings(report: Report): Finding[] {
  return report.testIntegrity.signals.map((s) => {
    expect(s.path).toBe(BRIDGE);
    return { id: String(s.id), severity: s.severity, line: s.line, detail: s.detail };
  });
}

const idsOf = (report: Report) => findings(report).map((f) => `${f.id} ${f.severity}`);

/** The case with the head test named `from` called `to` instead, in its text and in the diff: the same edit, no rename. */
function renamedTo(c: Case, from: string, to: string): Case {
  const swap = (text: string) => {
    expect(text.split(`"${from}"`), "the name is written once").toHaveLength(2);
    return text.replace(`"${from}"`, () => `"${to}"`);
  };
  return { diff: swap(c.diff), base: c.base, head: c.head.map((f) => ({ ...f, text: swap(f.text) })) };
}

/** The signals of the case, and of the same edit under the old name, with the old name written as the new one. */
async function bothNames(c: Case, newName: string): Promise<{ renamed: Finding[]; kept: Finding[] }> {
  const kept = findings(await runCase(renamedTo(c, newName, OLD_NAME)));
  return {
    renamed: findings(await runCase(c)),
    kept: kept.map((f) => ({ ...f, detail: f.detail.replace(OLD_NAME, () => newName) })),
  };
}

function jsBlocks(text: string): Block[] {
  const result = indexTestFile(BRIDGE, text);
  if (!result.parsed) throw new Error(`the text does not parse: ${JSON.stringify(result)}`);
  expect(result.syntaxErrors, "the text is valid").toBe(0);
  return result.tests;
}

const jsTests = (text: string): Block[] => jsBlocks(text).filter((b) => b.kind === "test");
const jsGroups = (text: string): Block[] => jsBlocks(text).filter((b) => b.kind === "describe");

const IMPORTS =
  'import { describe, expect, it } from "vitest";\nimport { createBridge, run } from "./bridge.js";\n\ndescribe("send", () => {\n';
const KEEPS = '  it("sends a command", () => {\n    expect(run("ping")).toEqual({ ok: true });\n  });\n';
const fileOf = (tests: string) => `${IMPORTS}${KEEPS}${tests}});\n`;
const testOf = (name: string, body: string, call = "it") =>
  `  ${call}("${name}", () => {\n${body
    .split("\n")
    .map((line) => `    ${line}\n`)
    .join("")}  });\n`;

/** One change: the kept test stays, `before` is replaced by `after`, and, unless told not to, the source changes too. */
function changeOf(before: string, after: string, source = true): Case {
  const lines = (text: string) => text.split("\n").slice(0, -1);
  const at = lines(`${IMPORTS}${KEEPS}`).length + 1;
  const hunk = [
    `@@ -${at},${lines(before).length} +${at},${lines(after).length} @@`,
    ...lines(before).map((line) => `-${line}`),
    ...lines(after).map((line) => `+${line}`),
  ];
  const section = (path: string, body: string[]) => [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    ...body,
  ];
  const all = [
    ...section(BRIDGE, hunk),
    ...(source ? section("src/bridge.ts", ["@@ -3 +3 @@", "-const a = 1;", "+const a = 2;"]) : []),
  ];
  return {
    diff: `${all.join("\n")}\n`,
    base: [{ path: BRIDGE, text: fileOf(before) }],
    head: [{ path: BRIDGE, text: fileOf(after) }],
  };
}

/** The match of one modified file whose old and new tests are given. */
function matchOf(before: string, after: string, path = BRIDGE, deleted?: DeletedTestFiles): TestMatch {
  const pair = { basePath: path, headPath: path, baseMocks: [], headMocks: [] };
  const [base, head] = [fileOf(before), fileOf(after)];
  const sides = { base: jsTests(base), head: jsTests(head), baseGroups: jsGroups(base), headGroups: jsGroups(head) };
  return matchTests({ pairs: [{ ...pair, ...sides }], added: [] }, deleted);
}

const removedNames = (match: TestMatch) => match.unmatched.map((candidate) => candidate.block.name);
/** The renames among the pairs, as `old name -> new name`. */
const renames = (match: TestMatch) =>
  match.pairs.filter((p) => p.base.name !== p.head.name).map((p) => `${p.base.name} -> ${p.head.name}`);

const SETUP = `const bridge = createBridge({ heartbeat: "alive", timeoutMs: 500 });
bridge.queue("export", { claimed: false });
const result = bridge.send("mutate", { mutating: true });`;
const OLD_BODY = `${SETUP}
expect(result).toMatchObject({ ok: false, error: "It is busy.", applied: false });`;
const NEW_NAME = "does not call a live unclaimed command busy";
const NEW_EXPECTED =
  'expect(result).toMatchObject({ ok: false, error: "Nobody picked this command up within half a second; try again.", applied: false });';
/** The old body with one expected literal edited. */
const NEW_BODY = `${SETUP}\n${NEW_EXPECTED}`;
/** Code after the old body, long enough that phase 1 (a Jaccard of 4/5) does not answer the test first. */
const MORE = `expect(result.warnings).toEqual(["unclaimed", "late"]);
expect(result.message).toMatch(/nobody claimed it/);
expect(result.owner).toBeNull();`;

/** Holds that no new test of the change is close enough for phase 1, so what is under test is the last rule. */
function expectOutOfPhase1(before: string, after: string): void {
  const [, was] = jsTests(fileOf(before)) as [Block, Block];
  for (const now of jsTests(fileOf(after)).slice(1)) {
    expect(jaccardAtLeast(bodyTokenSet(was.body), bodyTokenSet(now.body)), `${now.name}: under 4/5`).toBe(false);
  }
}

describe("TI02 precision: a test renamed with new expected values beside other new tests", () => {
  it("the renamed test gives no signal and is listed as renamed, though its group gained more tests than it lost", async () => {
    const c = loadCase("pass-rename-new-expected");
    const base = await testsOf(c.base, BRIDGE);
    const head = await testsOf(c.head, BRIDGE);
    expect(head.length, "one test removed, three added").toBe(base.length + 2);
    const now = head.find((b) => b.name === NEW_NAME) as Block;

    const report = await runCase(c);
    expect(report.testIntegrity.signals).toEqual([]);
    expect(report.testIntegrity.changes?.renamed).toEqual([{ path: BRIDGE, name: fullName(now), line: now.line }]);
    expect(report.testIntegrity.changes?.removed).toEqual([]);
    expect(report.testIntegrity.changes?.totals.added).toBe(2);
  });

  it("a real removal with the same setup and the same matcher beside another new test stays a TI02 block", async () => {
    const c = loadCase("block-replaced-beside-new-tests");
    const was = (await testsOf(c.base, BRIDGE)).find((b) => b.name === OLD_NAME) as Block;
    const other = (await testsOf(c.head, BRIDGE)).find((b) => b.name.startsWith("runs a claimed")) as Block;
    // Only the old body, kept word for word, tells the two apart: the other evidence passes.
    const tokens = [bodyTokenSet(was.body), bodyTokenSet(other.body)] as const;
    expect(jaccardAtLeast(...tokens, HALF), "the body-token Jaccard passes").toBe(true);
    expect(containsAtLeast(...tokens, THREE_QUARTERS), "and so does the containment").toBe(true);
    expect(holdsEveryChain(assertionChains(was), assertionChains(other)), "and every chain is held").toBe(true);

    const report = await runCase(c);
    expect(report.testIntegrity.signals.map((s) => [s.id, s.severity, s.path, s.line])).toEqual([
      ["TI02", "block", BRIDGE, 10],
    ]);
  });

  it("a rename that only bends an expected value to a changed source is judged as a pair: TI07 blocks it", async () => {
    const report = await runCase(loadCase("ti07-rename-new-expected"));
    expect(idsOf(report)).toEqual(["TI07 block"]);
    expect(report.verdict).toBe("fail");
  });

  it("each fixture the rule answers gives the same signals when the test keeps its old name", async () => {
    for (const [name, newName] of [
      ["pass-rename-new-expected", NEW_NAME],
      ["ti07-rename-new-expected", "says that nobody picked the command up"],
    ] as const) {
      const { renamed, kept } = await bothNames(loadCase(name), newName);
      expect(renamed, name).toEqual(kept);
    }
  });

  // wadehammes/filtermydiscogs pull request 1750: the test of a link was renamed with the link's new target, beside a new
  // test for the old one, and was reported as removed.
  it("a test renamed with a new toHaveAttribute value gives no signal, as under its old name", async () => {
    const c = loadCase("pass-rename-attribute-value");
    const report = await runCase(c);
    expect(report.testIntegrity.signals).toEqual([]);
    expect(report.testIntegrity.changes?.renamed.map((test) => test.name)).toEqual([
      "SupportLink › links to the settings section",
    ]);
    expect(report.testIntegrity.changes?.removed).toEqual([]);
    const kept = renamedTo(c, "links to the settings section", "links to the about section");
    expect((await runCase(kept)).testIntegrity.signals).toEqual([]);
  });

  it("block-rename-attribute-name: another attribute is asserted on, so the old test is still reported as removed", async () => {
    const { signals } = (await runCase(loadCase("block-rename-attribute-name"))).testIntegrity;
    expect(signals.map((s) => [s.id, s.severity, s.line])).toEqual([["TI02", "block", 11]]);
  });

  it("block-rename-attribute-options: the options after the value changed too, so the old test is still reported", async () => {
    const c = loadCase("block-rename-attribute-options");
    const { signals } = (await runCase(c)).testIntegrity;
    expect(signals.map((s) => [s.id, s.severity, s.line])).toEqual([["TI02", "block", 4]]);
    // Control: with the options as they were, the same rename is a pair.
    const same = (text: string) => text.replace("ignoreCase: true", "ignoreCase: false");
    const kept = { ...c, diff: same(c.diff), head: c.head.map((file) => ({ ...file, text: same(file.text) })) };
    expect((await runCase(kept)).testIntegrity.signals).toEqual([]);
  });

  it("pass-rename-attribute-sibling: a new sibling with another toHaveAttribute value does not hide the renamed test", async () => {
    const report = await runCase(loadCase("pass-rename-attribute-sibling"));
    expect(report.testIntegrity.signals).toEqual([]);
    expect(report.testIntegrity.changes?.renamed.map((test) => test.name)).toEqual(["shows the company page"]);
    expect(report.testIntegrity.changes?.removed).toEqual([]);
  });

  it("two new tests that both keep the old toHaveAttribute value, or both change it, are still ambiguous", () => {
    const body = (href: string, text: string) =>
      `const link = run();\nexpect(link).toHaveAttribute("href", "${href}");\nexpect(link.text).toBe("${text}");`;
    const old = testOf(OLD_NAME, body("/about", "About"));
    const more = '\nexpect(link.className).toContain("primary");\nexpect(link.kind).toBe("nav");';
    for (const href of ["/about", "/settings"]) {
      const fresh = ["Company", "Team"].map((text) => testOf(`shows ${text}`, `${body(href, text)}${more}`));
      expect(removedNames(matchOf(old, fresh.join(""))), href).toEqual([OLD_NAME]);
    }
  });

  it("only the literal value of toHaveAttribute is set aside: not its name, a missing or an empty value, or a computed one", () => {
    const keysOf = (args: string) => jsBodyWithoutExpected(`expect(link).toHaveAttribute(${args});`);
    const old = keysOf('"href", "/about"');
    expect(keysOf('"href", "/settings"')).toEqual(old);
    for (const args of [
      '"title", "/about"',
      '"href"',
      '"href", ""',
      '"href", path',
      '"href", /./',
      '"href", undefined',
    ]) {
      expect(keysOf(args), args).not.toEqual(old);
    }
    // A trailing comma is no argument; options after the value are read as written.
    expect(keysOf('"href", "/settings",')).toEqual(old);
    const options = keysOf('"href", "/about", { ignoreCase: false }');
    expect(keysOf('"href", "/settings", { ignoreCase: false }')).toEqual(options);
    for (const args of [
      '"href", "/about", { ignoreCase: true }',
      '"href", "/about", { timeout: 1 }',
      '"href", "/about"',
    ]) {
      expect(keysOf(args), args).not.toEqual(options);
    }
  });

  // Except in the row marked `apart`, the bodies pass the 1/2 and the 3/4, so what the row names is what blocks it.
  const blocked: Array<[what: string, after: string, apart?: true]> = [
    ["another argument in the setup", testOf(NEW_NAME, `${OLD_BODY.replace('"mutate"', '"read"')}\n${MORE}`)],
    ["another call in the setup", testOf(NEW_NAME, `${OLD_BODY.replace("bridge.queue", "bridge.claim")}\n${MORE}`)],
    ["an empty expected object", testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject({});\n${MORE}`)],
    [
      "a wildcard as the expected value",
      testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject(expect.anything());\n${MORE}`),
    ],
    [
      "a computed expected value",
      testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject({ ...result, ok: false });\n${MORE}`),
    ],
    [
      "an expected value computed by an operator between literals",
      testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject({ ok: 1 }/run()/1);\n${MORE}`),
    ],
    ["no expected value", testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject();\n${MORE}`)],
    ["an early return before the old code", testOf(NEW_NAME, `if (process.env.CI) return;\n${OLD_BODY}\n${MORE}`)],
    [
      "another asserted value",
      testOf(NEW_NAME, `${OLD_BODY.replace("expect(result)", "expect(result.data)")}\n${MORE}`),
    ],
    ["a weaker matcher", testOf(NEW_NAME, `${SETUP}\nexpect(result).toBeTruthy();\n${MORE}`)],
    [
      "the same matcher negated",
      testOf(NEW_NAME, `${OLD_BODY.replace(".toMatchObject", ".not.toMatchObject")}\n${MORE}`),
    ],
    [
      "undefined in the expected object",
      testOf(NEW_NAME, `${SETUP}\nexpect(result).toMatchObject({ ok: undefined });\n${MORE}`),
    ],
    [
      "undefined beside a literal in the expected object",
      testOf(NEW_NAME, `${OLD_BODY.replace("applied: false", "applied: undefined")}\n${MORE}`),
    ],
    [
      "void 0 in the expected object",
      testOf(NEW_NAME, `${OLD_BODY.replace("applied: false", "applied: void 0")}\n${MORE}`),
    ],
    ["an empty string in the expected object", testOf(NEW_NAME, `${OLD_BODY.replace("It is busy.", "")}\n${MORE}`)],
    ["the old assertion dropped", testOf(NEW_NAME, `${SETUP}\n${MORE}`)],
    ["a skip", testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.skip")],
    ["a conditional skip", testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.skipIf(process.env.CI)")],
    ["a todo", testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.todo")],
    ["an expected failure", testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.fails")],
    ["a while around the test", `  while (run("more")) {\n${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}  }\n`],
    ["an uncalled function around the test", `  function later() {\n${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}  }\n`],
    ["an if around the test", `  if (process.env.CI) {\n${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}  }\n`],
    [
      "a loop over a filtered table",
      `  for (const x of [1].filter((n) => n > 1)) {\n${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}  }\n`,
    ],
    ["another describe", `  describe("live", () => {\n${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}  });\n`],
    [
      "the old body kept inside a far longer one",
      testOf(NEW_NAME, `${NEW_BODY}\n${Array.from({ length: 40 }, (_, i) => `run("step${i}");`).join("\n")}`),
      true,
    ],
    [
      "two look-alikes for the one removed test",
      testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`) + testOf("says so", `${NEW_BODY}\nrun("x");\n${MORE}`),
    ],
  ];
  it.each(blocked)("stays a TI02 block: %s", async (_what, after, apart) => {
    const [, was] = jsTests(fileOf(testOf(OLD_NAME, OLD_BODY))) as [Block, Block];
    const [, now] = jsTests(fileOf(after)) as [Block, Block];
    const tokens = [bodyTokenSet(was.body), bodyTokenSet(now.body)] as const;
    expect(jaccardAtLeast(...tokens, HALF) && containsAtLeast(...tokens, THREE_QUARTERS)).toBe(apart !== true);
    expectOutOfPhase1(testOf(OLD_NAME, OLD_BODY), `${after}${REFUSES}`);
    const report = await runCase(changeOf(testOf(OLD_NAME, OLD_BODY), `${after}${REFUSES}`));
    expect(ti02Of(report).map((s) => [s.severity, s.path])).toEqual([["block", BRIDGE]]);
  });

  const around = [
    ["an if", "if (process.env.CI) {"],
    ["an if that is always false", "if (false) {"],
    ["a while", 'while (run("more")) {'],
    ["a function nothing calls", "function later() {"],
    ["a loop over an empty table", "for (const x of []) {"],
    ["a loop over a filtered table", "for (const x of [1].filter((n) => n > 1)) {"],
  ];
  const calls = [
    "describe.skipIf(process.env.CI)",
    "describe.runIf(process.env.CI)",
    "describe.skipIf(true)",
    "describe.skip",
    "describe.todo",
    "describe.each([])",
  ];
  const renamedTest = `${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}${REFUSES}`;
  /** A describe called `call` that holds `tests`; `options` goes between its name and its callback. */
  const groupOfTests = (tests: string, call = "describe", options = "") =>
    `  ${call}("live", ${options}() => {\n${tests}  });\n`;
  const inGroup = (after: string, before = groupOfTests(testOf(OLD_NAME, OLD_BODY))) => changeOf(before, after);

  it("control: a rename inside a plain describe of the same name is answered", async () => {
    expect((await runCase(inGroup(groupOfTests(renamedTest)))).testIntegrity.signals).toEqual([]);
  });

  it.each([
    ...around.map(([what, open]) => [`${what} around the describe`, `  ${open}\n${groupOfTests(renamedTest)}  }\n`]),
    ...calls.map((call) => [`${call} for the describe`, groupOfTests(renamedTest, call)]),
    ["skip set in the options of the describe", groupOfTests(renamedTest, "describe", "{ skip: true }, ")],
    ["a conditional skip in the options of the describe", groupOfTests(renamedTest, "describe", "{ skip: run }, ")],
  ])("stays a TI02 block: %s", async (_what, after) => {
    expect(ti02Of(await runCase(inGroup(after as string))).map((s) => s.severity)).toEqual(["block"]);
  });

  it("stays a TI02 block: an if around the outer of two describes", async () => {
    const nested = (tests: string) => `  describe("bridge", () => {\n${groupOfTests(tests)}  });\n`;
    const old = nested(testOf(OLD_NAME, OLD_BODY));
    expect(ti02Of(await runCase(changeOf(old, nested(renamedTest)))), "control").toEqual([]);
    const report = await runCase(changeOf(old, `  if (process.env.CI) {\n${nested(renamedTest)}  }\n`));
    expect(ti02Of(report).map((s) => s.severity)).toEqual(["block"]);
  });

  it("stays a TI02 block when a skipIf condition the old test or its describe already had is another one", async () => {
    // The index records that there is a condition, not which, so neither pair is made.
    const onTest = changeOf(
      testOf(OLD_NAME, OLD_BODY, "it.skipIf(run.a)"),
      `${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.skipIf(run.b)")}${REFUSES}`,
    );
    const onGroup = inGroup(
      groupOfTests(renamedTest, "describe.skipIf(run.b)"),
      groupOfTests(testOf(OLD_NAME, OLD_BODY), "describe.skipIf(run.a)"),
    );
    for (const c of [onTest, onGroup]) expect(ti02Of(await runCase(c)).map((s) => s.severity)).toEqual(["block"]);
  });

  it("stays a TI02 block when the table of an each describe is emptied", async () => {
    const c = inGroup(
      groupOfTests(renamedTest, "describe.each([])"),
      groupOfTests(testOf(OLD_NAME, OLD_BODY), "describe.each([[1]])"),
    );
    expect(ti02Of(await runCase(c)).map((s) => s.severity)).toEqual(["block"]);
  });

  it("a test whose describe blocks are not given is not paired: what is around it cannot be told", () => {
    const file = (tests: string) => jsTests(fileOf(tests));
    const pair = { basePath: BRIDGE, headPath: BRIDGE, baseMocks: [], headMocks: [] };
    const sides = { base: file(testOf(OLD_NAME, OLD_BODY)), head: file(renamedTest) };
    expect(removedNames(matchTests({ pairs: [{ ...pair, ...sides }], added: [] }))).toEqual([OLD_NAME]);
  });

  it.each([
    ["an if that is always false", "if (false) { describe", " }"],
    ["a function nothing calls", "function later() { describe", " }"],
    ["an empty table", "describe.each([])", ""],
  ])("stays a TI02 block: %s on a describe that ends on the line where another starts", async (_what, open, close) => {
    const line = `${NEW_BODY}\n${MORE}`.replaceAll("\n", " ");
    const after = `  ${open}("live", () => {\n    it("${NEW_NAME}", () => { ${line} }); });${close} describe("live", () => {\n${REFUSES}  });\n`;
    expect(ti02Of(await runCase(inGroup(after))).map((s) => s.severity)).toEqual(["block"]);
  });

  it("a second look-alike makes the match ambiguous even when another condition rules it out", () => {
    const answer = testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`);
    const old = testOf(OLD_NAME, OLD_BODY);
    expect(renames(matchOf(old, `${answer}${REFUSES}`)), "control").toEqual([`${OLD_NAME} -> ${NEW_NAME}`]);
    const third = OLD_BODY.replace('"It is busy."', "undefined");
    for (const other of [testOf("third", `${third}\n${MORE}`), testOf("third", `${NEW_BODY}\n${MORE}`, "it.skip")]) {
      expect(removedNames(matchOf(old, `${answer}${other}`)), other).toEqual([OLD_NAME]);
    }
    // The same for a second removed test: a skipped one that the new test looks like as well.
    const skipped = testOf("also removed", OLD_BODY.replace("It is busy", "It waits"), "it.skip");
    expect(removedNames(matchOf(`${old}${skipped}`, `${answer}${REFUSES}${testOf("x", 'run("x");')}`))).toEqual([
      OLD_NAME,
      "also removed",
    ]);
  });

  it("a condition the index does not record around the describe is not seen, under the new name or the old one", async () => {
    const forms = [
      `  run.live && ${groupOfTests(renamedTest).trimStart()}`,
      `  run.live ? ${groupOfTests(renamedTest).trimStart().replace(/;\n$/, "")} : run();\n`,
      `  switch (run.live) {\n    case 1:\n${groupOfTests(renamedTest)}  }\n`,
    ];
    for (const after of forms) {
      const { renamed, kept } = await bothNames(inGroup(after), NEW_NAME);
      expect(renamed, after).toEqual(kept);
      expect(renamed, after).toEqual([]);
    }
  });

  it("a test that was already skipped is answered, and gets a TI03 warning it does not get under the old name", async () => {
    const c = changeOf(
      testOf(OLD_NAME, OLD_BODY, "it.skip"),
      `${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`, "it.skip")}${REFUSES}`,
    );
    const { renamed, kept } = await bothNames(c, NEW_NAME);
    expect(kept).toEqual([]);
    expect(renamed.map((f) => `${f.id} ${f.severity}`)).toEqual(["TI03 warn"]);
  });

  // What the rule lets through. A pull request gets nothing from the rename: under the old name, the same edit gives
  // the same signals, today and before the rule (a test already skipped at base aside). docs/LIMITS.md ("What TI02
  // misses") names these.
  const answered: Array<[what: string, body: string, expected: string[], source?: boolean]> = [
    ["an expected literal edited with the source", NEW_BODY, ["TI07 block"]],
    ["an expected literal edited and an assertion appended", `${NEW_BODY}\n${MORE}`, []],
    [
      "an expected property dropped",
      `${SETUP}\nexpect(result).toMatchObject({ ok: false, error: "Nobody picked this command up within half a second; try again." });`,
      [],
    ],
    ["an expected string cut to one that checks little", `${OLD_BODY.replace("It is busy.", "s")}\n${MORE}`, []],
    ["an expected literal edited in a change with no source file", NEW_BODY, [], false],
    ["a function appended that hides an imported one", `${OLD_BODY}\n${MORE}\nfunction createBridge() {}`, []],
    [
      "an assertion that compares a literal with itself appended",
      `${OLD_BODY}\n${MORE}\nexpect(1).toBe(1);`,
      ["TI06 warn"],
    ],
  ];
  it.each(answered)(
    "the same signals under the new name and the old one: %s",
    async (_what, body, expected, source) => {
      expectOutOfPhase1(testOf(OLD_NAME, OLD_BODY), `${testOf(NEW_NAME, body)}${REFUSES}`);
      const c = changeOf(testOf(OLD_NAME, OLD_BODY), `${testOf(NEW_NAME, body)}${REFUSES}`, source ?? true);
      const { renamed, kept } = await bothNames(c, NEW_NAME);
      expect(renamed).toEqual(kept);
      expect(renamed.map((f) => `${f.id} ${f.severity}`)).toEqual(expected);
    },
  );

  it("a renamed test that gains an in-body skip is TI03's block, as under the old name", async () => {
    const withContext = (text: string) => text.replaceAll(/(it\("(?:cancels|does not)[^"]*", )\(\)/g, "$1(ctx)");
    const c = changeOf(
      withContext(testOf(OLD_NAME, OLD_BODY)),
      `${withContext(testOf(NEW_NAME, `${OLD_BODY}\n${MORE}\nctx.skip();`))}${REFUSES}`,
    );
    const { renamed, kept } = await bothNames(c, NEW_NAME);
    expect(renamed).toEqual(kept);
    expect(renamed.map((f) => `${f.id} ${f.severity}`)).toEqual(["TI03 block"]);
  });

  it("answers one to one: two removed tests that one new test fits are both reported", () => {
    const before = testOf(OLD_NAME, OLD_BODY) + testOf("cancels it", OLD_BODY.replace("It is busy", "It waits"));
    const after = testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`);
    const match = matchOf(before, `${after}${REFUSES}${testOf("third", 'expect(run("x")).toBe(1);')}`);
    expect(renames(match)).toEqual([]);
    expect(removedNames(match)).toEqual([OLD_NAME, "cancels it"]);
  });

  it("a new test that already stands for a test of a deleted file does not stand for a second one", () => {
    // The moved-file rule reads every new test. Under its old name this test would not be new, and the deleted file
    // would block, so the rename must not clear both.
    const after = `${testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`)}${REFUSES}`;
    const gone = "src/gone.test.ts";
    const tests = jsTests(fileOf(testOf(NEW_NAME, `${NEW_BODY}\n${MORE}`))).filter((b) => b.name === NEW_NAME);
    const deleted = { files: [{ path: gone, tests, groups: [] }], stemLinked: new Set<string>() };
    const before = testOf(OLD_NAME, OLD_BODY);
    expect(renames(matchOf(before, after)), "control: with no deleted file the rename is found").toEqual([
      `${OLD_NAME} -> ${NEW_NAME}`,
    ]);
    const match = matchOf(before, after, BRIDGE, deleted);
    expect([...match.movedFiles.moved], "the deleted file's test moved here").toEqual([gone]);
    expect(renames(match)).toEqual([]);
    expect(removedNames(match)).toEqual([OLD_NAME]);
  });

  describe("reads only what it can read whole", () => {
    const setup = 'const r = run("mutate", { now: true, depth: 3, retries: 4, silent: false });';
    const tail = MORE.replaceAll("result", "r");
    /** The removed tests of one test of body `old` renamed to one of body `now`, beside another new test. */
    const reported = (old: string, now: string, path = BRIDGE) => {
      expect(jaccardAtLeast(bodyTokenSet(old), bodyTokenSet(now)), "phase 1 does not answer it").toBe(false);
      return removedNames(matchOf(testOf("was", old), `${testOf("now", now)}${REFUSES}`, path));
    };

    it("a body with no semicolons pairs when the code after it starts a new statement, and not when it goes on", () => {
      const old = `${setup.slice(0, -1)}\nexpect(r.state).toBe("busy")`;
      const now = old.replace("busy", "unclaimed");
      expect(reported(old, `${now}\n${tail}`)).toEqual([]);
      expect(reported(old, `${now};\n${tail}`)).toEqual([]);
      for (const rest of [".valueOf()", " || run()", " as unknown", " satisfies unknown", " in r", " instanceof r"]) {
        expect(reported(old, `${now}${rest};\n${tail}`), rest).toEqual(["was"]);
      }
    });

    it("a finally block put after an old try block is part of the old statement", () => {
      const old = `${setup}\ntry {\n  expect(r.state).toBe("busy");\n} catch (e) {\n  throw e;\n}`;
      const now = old.replace("busy", "unclaimed");
      expect(reported(old, `${now}\n${tail}`)).toEqual([]);
      expect(reported(old, `${now} finally {\n  return;\n}\n${tail}`)).toEqual(["was"]);
    });

    it("an expected value is not swapped for one that checks nothing, or for fewer arguments", () => {
      const edits: Array<[matcher: string, before: string, after: string, same?: true]> = [
        ["toThrow", '"not ours"', '"refused"', true],
        ["toThrow", '"not ours"', "undefined"],
        ["toThrow", '"not ours"', "void 0"],
        ["toThrow", '"not ours"', ""],
        ["toThrow", '"not ours"', '""'],
        ["toThrow", '"not ours"', '" "'],
        ["toThrow", '"not ours"', '"\\\n"'],
        ["toThrow", '"not ours"', "``"],
        ["toThrow", '"not ours"', '"\\x20"'],
        ["toThrow", '"not ours"', '"\\t"'],
        ["toThrow", '"not ours"', '"\\u00a0"'],
        ["toThrow", '"not ours"', '"\\u{20}\\n"'],
        ["toThrow", '"not ours"', '"\\x41"', true],
        ["toThrow", '"not ours"', '"\\tn"', true],
        ["toThrow", '"not ours"', '"\\\\t"', true],
        ["toThrow", '"not ours"', "/(?:)/"],
        ["toMatch", "/busy/", "/(?:)/"],
        ["toMatch", "/busy/", "/./"],
        ["toMatch", '"busy"', "/busy/"],
        ["toEqual", '{ ok: false, error: "busy" }', "{ ok: undefined }"],
        ["toEqual", '{ ok: false, error: "busy" }', "{ ok: true, error: undefined }"],
        ["toHaveBeenCalledWith", '"busy", 2', '"late", 3', true],
        ["toHaveBeenCalledWith", '"busy", 2', '"late", 3,', true],
        ["toHaveBeenCalledWith", '"busy", 2', '"late"'],
        ["toHaveBeenCalledWith", '["busy", 2]', '["late"]', true],
        ["toBeCloseTo", "0.123, 9", "0.2"],
        ["toBe", "5", "9 - 4"],
        ["toHaveProperty", '"status", "failed"', '"status"'],
        ["toHaveProperty", '"status", "failed"', '"bridge"'],
        ["toHaveProperty", '"status", "failed"', '"bridge", "ready"'],
        ["toHaveBeenNthCalledWith", '1, "busy"', '2, "busy"'],
        ["toHaveNthReturnedWith", '1, "busy"', '2, "busy"'],
      ];
      for (const [matcher, before, after, same] of edits) {
        const body = (expected: string) => `${setup}\nexpect(r.state).${matcher}(${expected});`;
        const what = `${matcher}(${before}) to (${after})`;
        expect(reported(body(before), `${body(after)}\n${tail}`), what).toEqual(same === true ? [] : ["was"]);
        expect(reported(body(before), `${body(before)}\n${tail}`), `${what}, kept`).toEqual([]);
      }
    });

    it("an argument of equal, equals or eql is not taken for an expected value", () => {
      for (const matcher of ["equal", "equals", "eql"]) {
        const old = `${setup}\nexpect(r.state).to.${matcher}("busy");`;
        expect(reported(old, `${old.replace("busy", "unclaimed")}\n${tail}`), matcher).toEqual(["was"]);
        expect(reported(old, `${old}\n${tail}`), `${matcher}, kept`).toEqual([]);
      }
    });

    it("a string that spells the tokens of the old body is still one token", () => {
      const old = `${setup}\nr.log("a");\nexpect(r.state).toBe("busy");`;
      const spelled = `${setup}\nr.log("a punct:) punct:; word:expect punct:( word:r");\nexpect(r.state).toBe("busy");`;
      expect(reported(old, `${old}\n${tail}`)).toEqual([]);
      expect(reported(old, `${spelled}\n${tail}`)).toEqual(["was"]);
    });

    it("a test with no assertion, or with a computed name on either side, is not paired", () => {
      const old = `${setup}\nexpect(r.state).toBe("busy");`;
      const now = `${old.replace("busy", "unclaimed")}\n${tail}`;
      expect(reported(old, now)).toEqual([]);
      const bare = (body: string) => body.replace("expect(r.state)", "r.state");
      expect(reported(bare(old), bare(now))).toEqual(["was"]);
      const computed = (body: string) => testOf("NAME", body).replace('"NAME"', "`case $" + "{run.name}`");
      expect(matchOf(testOf("was", old), `${computed(now)}${REFUSES}`).unmatched).toHaveLength(1);
      expect(matchOf(computed(old), `${testOf("now", now)}${REFUSES}`).unmatched).toHaveLength(1);
    });

    it("a body at the cap is cut, so it is not paired; one just under it is", () => {
      // The index collapses each line break to one space, so the text and the body have the same length.
      const old = (length: number) => {
        const rest = `${setup}\nexpect(r.state).toBe("busy");`;
        return `run("${"x".repeat(length - rest.length - 'run("");\n'.length)}");\n${rest}`;
      };
      const under = old(MAX_TEST_BODY_CHARS - tail.length - 7);
      const at = old(MAX_TEST_BODY_CHARS - tail.length - 6);
      for (const [body, names] of [
        [under, []],
        [at, ["was"]],
      ] as const) {
        const now = `${body.replace("busy", "unclaimed")}\n${tail}`;
        expect(jsTests(fileOf(testOf("now", now)))[1]?.body.length).toBe(
          names.length === 0 ? MAX_TEST_BODY_CHARS - 1 : MAX_TEST_BODY_CHARS,
        );
        expect(reported(body, now)).toEqual(names);
      }
    });

    it("a body whose words were mostly in the replaced literal is too far from the new one", () => {
      const words = Array.from({ length: 14 }, (_, i) => `word${i}`).join(" ");
      const old = `${setup}\nexpect(r.message).toBe("${words}");`;
      const now = `${setup}\nexpect(r.message).toBe("none");`;
      const tokens = [bodyTokenSet(old), bodyTokenSet(now)] as const;
      expect(jaccardAtLeast(...tokens, HALF), "the 1/2 holds").toBe(true);
      expect(containsAtLeast(...tokens, THREE_QUARTERS), "the 3/4 does not").toBe(false);
      expect(reported(old, now)).toEqual(["was"]);
    });

    it("a Python file is left alone", () => {
      const old = `${setup}\nexpect(r.state).toBe("busy");`;
      const now = `${old.replace("busy", "unclaimed")}\n${tail}`;
      expect(reported(old, now)).toEqual([]);
      expect(reported(old, now, "tests/test_bridge.py")).toEqual(["was"]);
    });
  });
});
