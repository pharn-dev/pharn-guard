import { describe, expect, it } from "vitest";
import { indexTestFile, indexTestFileWithImports } from "../src/testIndex/indexTestFile.js";

function mocksOf(text: string) {
  const result = indexTestFile("src/a.test.ts", text);
  expect(result.parsed).toBe(true);
  if (!result.parsed) throw new Error("expected parsed");
  return result.mocks;
}

describe("testIndex mockCall: extended callees and require.resolve (CORE-1355)", () => {
  it("recognises jest.setMock, jest.unstable_mockModule, mock.module and <id>.mock.module", () => {
    const code = [
      'jest.setMock("./a", {});',
      'jest.unstable_mockModule("./b", () => ({}));',
      'mock.module("./c", {});',
      't.mock.module("./d", {});',
      "ctx.mock.module(`./e`, {});",
    ].join("\n");
    expect(mocksOf(code)).toEqual([
      { callee: "jest.setMock", specifier: "./a", line: 1 },
      { callee: "jest.unstable_mockModule", specifier: "./b", line: 2 },
      { callee: "mock.module", specifier: "./c", line: 3 },
      { callee: "mock.module", specifier: "./d", line: 4 },
      { callee: "mock.module", specifier: "./e", line: 5 },
    ]);
  });

  it("unwraps single-argument require.resolve with a string literal for any JS mock callee", () => {
    const code = [
      'jest.mock(require.resolve("./a.js"));',
      'vi.mock(require.resolve("./b.js"));',
      'jest.setMock(require.resolve("./c.js"), {});',
      'jest.unstable_mockModule(require.resolve("./d.js"), () => ({}));',
      'mock.module(require.resolve("./e.js"), {});',
      't.mock.module(require.resolve("./f.js"), {});',
    ].join("\n");
    expect(mocksOf(code)).toEqual([
      { callee: "jest.mock", specifier: "./a.js", line: 1 },
      { callee: "vi.mock", specifier: "./b.js", line: 2 },
      { callee: "jest.setMock", specifier: "./c.js", line: 3 },
      { callee: "jest.unstable_mockModule", specifier: "./d.js", line: 4 },
      { callee: "mock.module", specifier: "./e.js", line: 5 },
      { callee: "mock.module", specifier: "./f.js", line: 6 },
    ]);
  });

  it("records specifier: null for non-literal or multi-argument require.resolve and import.meta.resolve", () => {
    const code = [
      "jest.mock(require.resolve(name));",
      'jest.mock(require.resolve("./a.js", { paths: ["."] }));',
      "jest.mock(require.resolve());",
      'jest.mock(other.resolve("./a.js"));',
      'mock.module(import.meta.resolve("./a.js"));',
    ].join("\n");
    expect(mocksOf(code)).toEqual([
      { callee: "jest.mock", specifier: null, line: 1 },
      { callee: "jest.mock", specifier: null, line: 2 },
      { callee: "jest.mock", specifier: null, line: 3 },
      { callee: "jest.mock", specifier: null, line: 4 },
      { callee: "mock.module", specifier: null, line: 5 },
    ]);
  });

  it("ignores deeper chains like a.b.mock.module and unknown callees like vi.setMock", () => {
    const code = [
      'a.b.mock.module("./a.js", {});',
      'vi.setMock("./b.js", {});',
      'vi.unstable_mockModule("./c.js", () => ({}));',
      'm.module("./d.js", {});',
    ].join("\n");
    expect(mocksOf(code)).toEqual([]);
  });

  it("skips a dynamic import passed directly as the first argument of the new mock callees", () => {
    const code = [
      'jest.unstable_mockModule(import("./mocked.js"), () => ({}));',
      'mock.module(import("./also-mocked.js"), {});',
      'await import("./real.js");',
    ].join("\n");
    const { result, imports } = indexTestFileWithImports("src/a.test.ts", code);
    expect(result.parsed).toBe(true);
    expect(imports).toEqual(["./real.js"]);
  });
});
