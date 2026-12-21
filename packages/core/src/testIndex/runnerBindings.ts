import ts from "typescript5";
import { fnv1a32Hex } from "./hash.js";
import { RUNNER_NAMES } from "./runnerNames.js";

/** How a `RunnerBinding` binds its name: a `const`, `let`, `var` (or `using`) declarator, a function or a class. */
export type RunnerBindingForm = "var" | "function" | "class";

/**
 * One binding of a runner name (`RUNNER_NAMES`) by a declaration that binds when the code runs, as an exact parse reads
 * it: the name is the identifier's value, so `\u0065xpect` is `expect`. `startLine` is the line of the declaration's
 * first token (the `const`, `let` or `var` keyword of its list, or the first modifier or keyword of a function or class
 * declaration); `nameLine` is the line of the bound name; both count lines by `\n` alone, as git does (`GitLines`). `lineHash` is a hash of the name line's text without its
 * leading and trailing white space, cut at `LINE_HASH_CHARS`: it pairs a binding with one of the same text on the other
 * side (a binding kept or moved), and ties a base binding to the removed line the diff gives for its name line. Only
 * TI17's shadow form reads it.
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

/** `RunnerBinding.lineHash` of one line's text: its first `LINE_HASH_CHARS` characters, white space trimmed, hashed. */
export function lineHashOfText(text: string): string {
  return fnv1a32Hex(text.slice(0, LINE_HASH_CHARS).trim());
}

/**
 * Line numbers as git and the diff count them: a line ends only at `\n`. TypeScript's own line map also ends a line at a
 * lone `\r`, U+2028 and U+2029, which would put a binding on another line than the diff's. Built once per file, on the
 * first binding; a position is found by binary search.
 */
export interface GitLines {
  lineOf(position: number): number;
  hashOf(line: number): string;
}

/** `GitLines` of a file's text. */
export function createGitLines(text: string): GitLines {
  const starts: number[] = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return {
    lineOf(position) {
      let lo = 0;
      let hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((starts[mid] as number) <= position) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    },
    hashOf(line) {
      const start = starts[line - 1] ?? text.length;
      const end = Math.min(starts[line] ?? text.length, start + LINE_HASH_CHARS);
      return lineHashOfText(text.slice(start, end));
    },
  };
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

/** A value with its parentheses and type-only wrappers (`as`, `satisfies`, `<T>`, `!`) taken off: the same value at run time. */
function stripWrappers(node: ts.Expression): ts.Expression {
  let at = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(at) ||
      ts.isAsExpression(at) ||
      ts.isSatisfiesExpression(at) ||
      ts.isTypeAssertionExpression(at) ||
      ts.isNonNullExpression(at)
    ) {
      at = at.expression;
    } else {
      return at;
    }
  }
}

/** Whether a value is a `require` call, or an `import()` call (optionally awaited), of a runner module by a string literal. */
function isRunnerModuleCall(value: ts.Expression): boolean {
  let at = stripWrappers(value);
  if (ts.isAwaitExpression(at)) at = stripWrappers(at.expression);
  if (!ts.isCallExpression(at)) return false;
  const callee = at.expression;
  const isRequire = ts.isIdentifier(callee) && callee.text === "require" && at.arguments.length === 1;
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword && at.arguments.length >= 1;
  if (!isRequire && !isImport) return false;
  const specifier = at.arguments[0];
  return specifier !== undefined && ts.isStringLiteral(specifier) && RUNNER_REQUIRE_MODULES.has(specifier.text);
}

/**
 * What a declarator's value is, when it is a runner module: `{ member: null }` for the module itself (a `require` call
 * or an `import()` call, optionally awaited, whose first argument is a string literal naming a runner module), or
 * `{ member }` for one property of it (the `.expect` of a `require` call of vitest). Parentheses and type-only wrappers are taken off
 * first. Null for anything else: two properties or more (`.it.skip`), a `require` call followed by `|| stub`, a
 * template-literal specifier, a module outside the eight, `import.meta.vitest` (a file can assign it). A local binding
 * of `require` itself is not followed, as on the line reader.
 */
function runnerModuleValue(initializer: ts.Expression | undefined): { member: string | null } | null {
  if (initializer === undefined) return null;
  const at = stripWrappers(initializer);
  if (isRunnerModuleCall(at)) return { member: null };
  if (ts.isPropertyAccessExpression(at) && ts.isIdentifier(at.name) && isRunnerModuleCall(at.expression)) {
    return { member: at.name.text };
  }
  return null;
}

