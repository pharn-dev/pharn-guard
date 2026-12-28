import ts from "typescript5";
import { fnv1a32Hex } from "./hash.js";
import { RUNNER_NAMES } from "./runnerNames.js";

/** How a `RunnerBinding` binds its name: a `const`, `let`, `var` (or `using`) declarator, a function or a class. */
export type RunnerBindingForm = "var" | "function" | "class";

/**
 * One binding of a runner name (`RUNNER_NAMES`) by a declaration that binds when the code runs, as an exact parse reads
 * it: the name is the identifier's value, so `\u0065xpect` is `expect`. `startLine` is the line of the declaration's
 * first token (the `const`, `let` or `var` keyword of its list, or the first modifier or keyword of a function or class
 * declaration); `nameLine` is the line of the bound name; both count lines by `\n` alone, as git does (`BindingContext`). `lineHash` is a hash of the name line's text without its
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
  /**
   * A hash of the binding's declaration keyword (`const`, `let`, `var`, `using`, `await using`, `function`, `class`)
   * and the path to the name in its binding pattern. A base binding the change removes pays for an added one in the same
   * hunk only when both have it (and `scope` matches through the diff).
   */
  shapeHash: string;
  /**
   * Where the innermost function that holds the binding starts (`getStart`, so not a comment above it): its line (by
   * `\n`) and its column on that line; line 0 at the top level of the file. TI17 maps the line through the diff's hunks
   * to tie an edited binding to the same function at the base.
   */
  scope: { line: number; column: number };
}

/** The most characters of a name line `lineHash` reads, so a long line with many bindings costs a bounded hash each. */
const LINE_HASH_CHARS = 400;

/** `RunnerBinding.lineHash` of one line's text: its first `LINE_HASH_CHARS` characters, white space trimmed, hashed. */
export function lineHashOfText(text: string): string {
  return fnv1a32Hex(text.slice(0, LINE_HASH_CHARS).trim());
}

/**
 * What `collectRunnerBindings` reads of a file beyond a node: line numbers as git and the diff count them (a line ends
 * only at `\n`; TypeScript's own line map also ends one at a lone `\r`, U+2028 and U+2029, which would put a binding on
 * another line than the diff's), the hash of a line, and the line where the innermost function holding a node starts
 * (`RunnerBinding.scope`). Built once per file, on the first declaration; a position is found by binary search, and
 * each node's function is found once. `vitestTests` gives the local names the file imports Vitest's own `test` under
 * (`vitestTestImports`), read once, when first asked for.
 */
export interface BindingContext {
  lineOf(position: number): number;
  hashOf(line: number): string;
  scopeOf(node: ts.Node): { line: number; column: number };
  vitestTests(): ReadonlySet<string>;
}

