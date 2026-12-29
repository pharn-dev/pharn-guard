import { describe, expect, it } from "vitest";
import { trackedFileTest } from "../src/gateInputs.js";
import { parseJunitXml } from "../src/junit/parse.js";
import { parseJunitSources } from "../src/junit/results.js";
import { todoTestIds } from "../src/spec/todo.js";
import type { TestSources } from "../src/testSources.js";
import { measureGrowth, threadCpuMs } from "./growth.js";
import { fixture } from "./helpers.js";
import { found, junitFile, junitText, policyOf, sc02, specCodes } from "./sc02.js";

// CORE-475 (SC02), from the review of #465: a test that never ran is not a pass, whatever its runner writes for it, and a file
// that is not a result of this run never makes the check fail.

const block = { source: "approved" as const, extra: { policy: policyOf("block") } };
const headOf = (files: { path: string; text: string }[]): TestSources => ({
  base: { files: [], dropped: [] },
  head: { files, dropped: [] },
});

describe("GoogleTest: a disabled test", () => {
  const file = junitFile("gtest-disabled");

  it("is read as skipped, by its attributes", () => {
    const parsed = parseJunitXml(file.text, 10);
    expect(parsed.ok && parsed.cases.map((c) => [c.id, c.status])).toEqual([
      ["Auth::RejectsExpiredToken", "passed"],
      ["Auth::DISABLED_AcceptsScope", "skipped"],
    ]);
  });

  it("does not hide a failure, and other values of the attributes mean nothing", () => {
    const status = (attrs: string, child = "") => {
      const parsed = parseJunitXml(`<testsuite><testcase name="t" ${attrs}>${child}</testcase></testsuite>`, 10);
      return parsed.ok ? parsed.cases[0]?.status : parsed.reason;
    };
    expect(status('status="notrun"')).toBe("skipped");
    expect(status('result="suppressed"')).toBe("skipped");
    expect(status('status="notrun"', "<failure/>")).toBe("failed");
    // GoogleTest 1.10 writes GTEST_SKIP() so, with no child.
    expect(status('status="run" result="skipped"')).toBe("skipped");
    expect(status('status="run" result="completed"')).toBe("passed");
    expect(status('status="passed"')).toBe("passed");
  });

  it("fails a block instead of proving its criterion", () => {
    const report = sc02({ AC1: ["Auth::RejectsExpiredToken"], AC2: ["Auth::DISABLED_AcceptsScope"] }, [file], block);
    expect(found(report)).toEqual(["AC2 Auth::DISABLED_AcceptsScope skipped"]);
    expect(report.verdict).toBe("fail");
  });
});