/**
 * Whether binding `name` to property `property` of a runner module binds the runner itself: the same name, or
 * `strict` or `default` as `assert`.
 */
export function isRunnerProperty(property: string, name: string): boolean {
  return property === name || (name === "assert" && (property === "strict" || property === "default"));
}

/**
 * The runner names a declarator binds as a shadow, in source order: every identifier of its name, through object and
 * array binding patterns to any depth (an explicit stack, so a deep pattern cannot overflow the call stack), except one
 * the runner module itself binds (`runnerModuleValue`), judged name by name. A plain name is the runner when the value
 * is the module or the property of the same name (`assert` also `.strict`). In an object pattern over the module itself,
 * only a top-level element with no default, no rest and no nested pattern whose property is the same name (or
 * `{ strict: assert }`) is the runner; `{ nope: expect = stub }`, `{ it: { skip: it } }` and every array pattern are
 * shadows. So a destructured `test` from a `require` call of node:test, `assert` bound to the `.strict` of a `require`
 * call of node:assert and a destructured `expect` from an awaited `import()` of vitest bind nothing here, while `it`
 * bound to the `.it.skip` of an awaited `import()` of vitest does.
 */
function shadowIdentifiers(declaration: ts.VariableDeclaration): ts.Identifier[] {
  const value = runnerModuleValue(declaration.initializer);
  const name = declaration.name;
  if (ts.isIdentifier(name)) {
    if (!RUNNER_NAMES.has(name.text)) return [];
    const isRunner = value !== null && (value.member === null || isRunnerProperty(value.member, name.text));
    return isRunner ? [] : [name];
  }
  const found: ts.Identifier[] = [];
  const stack: ts.BindingName[] = [];
  for (const element of name.elements) {
    if (!ts.isBindingElement(element)) continue;
    const property = element.propertyName;
    const propertyText =
      property === undefined
        ? ts.isIdentifier(element.name)
          ? element.name.text
          : null
        : ts.isIdentifier(property) || ts.isStringLiteral(property)
          ? property.text
          : null;
    const isRunner =
      value !== null &&
      value.member === null &&
      ts.isObjectBindingPattern(name) &&
      element.dotDotDotToken === undefined &&
      element.initializer === undefined &&
      ts.isIdentifier(element.name) &&
      propertyText !== null &&
      isRunnerProperty(propertyText, element.name.text);
    if (!isRunner) stack.push(element.name);
  }
  for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
    if (ts.isIdentifier(at)) {
      if (RUNNER_NAMES.has(at.text)) found.push(at);
      continue;
    }
    for (const element of at.elements) {
      if (ts.isBindingElement(element)) stack.push(element.name);
    }
  }
  return found.sort((a, b) => a.pos - b.pos);
}

/**
 * Appends to `into` the runner-name bindings `node` makes, when it is a `const`, `let`, `var` (or `using`) declaration
 * list, a function declaration with a body or a named class declaration. The caller passes only nodes outside an
 * ambient context; `declare` on the node itself is the caller's check too. A declaration list covers every place one
 * stands (a statement, a `for`, `for…in` or `for…of` head). A name the runner module itself binds
 * (`shadowIdentifiers`) is not one here. Parameters, `catch` bindings, imports, enums and namespaces are not read.
 */
export function collectRunnerBindings(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  lines: GitLines,
  into: RunnerBinding[],
): void {
  if (ts.isVariableDeclarationList(node)) {
    const startLine = lines.lineOf(node.getStart(sourceFile));
    for (const declaration of node.declarations) {
      for (const id of shadowIdentifiers(declaration)) {
        const nameLine = lines.lineOf(id.getStart(sourceFile));
        into.push({ name: id.text, form: "var", startLine, nameLine, lineHash: lines.hashOf(nameLine) });
      }
    }
    return;
  }
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    if (ts.isFunctionDeclaration(node) && node.body === undefined) return;
    const id = node.name;
    if (id === undefined || !RUNNER_NAMES.has(id.text)) return;
    const nameLine = lines.lineOf(id.getStart(sourceFile));
    into.push({
      name: id.text,
      form: ts.isFunctionDeclaration(node) ? "function" : "class",
      startLine: lines.lineOf(node.getStart(sourceFile)),
      nameLine,
      lineHash: lines.hashOf(nameLine),
    });
  }
}
