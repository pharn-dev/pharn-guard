import ts from "typescript5";
import type { TestModuleMock } from "./types.js";

const VI_METHODS = new Set(["mock", "doMock"]);
const JEST_METHODS = new Set(["mock", "doMock", "setMock", "unstable_mockModule"]);

function stringValue(node: ts.Node | undefined): string | null {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : null;
}

function mockCallee(callee: ts.Expression): TestModuleMock["callee"] | null {
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const method = callee.name.text;
  if (ts.isIdentifier(callee.expression)) {
    const object = callee.expression.text;
    if (object === "vi" && VI_METHODS.has(method)) return `vi.${method}` as TestModuleMock["callee"];
    if (object === "jest" && JEST_METHODS.has(method)) return `jest.${method}` as TestModuleMock["callee"];
    if (object === "mock" && method === "module") return "mock.module";
    return null;
  }
  if (
    method === "module" &&
    ts.isPropertyAccessExpression(callee.expression) &&
    callee.expression.name.text === "mock" &&
    ts.isIdentifier(callee.expression.expression)
  ) {
    return "mock.module";
  }
  return null;
}

function mockSpecifier(argument: ts.Expression | undefined): string | null {
  const direct = stringValue(argument);
  if (direct !== null) return direct;
  if (argument === undefined || !ts.isCallExpression(argument)) return null;
  if (argument.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return stringValue(argument.arguments[0]);
  }
  if (
    ts.isPropertyAccessExpression(argument.expression) &&
    ts.isIdentifier(argument.expression.expression) &&
    argument.expression.expression.text === "require" &&
    argument.expression.name.text === "resolve" &&
    argument.arguments.length === 1
  ) {
    return stringValue(argument.arguments[0]);
  }
  return null;
}

/**
 * `vi.mock`, `vi.doMock`, `jest.mock`, `jest.doMock`, `jest.setMock`, `jest.unstable_mockModule`, `mock.module` or
 * `<identifier>.mock.module`, with the module specifier when it is a string literal, a dynamic import of one, or a
 * single-argument `resolve` call on `require` of one. Anything else is not a mock.
 */
export function mockCall(call: ts.CallExpression): Pick<TestModuleMock, "callee" | "specifier"> | null {
  const callee = mockCallee(call.expression);
  if (callee === null) return null;
  return { callee, specifier: mockSpecifier(call.arguments[0]) };
}