describe("a `todo` test that its reporter writes like a pass", () => {
  const twice = (name: string) => `${name}::${name}`;
  const TODO = twice("auth rejects an expired token");
  const source = (body: string, path = "test/auth.test.ts") => headOf([{ path, text: body }]);
  const run = (testSources: TestSources | undefined, tests: string[], files = [junitFile("jest-todo")]) =>
    found(sc02({ AC1: tests }, files, { ...block, extra: { ...block.extra, testSources } }));
  const DESCRIBED = 'describe("auth", () => { test("accepts a token", run); test.todo("rejects an expired token"); });';

  it("jest: is skipped when the changed test file holds it as a todo", () => {
    expect(run(source(DESCRIBED), [TODO])).toEqual([`AC1 ${TODO} skipped`]);
    const alone = twice("rejects an expired token");
    const files = [
      junitText(
        `<testsuite><testcase classname="${alone.split("::")[0]}" name="${alone.split("::")[0]}"/></testsuite>`,
      ),
    ];
    expect(run(source('it.todo("rejects an expired token")'), [alone], files)).toEqual([`AC1 ${alone} skipped`]);
    expect(run(source('it("rejects an expired token", run)'), [alone], files)).toEqual([]);
  });

  it("is told apart from a test whose id ends in the same words", () => {
    const others = [twice("auth accepts a token"), twice("auth admin rejects an expired token")];
    expect(run(source(DESCRIBED), others)).toEqual([]);
    // A top-level todo with the same title as a test inside a describe is another test.
    expect(run(source('test.todo("rejects an expired token")'), [TODO])).toEqual([]);
  });

  it("matches the ids other templates and reporters write, and only for its own file", () => {
    const junit = (classname: string, name: string) => [
      junitText(`<testsuite><testcase classname="${classname}" name="${name}"/></testsuite>`),
    ];
    const title = "rejects an expired token";
    const result = (classname: string, name: string) =>
      run(source(DESCRIBED), [`${classname}::${name}`], junit(classname, name)).length;
    expect(result("auth", title)).toBe(1);
    expect(result("test/auth.test.ts", `auth › ${title}`)).toBe(1);
    expect(result("auth.test.ts", `auth - ${title}`)).toBe(1);
    expect(result("packages/a/test/auth.test.ts", `auth ${title}`)).toBe(1);
    expect(result("test/other.test.ts", `auth › ${title}`)).toBe(0);
    expect(result("reauth", title)).toBe(0);
    expect(result("auth", `never ${title}`)).toBe(0);
  });

  it("keeps the marks of a name apart from what a reporter puts between names", () => {
    const pass = (...names: string[]) => [
      junitText(`<testsuite>${names.map((n) => `<testcase classname="${n}" name="${n}"/>`).join("")}</testsuite>`),
    ];
    const todo = (suite: string) => source(`describe("${suite}", () => { test.todo("t"); });`);
    expect(run(todo("auth-"), [twice("auth- t")], pass("auth- t"))).toEqual([`AC1 ${twice("auth- t")} skipped`]);
    for (const suite of ["math:", "GET /", "The parser."]) {
      expect(run(todo(suite), [twice(`${suite} t`)], pass(`${suite} t`)), suite).toHaveLength(1);
    }
    expect(run(todo(""), [twice("t")], pass("t"))).toHaveLength(1);
    // A mark without a space on both sides belongs to a name: these are tests of their own.
    const others = ["a.t", "a:t", "a/t", "a -t", "a- t"];
    expect(run(todo("a"), others.map(twice), pass(...others))).toEqual([]);
    // `a-t` twice is what jest-junit's README writes for the todo, unless the file has a test of that name.
    const both = source('describe("a", () => { test.todo("t"); }); test("a-t", run);');
    expect(run(todo("a"), [twice("a-t")], pass("a-t"))).toHaveLength(1);
    expect(run(both, [twice("a-t")], pass("a-t"))).toEqual([]);
    const uncalled = source('describe("a", () => { test.todo("t"); }); function never() { test("a-t", run); }');
    expect(run(uncalled, [twice("a-t")], pass("a-t"))).toHaveLength(1);
    expect(run(source('test.todo("t")'), [twice("-t")], pass("-t"))).toHaveLength(1);
    expect(run(source('test.todo("1"); test("-1", run)'), [twice("-1")], pass("-1"))).toEqual([]);
    expect(
      run(todo("a"), ["x::a-t"], [junitText('<testsuite><testcase classname="x" name="a-t"/></testsuite>')]),
    ).toEqual([]);
    for (const joined of ["a t", "a › t", "a &gt; t", "a - t", "a::t"]) {
      const files = pass(joined);
      const id = twice(joined.replace("&gt;", ">"));
      expect(run(todo("a"), [id], files), joined).toEqual([`AC1 ${id} skipped`]);
    }
  });

  it("leaves out a todo under an `if` when a test of the same names is under one too, and no other", () => {
    const either = (other: string) =>
      source(`if (process.env.DB) { ${other}("adds", run) } else { test.todo("adds") }`);
    const files = [junitText('<testsuite><testcase classname="adds" name="adds"/></testsuite>')];
    expect(run(either("test"), [twice("adds")], files)).toEqual([]);
    // A todo outside an `if` is always declared, and a test in a function nobody calls never is.
    for (const other of [
      'function never() { test("adds", run) } test.todo("adds")',
      'if (false) { test("adds", run) } test.todo("adds")',
      'test("adds", run); test.todo("adds")',
      'function never() { test("adds", run) } if (x) { test.todo("adds") }',
    ]) {
      expect(run(source(other), [twice("adds")], files), other).toHaveLength(1);
    }
    // A skipped test shows as skipped, so a pass is the todo's.
    expect(run(either("test.skip"), [twice("adds")], files)).toHaveLength(1);
  });

  it("finds nested describes in the templates of jest-junit", () => {
    const nested = source('describe("a", () => { describe("b", () => { test.todo("t"); }); });');
    const result = (classname: string, name: string) =>
      run(
        nested,
        [`${classname}::${name}`],
        [junitText(`<testsuite><testcase classname="${classname}" name="${name}"/></testsuite>`)],
      ).length;
    // The describes joined by `ancestorSeparator`, and the title after the space of the default templates.
    expect(result("a › b t", "a › b t")).toBe(1);
    expect(result("a › b", "t")).toBe(1);
    expect(result("a b", "a b t")).toBe(1);
    expect(result("a › b-t", "a › b-t")).toBe(1);
    // Two marks in one id are no reporter's.
    expect(result("a › b - t", "a › b - t")).toBe(0);
    expect(result("b", "t")).toBe(0);
  });

  it("finds a todo whose id is over 500 characters and was cut", () => {
    const long = "x".repeat(300);
    const files = [junitText(`<testsuite><testcase classname="a ${long}" name="a ${long}"/></testsuite>`)];
    const id = files
      .map(({ text }) => parseJunitXml(text, 1))
      .flatMap((r) => (r.ok ? r.cases.map((c) => c.id) : []))[0];
    expect(id).toHaveLength(500);
    expect(run(source(`describe("a", () => { test.todo("${long}"); });`), [id as string], files)).toHaveLength(1);
  });

  it("compares many todos with many ids in bounded time", { timeout: 30_000 }, () => {
    // Two files, each under the 524,288 characters the index reads; together past the 20,000 todos that are kept.
    const file = (n: number) => ({
      path: `test/${n}.test.ts`,
      text: Array.from({ length: 12_000 }, (_, i) => `test.todo("t${n * 12_000 + i}")`).join("\n"),
    });
    const tests = ["c.test.ts::t5", "t7", ...Array.from({ length: 2498 }, (_, i) => `c::t${i + 40_000}`)];
    const criteria = Object.fromEntries(
      Array.from({ length: 50 }, (_, c) => [`AC${c}`, tests.slice(c * 50, c * 50 + 50)]),
    );
    const xml = tests
      .map((id) => id.split("::"))
      .map(([owner, name]) =>
        name === undefined ? `<testcase name="${owner}"/>` : `<testcase classname="${owner}" name="${name}"/>`,
      )
      .join("");
    const results = [junitText(`<testsuites>${xml}</testsuites>`)];
    const started = process.cpuUsage().user;
    const report = sc02(criteria, results, { extra: { testSources: headOf([file(0), file(1)]) } });
    // The files were read: t7 is a todo there. t5 of a file with another name is not.
    expect(found(report)).toEqual(["AC0 t7 skipped"]);
    expect(report.spec?.testResults).toMatchObject({ passed: 2499, notPassed: 1 });
    expect((process.cpuUsage().user - started) / 1e6).toBeLessThan(15);
  });

  const outer = "x".repeat(80);
  const nested = (files: number, todos: number) =>
    Array.from({ length: files }, (_, n) => ({
      path: `test/${n}.test.ts`,
      text: Array.from(
        { length: todos },
        (_, i) => `describe("${outer}${n}-${i}", () => { describe("${outer}", () => { test.todo("${outer}"); }); });`,
      ).join("\n"),
    }));
  /**
   * `levels` nested describes whose names are longer than an id together, around `lines` todos and as many tests, and one
   * todo, `kept`, outside them: it is found only when the file was read.
   */
  const deep = (levels: number, lines: number) => ({
    path: "test/deep.test.ts",
    text: `${`describe("${"y".repeat(450)}", () => { `.repeat(levels)}${'test.todo("t"); test("u", run);\n'.repeat(lines)}${"});".repeat(levels)}\ntest.todo("kept");`,
  });

  // The bound of these two is how this thread's CPU time grows. The timeouts measure nothing: they fail a run that ends
  // far too late, and cannot stop one that never ends.
  it("reads nested todos with long names in bounded time", { timeout: 300_000 }, async () => {
    const read = (sources: TestSources, last: string, others: string[]) => {
      const wanted = twice(`${last} ${outer} ${outer}`);
      const [classname, name] = wanted.split("::");
      const ids = [...others, wanted];
      const found = todoTestIds(ids, sources);
      expect([classname, [...found]]).toEqual([name, [wanted]]);
      return () => todoTestIds(ids, sources);
    };
    const long = Array.from({ length: 2499 }, (_, i) => `${"a.ts::".repeat(80)}${i}`);
    const full = headOf([deep(200, 10_000), ...nested(7, 1500)]);
    const started = threadCpuMs();
    read(full, `${outer}6-1499`, long);
    // A ceiling far over the slowest correct run seen (17 s, on CI with coverage), for what only this size would show.
    expect(threadCpuMs() - started, "the full-size read, in ms of CPU time").toBeLessThan(60_000);
    // Four times the todos and four times the ids: near 4 is linear, near 16 is every id looked at for every todo. The ids
    // are many and short: with a few hundred long ones, what each costs once hid a fast look at every id (6.6, under 8).
    const short = (count: number) => Array.from({ length: count }, (_, i) => `a.ts::t${i}`);
    const small = read(headOf(nested(1, 150)), `${outer}0-149`, short(10_000));
    const large = read(headOf(nested(1, 600)), `${outer}0-599`, short(40_000));
    const growth = await measureGrowth(small, large);
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  });

  it("does not put a describe chain longer than an id together for every test under it", {
    timeout: 300_000,
  }, async () => {
    // `namesOf` drops a test whose names pass the length of an id, before anything joins them. Only the depth grows, so the
    // time hardly does; with the chain put together for every test it takes three to four times as long, which a limit of
    // 8 would let through. The small chain is 50 names of 450 characters because V8 hashes a string over 16,383 characters
    // by its length alone: up to 36 names the slow code hashes every joined string in full, and takes longer than at 200.
    const read = (levels: number) => {
      const sources = headOf([deep(levels, 2500)]);
      const ids = [twice("t"), twice("kept")];
      expect([...todoTestIds(ids, sources)]).toEqual([twice("kept")]);
      return () => todoTestIds(ids, sources);
    };
    const growth = await measureGrowth(read(50), read(200));
    expect(growth.ratio, growth.detail).toBeLessThan(2.5);
  });

  it("needs the text at HEAD: a file that was not read, or a name it cannot know, gives nothing", () => {
    expect(run(undefined, [TODO])).toEqual([]);
    expect(run({ base: { unavailable: "x" }, head: { unavailable: "x" } } as unknown as TestSources, [TODO])).toEqual(
      [],
    );
    expect(run(source(DESCRIBED.replace('"rejects an expired token"', "NAME")), [TODO])).toEqual([]);
    expect(run(source('// todo\ndescribe("auth", () => { test("rejects an expired token", run); });'), [TODO])).toEqual(
      [],
    );
    expect(run(source("todo ((("), [TODO])).toEqual([]);
  });
});

describe("a file that holds no result of this run", () => {
  const good = junitFile("outcomes");
  const passes = { AC1: ["test/auth.test.ts::passes"] };
  const run = (files: Parameters<typeof sc02>[1], repoFiles: string[] = []) =>
    sc02(passes, files, { ...block, extra: { ...block.extra, repoFiles: ["src/a.ts", ...repoFiles] } });
  const cobertura = '<?xml version="1.0"?>\n<coverage line-rate="1"><packages/></coverage>';
  const doctype = '<?xml version="1.0"?>\n<!DOCTYPE coverage SYSTEM "http://example.com/coverage-04.dtd">\n<coverage/>';

  it.each([
    ["a coverage report", cobertura],
    ["a coverage report with a DOCTYPE", doctype],
    ["an HTML report", "<!DOCTYPE html><html><body>7 tests</body></html>"],
    ["a coverage report with a comment after it", "<coverage/><!-- generated -->\n"],
    ["a coverage report that names a test suite", '<coverage><class filename="src/testsuite.py"/></coverage>'],
    [
      "a report with a test case in a comment",
      "<coverage><!-- <testcase> --><![CDATA[<testsuite>]]><?x <test?></coverage>",
    ],
    ["a Clover report", "<coverage><testproject/></coverage>"],
    ["a report between comments and instructions", "<!-- <a> --><?x <b>?>\n<c>1</c>\n<?y?> <!-- <d> -->"],
  ])("%s beside the results does not fail a block", (_name, text) => {
    const report = run([good, junitText(text, "reports/other.xml")]);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: 1, notPassed: 0 });
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).not.toBe("fail");
    // The refused file is still named.
    expect(report.messages.map((m) => m.code)).toContain("JUNIT_INVALID");
  });

  it.each([
    ["a broken file", "<broken"],
    ["a file that breaks off before a comment", '<report><case name="a"/><!-- x -->'],
    ["a file that breaks off in a comment", "<report></report><!-- x"],
    ["only a comment", "<!-- <a></a> -->"],
    ["a file that breaks off", '<report><case name="a"/>'],
    ["an empty file, as a crashed runner leaves it", ""],
    ["a file with only an XML declaration", '<?xml version="1.0"?>\n'],
    ["an NUnit report", '<test-run><test-case name="a" result="Failed"/></test-run>'],
    ["a TRX report", "<TestRun><Results/></TestRun>"],
    ["an xUnit.net report", '<assemblies><assembly><test name="a" result="Fail"/></assembly></assemblies>'],
    ["test cases inside another root", "<results><testcase><failure/></testcase></results>"],
    ["a test case after a comment", "<report><!-- x --><testcase/></report>"],
    ["a test case with a namespace", "<report><j:testcase/></report>"],
    ["a report whose comment never ends", "<report><!-- </report>"],
    ["results inside another root", "<report><testsuites/></report>"],
    ["results with a DOCTYPE", fixture("junit/doctype.xml")],
  ])("%s still does", (_name, text) => {
    const report = run([good, junitText(text, "reports/other.xml")]);
    expect(report.spec?.testResults).toMatchObject({ checked: true, passed: 1, incomplete: true });
    expect(specCodes(report)).toEqual([["error", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
    expect(report.verdict).toBe("fail");
  });

  it("a tracked file that was refused or left out does not fail a block; the same file untracked does", () => {
    const refused = [good, junitText("<broken", "fixtures/bad.xml")];
    const dropped = [good, { path: "fixtures/late.xml", dropped: "file-cap" as const }];
    const cases = `<testsuite>${'<testcase classname="c" name="t"/>'.repeat(20_000)}</testsuite>`;
    const cut = [good, junitText(cases, "fixtures/many.xml")];
    for (const files of [refused, dropped, cut]) {
      const path = files[1]?.path as string;
      expect(run(files, [path]).spec?.testResults).not.toHaveProperty("incomplete");
      expect(run(files, [path]).spec?.testResults).toMatchObject({ committedFiles: 1 });
      expect(run(files, [path]).verdict).not.toBe("fail");
      expect(run(files).spec?.testResults).toMatchObject({ incomplete: true });
      expect(run(files).verdict).toBe("fail");
    }
  });

  it("a search that stopped at its limit is always incomplete", () => {
    const junit = parseJunitSources({ files: [good], walkLimit: true });
    const report = sc02(passes, undefined, { ...block, extra: { ...block.extra, junit } });
    expect(report.spec?.testResults).toMatchObject({ incomplete: true });
    expect(report.verdict).toBe("fail");
  });

  it("a tracked file with a backslash or a leading space in its name does not count either", () => {
    for (const path of ["reports/junit\\fake.xml", "reports/ junit.xml", " junit.xml"]) {
      const report = run([junitText(good.text, path)], [path]);
      expect(report.spec?.testResults, path).toMatchObject({ checked: true, passed: 0, committedFiles: 1 });
      expect(report.verdict).toBe("fail");
    }
  });
});

describe("trackedFileTest", () => {
  const tracked = (path: string, root?: string, base?: string) =>
    trackedFileTest(["r/a\\b.xml", "sub/r/c.xml", "s\\t/d.xml"], root, base)(path);

  it("compares a name as git spells it, under the directory the run read from", () => {
    expect(tracked("r/a\\b.xml", "/repo")).toBe(true);
    expect(tracked("r/a/b.xml", "/repo")).toBe(false);
    expect(tracked("r/a\\b.xml", "/repo", "/repo/")).toBe(true);
    expect(tracked("r/c.xml", "/repo", "/repo/sub")).toBe(true);
    expect(tracked("r/c.xml", "/repo", "/repo")).toBe(false);
    expect(tracked("d.xml", "/repo", "/repo/s\\t")).toBe(true);
    expect(tracked("r/c.xml", "/repo", "/other/sub")).toBe(false);
    expect(tracked("sub/r/c.xml")).toBe(true);
    // Git lists a submodule as one path; what is in it came with the checkout.
    const inSubmodule = trackedFileTest(["vendor/lib"], "/repo");
    expect(inSubmodule("vendor/lib/r/junit.xml")).toBe(true);
    expect(inSubmodule("vendor/library/junit.xml")).toBe(false);
  });

  it("takes a Windows directory in any spelling", () => {
    expect(tracked("sub/r/c.xml", "C:\\repo", "c:/Repo")).toBe(true);
    expect(tracked("r/c.xml", "C:/repo", "C:\\repo\\sub")).toBe(true);
  });
});
