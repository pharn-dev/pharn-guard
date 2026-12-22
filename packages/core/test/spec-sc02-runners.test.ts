import { describe, expect, it } from "vitest";
import { parseJunitXml } from "../src/junit/parse.js";
import { fixture } from "./helpers.js";
import { found, junitFile, sc02, specCodes } from "./sc02.js";

// CORE-475 (SC02), first criterion: a contract whose tests are the JUnit ids of one run matches the JUnit file of a second
// run of the same commit, for each runner. The files are captured, not written (fixtures/task-contract/README.md).

function ids(xml: string): string[] {
  const parsed = parseJunitXml(xml, 1000);
  if (!parsed.ok) throw new Error(parsed.reason);
  return [...new Set(parsed.cases.map((c) => c.id))];
}

describe("a contract written from one run and the results of the next", () => {
  it.each([
    ["vitest", 6, 'test/auth.test.ts::auth > says "no" to <odd> & strange input'],
    ["jest", 6, 'auth says "no" to <odd> & strange input::auth says "no" to <odd> & strange input'],
    ["pytest", 5, 'tests.test_auth::test_odd_names[say "no" to <odd> & strange input]'],
  ])("%s", (runner, count, odd) => {
    const [first, second] = [`${runner}-run1`, `${runner}-run2`];
    expect(fixture(`task-contract/junit/${first}.xml`)).not.toBe(fixture(`task-contract/junit/${second}.xml`));
    const tests = ids(fixture(`task-contract/junit/${first}.xml`));
    expect(tests).toHaveLength(count);
    expect(tests).toContain(odd);
    const report = sc02({ AC1: tests.slice(0, 2), AC2: tests.slice(2) }, [junitFile(second)]);
    expect(report.spec?.testResults).toEqual({ checked: true, passed: count, notPassed: 0 });
    expect(report.spec?.signals).toEqual([]);
    expect(specCodes(report)).toEqual([]);
    expect(report.verdict).toBe("pass");
  });

  it.each(["vitest", "pytest"])("%s: a test file that cannot load leaves its tests missing", (runner) => {
    const tests = ids(fixture(`swap/junit/${runner}-head.xml`));
    const report = sc02({ AC1: tests }, [{ path: "base.xml", text: fixture(`swap/junit/${runner}-base.xml`) }]);
    const lost = tests.filter((id) => id.includes("missing"));
    expect(lost).toHaveLength(1);
    expect(found(report)).toContain(`AC1 ${lost[0]} missing`);
    expect(found(report).some((line) => line.endsWith("failed"))).toBe(true);
    expect(report.verdict).toBe("warn");
  });
});