/** `BindingContext` of a parsed file. */
export function createBindingContext(sourceFile: ts.SourceFile): BindingContext {
  const text = sourceFile.text;
  const starts: number[] = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  const scopes = new Map<ts.Node, { line: number; column: number }>();
  const lineOf = (position: number): number => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((starts[mid] as number) <= position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const top = { line: 0, column: 0 };
  let vitestTests: ReadonlySet<string> | null = null;
  return {
    lineOf,
    vitestTests() {
      vitestTests ??= vitestTestImports(sourceFile);
      return vitestTests;
    },
    hashOf(line) {
      const start = starts[line - 1] ?? text.length;
      const end = Math.min(starts[line] ?? text.length, start + LINE_HASH_CHARS);
      return lineHashOfText(text.slice(start, end));
    },
    scopeOf(node) {
      // Up the parents to the first node whose function is known, a function, or the file; then each node on the way
      // is filled in, so every node is visited once per file.
      const chain: ts.Node[] = [];
      let at: ts.Node | undefined = node;
      let known = top;
      while (at !== undefined) {
        const memo = scopes.get(at);
        if (memo !== undefined) {
          known = memo;
          break;
        }
        if (ts.isFunctionLike(at)) {
          const start = at.getStart(sourceFile);
          const line = lineOf(start);
          known = { line, column: start - (starts[line - 1] ?? 0) };
          scopes.set(at, known);
          break;
        }
        chain.push(at);
        at = at.parent;
      }
      for (const step of chain) scopes.set(step, known);
      return known;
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

/** The modules whose default export, `strict` export and `require` value are node:assert's `assert` itself. */
const ASSERT_MODULES: ReadonlySet<string> = new Set(["node:assert", "assert", "node:assert/strict", "assert/strict"]);

/**
 * Whether binding `name` to `property` of runner module `module` binds the runner itself (`property` null: the module's
 * own value, the namespace of an `import()` or what a `require` returns). The same property name always is. A module's
 * own value, its `default` and (for node:assert) its `strict` are only where that is the runner of that name: `assert`
 * from node:assert or its strict form, and `test` from node:test (whose `require` value and default export are `test`).
 * So `assert` bound to node:test's default, which turns `assert(false)` into a passing subtest, is a shadow.
 */
export function isRunnerProperty(property: string | null, name: string, module: string): boolean {
  if (property === name) return true;
  if (ASSERT_MODULES.has(module)) {
    return name === "assert" && (property === null || property === "default" || property === "strict");
  }
  if (module === "node:test") return name === "test" && (property === null || property === "default");
  return false;
}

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

/**
 * The runner module a value loads: a `require` call, or an `import()` call (optionally awaited), of a runner module by
 * a string literal. Null for anything else.
 */
function runnerModuleCall(value: ts.Expression): string | null {
  let at = stripWrappers(value);
  if (ts.isAwaitExpression(at)) at = stripWrappers(at.expression);
  if (!ts.isCallExpression(at)) return null;
  const callee = at.expression;
  const isRequire = ts.isIdentifier(callee) && callee.text === "require" && at.arguments.length === 1;
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword && at.arguments.length >= 1;
  if (!isRequire && !isImport) return null;
  const specifier = at.arguments[0];
  return specifier !== undefined && ts.isStringLiteral(specifier) && RUNNER_REQUIRE_MODULES.has(specifier.text)
    ? specifier.text
    : null;
}

/**
 * What a declarator's value is, when it is a runner module: `{ module, member: null }` for the module's own value, or
 * `{ module, member }` for one property of it (the `.expect` of a `require` call of vitest). Parentheses and type-only
 * wrappers are taken off first. Null for anything else: two properties or more (`.it.skip`), a `require` call followed
 * by `|| stub`, a template-literal specifier, a module outside the eight, `import.meta.vitest` (a file can assign it).
 * A local binding of `require` itself is not followed, as on the line reader.
 */
function runnerModuleValue(initializer: ts.Expression | undefined): { module: string; member: string | null } | null {
  if (initializer === undefined) return null;
  const at = stripWrappers(initializer);
  const own = runnerModuleCall(at);
  if (own !== null) return { module: own, member: null };
  if (ts.isPropertyAccessExpression(at) && ts.isIdentifier(at.name)) {
    const module = runnerModuleCall(at.expression);
    if (module !== null) return { module, member: at.name.text };
  }
  return null;
}

/** Vitest's test function under its two exported names; `extend` on either gives a test function of the same kind. */
const VITEST_TEST_NAMES: ReadonlySet<string> = new Set(["test", "it"]);

/** Whether a node declares a name that can bind at run time: an import, a variable, a function, a class, an enum or a namespace. */
function declaresName(node: ts.Node): node is ts.NamedDeclaration {
  return (
    ts.isImportClause(node) ||
    ts.isNamespaceImport(node) ||
    ts.isImportSpecifier(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isBindingElement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node)
  );
}

/**
 * Takes out of `names` every name the file declares more than once outside its functions, in any block. Vitest runs a
 * TypeScript file that imports `test as base` and declares `base` again, and a call of `base` there reaches the local
 * declaration, not Vitest. Function bodies and parameters are not entered: a name bound there is another name. An
 * explicit stack, so a deep file cannot overflow the call stack; every node is visited at most once.
 */
function dropRedeclared(sourceFile: ts.SourceFile, names: Set<string>): void {
  const seen = new Set<string>();
  const stack: ts.Node[] = [sourceFile];
  for (let node = stack.pop(); node !== undefined && names.size > 0; node = stack.pop()) {
    if (declaresName(node) && node.name !== undefined && ts.isIdentifier(node.name) && names.has(node.name.text)) {
      if (seen.has(node.name.text)) names.delete(node.name.text);
      seen.add(node.name.text);
    }
    if (!ts.isFunctionLike(node)) {
      ts.forEachChild(node, (child) => {
        stack.push(child);
      });
    }
  }
}

/**
 * The local names of the named, not type-only imports of `test` or `it` from `vitest` (`import { test as base }`), but
 * none the file declares again (`dropRedeclared`). Reads the file's top-level statements, the only place an import
 * stands: one may stand below the binding that uses it.
 */
function vitestTestImports(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    const specifier = statement.moduleSpecifier;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (!ts.isStringLiteral(specifier) || specifier.text !== "vitest") continue;
    const bindings = clause.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (!element.isTypeOnly && VITEST_TEST_NAMES.has((element.propertyName ?? element.name).text)) {
        names.add(element.name.text);
      }
    }
  }
  dropRedeclared(sourceFile, names);
  return names;
}

/**
 * Whether a declarator is Vitest's documented way to add fixtures (CORE-1647): a top-level `const` named `test` or `it`
 * whose value, parentheses and type-only wrappers taken off, is exactly `<base>.extend(...)`, where the file imports
 * `<base>` as Vitest's own `test` or `it` and declares it nowhere else (`vitestTestImports`). That call gives a new test function with no modifier, so
 * the name is still the runner. Anything more or less is a shadow: `base.skip`, `base.extend(...).skip`, a second
 * `.extend(...)`, an optional call, `let` or `var`, a binding inside a function or a block, another module's `test`. The
 * argument of `extend` is not read.
 */
function isVitestExtend(
  declaration: ts.VariableDeclaration,
  list: ts.VariableDeclarationList,
  context: BindingContext,
): boolean {
  const { name, initializer } = declaration;
  if (!ts.isIdentifier(name) || !VITEST_TEST_NAMES.has(name.text) || initializer === undefined) return false;
  const statement = list.parent;
  if (listKeyword(list) !== "const" || !ts.isVariableStatement(statement) || !ts.isSourceFile(statement.parent)) {
    return false;
  }
  const call = stripWrappers(initializer);
  if (!ts.isCallExpression(call) || call.questionDotToken !== undefined) return false;
  const callee = call.expression;
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.questionDotToken === undefined &&
    callee.name.text === "extend" &&
    ts.isIdentifier(callee.expression) &&
    context.vitestTests().has(callee.expression.text)
  );
}

/** A runner name a declarator binds as a shadow, with the path to it in the declarator's binding pattern. */
interface ShadowName {
  id: ts.Identifier;
  path: string;
}

/** The text of a binding element's property (`{ key: name }`, or the name of a shorthand `{ name }`); null when computed. */
function propertyTextOf(element: ts.BindingElement): string | null {
  const property = element.propertyName;
  if (property === undefined) return ts.isIdentifier(element.name) ? element.name.text : null;
  return ts.isIdentifier(property) || ts.isStringLiteral(property) || ts.isNumericLiteral(property)
    ? property.text
    : null;
}

/**
 * The runner names a declarator binds as a shadow, in source order: every identifier of its name, through object and
 * array binding patterns to any depth (an explicit stack, so a deep pattern cannot overflow the call stack), except one
 * the runner module itself binds (`runnerModuleValue`, `isRunnerProperty`), judged name by name. A plain name is the
 * runner when it is bound to a property of the same name, or to what `isRunnerProperty` allows for its module. In an
 * object pattern over the module's own value, only a top-level element with no default, no rest and no nested pattern
 * whose property `isRunnerProperty` allows is the runner; `{ nope: expect = stub }`, `{ it: { skip: it } }`,
 * `{ skip: test }`, `{ default: assert }` over node:test and every array pattern are shadows.
 */
function shadowNames(declaration: ts.VariableDeclaration): ShadowName[] {
  const value = runnerModuleValue(declaration.initializer);
  const name = declaration.name;
  if (ts.isIdentifier(name)) {
    if (!RUNNER_NAMES.has(name.text)) return [];
    const isRunner = value !== null && isRunnerProperty(value.member, name.text, value.module);
    return isRunner ? [] : [{ id: name, path: "" }];
  }
  const found: ShadowName[] = [];
  const stack: Array<{ name: ts.BindingName; path: string }> = [];
  name.elements.forEach((element, index) => {
    if (!ts.isBindingElement(element)) return;
    const propertyText = propertyTextOf(element);
    const isRunner =
      value !== null &&
      value.member === null &&
      ts.isObjectBindingPattern(name) &&
      element.dotDotDotToken === undefined &&
      element.initializer === undefined &&
      ts.isIdentifier(element.name) &&
      propertyText !== null &&
      isRunnerProperty(propertyText, element.name.text, value.module);
    if (!isRunner) stack.push({ name: element.name, path: pathStep(name, element, index) });
  });
  for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
    const { name: bound, path } = at;
    if (ts.isIdentifier(bound)) {
      if (RUNNER_NAMES.has(bound.text)) found.push({ id: bound, path });
      continue;
    }
    bound.elements.forEach((element, index) => {
      if (ts.isBindingElement(element))
        stack.push({ name: element.name, path: `${path}${pathStep(bound, element, index)}` });
    });
  }
  return found.sort((a, b) => a.id.pos - b.id.pos);
}

