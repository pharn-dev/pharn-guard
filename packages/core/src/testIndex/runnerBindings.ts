import ts from "typescript5";
import { fnv1a32Hex } from "./hash.js";
import { RUNNER_NAMES } from "./runnerNames.js";

/** How a `RunnerBinding` binds its name: a `const`, `let`, `var` (or `using`) declarator, a function or a class. */
export type RunnerBindingForm = "var" | "function" | "class";

/**
 * One binding of a runner name (`RUNNER_NAMES`) by a declaration that binds when the code runs, as an exact parse reads
 * it: the name is the identifier's value, so `\u0065xpect` is `expect`. `startLine` is the line of the declaration's
 * first token (the `const`, `let` or `var` keyword of its list, or the first modifier or keyword of a function or class
 * declaration); `nameLine` is the line of the bound name. `lineHash` is a hash of the name line's text without its
 * leading and trailing white space, cut at `LINE_HASH_CHARS`: it only pairs a binding with the same binding on the other
 * side, to choose which line a finding names, and never decides whether there is one. Only TI17's shadow form reads it.
 */
export interface RunnerBinding {
  name: string;
  form: RunnerBindingForm;
  startLine: number;
  nameLine: number;
  lineHash: string;
}

/** The most characters of a name line `lineHash` reads, so a long line with many bindings costs a bounded hash each. */
const LINE_HASH_CHARS = 400;

/** `RunnerBinding.lineHash` of the 1-based line `line`. */
function lineHashOf(sourceFile: ts.SourceFile, line: number): string {
  const starts = sourceFile.getLineStarts();
  const text = sourceFile.text;
  const start = starts[line - 1] ?? text.length;
  const end = Math.min(starts[line] ?? text.length, start + LINE_HASH_CHARS);
  return fnv1a32Hex(text.slice(start, end).trim());
}

/**
 * The modules whose `require` or `import()` is the real runner, not a shadow of it: the six `RUNNER_MODULES` names
 * plus the strict forms of node:assert (the same eight `runnerShadow.ts` accepts on an added line).
 */
const RUNNER_REQUIRE_MODULES: ReadonlySet<string> = new Set([
  "vitest",
  "@jest/globals",
  "node:test",
  "node:assert",
  "assert",
  "node:assert/strict",
  "assert/strict",
  "chai",
]);

function stripParentheses(node: ts.Expression): ts.Expression {
  let at = node;
  while (ts.isParenthesizedExpression(at)) at = at.expression;
  return at;
}

/**
 * Whether a declarator's value is the runner itself: after `.member` accesses and parentheses, a `require` call or an
 * `import()` call (optionally awaited) whose first argument is a string literal naming a runner module. So a
 * destructured `test` from a `require` call of node:test, `assert` bound to the `.strict` member of a `require` call of
 * node:assert, and a destructured `expect` from an awaited `import()` of vitest bind the runner, not a shadow of it.
 * Anything else (a `require` call followed by `|| stub`, a template-literal specifier, a module outside the eight,
 * `import.meta.vitest`, which a file can assign) is not. A
 * local binding of `require` itself is not followed, as on the line reader.
 */
function isRunnerModuleValue(initializer: ts.Expression | undefined): boolean {
  if (initializer === undefined) return false;
  let at = stripParentheses(initializer);
  while (ts.isPropertyAccessExpression(at)) at = stripParentheses(at.expression);
  if (ts.isAwaitExpression(at)) at = stripParentheses(at.expression);
  if (!ts.isCallExpression(at)) return false;
  const callee = at.expression;
  const isRequire = ts.isIdentifier(callee) && callee.text === "require" && at.arguments.length === 1;
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword && at.arguments.length >= 1;
  if (!isRequire && !isImport) return false;
  const specifier = at.arguments[0];
  return specifier !== undefined && ts.isStringLiteral(specifier) && RUNNER_REQUIRE_MODULES.has(specifier.text);
}

/**
 * The runner names a declarator binds: every identifier of its name, through object and array binding patterns to any
 * depth (an explicit stack, so a deep pattern cannot overflow the call stack), in source order.
 */
function boundIdentifiers(name: ts.BindingName): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const stack: ts.BindingName[] = [name];
  for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
    if (ts.isIdentifier(at)) {
      if (RUNNER_NAMES.has(at.text)) found.push(at);
      continue;
    }
    const elements = at.elements;
    for (let i = elements.length - 1; i >= 0; i--) {
      const element = elements[i];
      if (element !== undefined && ts.isBindingElement(element)) stack.push(element.name);
    }
  }
  return found.sort((a, b) => a.pos - b.pos);
}

/**
 * Appends to `into` the runner-name bindings `node` makes, when it is a `const`, `let`, `var` (or `using`) declaration
 * list, a function declaration with a body or a named class declaration. The caller passes only nodes outside an
 * ambient context; `declare` on the node itself is the caller's check too. A declaration list covers every place one
 * stands (a statement, a `for`, `for…in` or `for…of` head). A declarator whose value is the runner itself
 * (`isRunnerModuleValue`) binds nothing here. Parameters, `catch` bindings, imports, enums and namespaces are not read.
 */
export function collectRunnerBindings(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  lineOf: (position: number) => number,
  into: RunnerBinding[],
): void {
  if (ts.isVariableDeclarationList(node)) {
    const startLine = lineOf(node.getStart(sourceFile));
    for (const declaration of node.declarations) {
      if (isRunnerModuleValue(declaration.initializer)) continue;
      for (const id of boundIdentifiers(declaration.name)) {
        const nameLine = lineOf(id.getStart(sourceFile));
        into.push({ name: id.text, form: "var", startLine, nameLine, lineHash: lineHashOf(sourceFile, nameLine) });
      }
    }
    return;
  }
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    if (ts.isFunctionDeclaration(node) && node.body === undefined) return;
    const id = node.name;
    if (id === undefined || !RUNNER_NAMES.has(id.text)) return;
    const nameLine = lineOf(id.getStart(sourceFile));
    into.push({
      name: id.text,
      form: ts.isFunctionDeclaration(node) ? "function" : "class",
      startLine: lineOf(node.getStart(sourceFile)),
      nameLine,
      lineHash: lineHashOf(sourceFile, nameLine),
    });
  }
}
