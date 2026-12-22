import { describe, expect, it } from "vitest";
import { parseJunitXml } from "../src/junit/parse.js";
import { parseJunitSources } from "../src/junit/results.js";
import type { TestSources } from "../src/testSources.js";
import { fixture } from "./helpers.js";
import { found, junitFile, junitText, policyOf, sc02, specCodes } from "./sc02.js";

// CORE-475 (SC02), from the review of #465: a test that never ran is not a pass, whatever its runner writes for it, and a file
// that is not a result of this run never makes the check fail.

const block = { source: "app" as const, extra: { policy: policyOf("block") } };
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
    expect(run(source(`it.todo("rejects an expired token")`), [twice("rejects an expired token")])).toEqual([
      `AC1 ${twice("rejects an expired token")} missing`,
    ]);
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
    ["a file that breaks off", '<report><case name="a"/>'],
    ["an empty file, as a crashed runner leaves it", ""],
    ["a file with only an XML declaration", '<?xml version="1.0"?>\n'],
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
});