/** One step of a binding-pattern path: `.key` (or `.?` for a computed key) in an object pattern, `[index]` in an array one, `...` for a rest. */
function pathStep(pattern: ts.BindingPattern, element: ts.BindingElement, index: number): string {
  const rest = element.dotDotDotToken === undefined ? "" : "...";
  if (ts.isArrayBindingPattern(pattern)) return `${rest}[${index}]`;
  return `${rest}.${propertyTextOf(element) ?? "?"}`;
}

/** The keyword of a declaration list: `const`, `let`, `var`, `using` or `await using`. */
function listKeyword(list: ts.VariableDeclarationList): string {
  const flags = list.flags;
  if ((flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing) return "await using";
  if (flags & ts.NodeFlags.Using) return "using";
  if (flags & ts.NodeFlags.Const) return "const";
  if (flags & ts.NodeFlags.Let) return "let";
  return "var";
}

/**
 * Appends to `into` the runner-name bindings `node` makes, when it is a `const`, `let`, `var` (or `using`) declaration
 * list, a function declaration with a body or a named class declaration. The caller passes only nodes outside an
 * ambient context; `declare` on the node itself is the caller's check too. A declaration list covers every place one
 * stands (a statement, a `for`, `for…in` or `for…of` head). A name the runner module itself binds (`shadowNames`), or
 * Vitest's own test extended with fixtures (`isVitestExtend`), is not one here. Parameters, `catch` bindings, imports,
 * enums and namespaces are not read.
 */
export function collectRunnerBindings(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  context: BindingContext,
  into: RunnerBinding[],
): void {
  if (ts.isVariableDeclarationList(node)) {
    let startLine = 0;
    let prefix: string | null = null;
    for (const declaration of node.declarations) {
      if (isVitestExtend(declaration, node, context)) continue;
      for (const { id, path } of shadowNames(declaration)) {
        if (prefix === null) {
          startLine = context.lineOf(node.getStart(sourceFile));
          prefix = listKeyword(node);
        }
        const nameLine = context.lineOf(id.getStart(sourceFile));
        into.push({
          name: id.text,
          form: "var",
          startLine,
          nameLine,
          lineHash: context.hashOf(nameLine),
          shapeHash: fnv1a32Hex(`${prefix}\u0000${path}`),
          scope: context.scopeOf(node),
        });
      }
    }
    return;
  }
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    if (ts.isFunctionDeclaration(node) && node.body === undefined) return;
    const id = node.name;
    if (id === undefined || !RUNNER_NAMES.has(id.text)) return;
    const nameLine = context.lineOf(id.getStart(sourceFile));
    const form = ts.isFunctionDeclaration(node) ? "function" : "class";
    const scope = node.parent === undefined ? { line: 0, column: 0 } : context.scopeOf(node.parent);
    into.push({
      name: id.text,
      form,
      startLine: context.lineOf(node.getStart(sourceFile)),
      nameLine,
      lineHash: context.hashOf(nameLine),
      shapeHash: fnv1a32Hex(form),
      scope,
    });
  }
}
