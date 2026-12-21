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
   * A hash of what the binding is apart from its text: the declaration's keyword (`const`, `let`, `var`, `using`,
   * `await using`, `function`, `class`), the path to the name in its binding pattern, and the chain of functions that
   * hold it, each named by its own name or, for a callback, by the call's callee and first string argument
   * (`it("adds")`). A base binding the change removes pays for an added one in the same hunk only when both have it.
   */
  shapeHash: string;
}

/** The most characters of a name line `lineHash` reads, so a long line with many bindings costs a bounded hash each. */
const LINE_HASH_CHARS = 400;

/** `RunnerBinding.lineHash` of one line's text: its first `LINE_HASH_CHARS` characters, white space trimmed, hashed. */
export function lineHashOfText(text: string): string {
  return fnv1a32Hex(text.slice(0, LINE_HASH_CHARS).trim());
}

/** The most characters of a callee or a first string argument a scope label keeps. */
const SCOPE_LABEL_CHARS = 120;

/**
 * What `collectRunnerBindings` reads of a file beyond a node: line numbers as git and the diff count them (a line ends
 * only at `\n`; TypeScript's own line map also ends one at a lone `\r`, U+2028 and U+2029, which would put a binding on
 * another line than the diff's), the hash of a line, and the scope label of a node (`RunnerBinding.shapeHash`). Built
 * once per file, on the first declaration; a position is found by binary search, and each node's scope is worked out
 * once.
 */
export interface BindingContext {
  lineOf(position: number): number;
  hashOf(line: number): string;
  scopeOf(node: ts.Node): string;
}

/** The label of one function-like node in a scope chain: its name, or the call it is an argument of. */
function scopeLabel(node: ts.Node, text: string): string {
  const parent = node.parent;
  if (parent !== undefined && ts.isCallExpression(parent) && parent.arguments.some((arg) => arg === node)) {
    const callee = text.slice(parent.expression.pos, parent.expression.end).trim().slice(0, SCOPE_LABEL_CHARS);
    const first = parent.arguments[0];
    const title =
      first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
        ? first.text.slice(0, SCOPE_LABEL_CHARS)
        : "";
    return `call\u0000${callee}\u0000${title}`;
  }
  const name = (node as ts.NamedDeclaration).name;
  if (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))) {
    return `named\u0000${node.kind}\u0000${name.text.slice(0, SCOPE_LABEL_CHARS)}`;
  }
  return `kind\u0000${node.kind}`;
}

/** `BindingContext` of a parsed file. */
export function createBindingContext(sourceFile: ts.SourceFile): BindingContext {
  const text = sourceFile.text;
  const starts: number[] = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  const scopes = new Map<ts.Node, string>();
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
    scopeOf(node) {
      // Up the parents to the first node whose scope is known (or the file), then back down: each node once per file.
      const chain: ts.Node[] = [];
      let at: ts.Node | undefined = node;
      let known = "";
      while (at !== undefined) {
        const memo = scopes.get(at);
        if (memo !== undefined) {
          known = memo;
          break;
        }
        chain.push(at);
        at = at.parent;
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const step = chain[i] as ts.Node;
        if (ts.isFunctionLike(step) || ts.isClassLike(step)) known = fnv1a32Hex(`${known}/${scopeLabel(step, text)}`);
        scopes.set(step, known);
      }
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
 * stands (a statement, a `for`, `for…in` or `for…of` head). A name the runner module itself binds (`shadowNames`) is
 * not one here. Parameters, `catch` bindings, imports, enums and namespaces are not read.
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
      for (const { id, path } of shadowNames(declaration)) {
        if (prefix === null) {
          startLine = context.lineOf(node.getStart(sourceFile));
          prefix = `${listKeyword(node)}\u0000${context.scopeOf(node)}`;
        }
        const nameLine = context.lineOf(id.getStart(sourceFile));
        into.push({
          name: id.text,
          form: "var",
          startLine,
          nameLine,
          lineHash: context.hashOf(nameLine),
          shapeHash: fnv1a32Hex(`${prefix}\u0000${path}`),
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
    const scope = node.parent === undefined ? "" : context.scopeOf(node.parent);
    into.push({
      name: id.text,
      form,
      startLine: context.lineOf(node.getStart(sourceFile)),
      nameLine,
      lineHash: context.hashOf(nameLine),
      shapeHash: fnv1a32Hex(`${form}\u0000${scope}`),
    });
  }
}
