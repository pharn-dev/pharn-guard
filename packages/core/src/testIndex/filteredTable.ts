import ts from "typescript5";
import { MAX_TEST_INDEX_DEPTH } from "./types.js";

/** Maximum expression unwrapping / method-chain steps per filtered-table check. */
const MAX_FILTER_CHAIN_HOPS = 32;
/** Loop calls with a named callback (`rows.filter(...).forEach(register)`) a file is read for. */
const MAX_NAMED_LOOP_CALLS = 1000;
/** Maximum `const` indirection hops when resolving a local filtered-table variable. */
const MAX_FILTER_VAR_HOPS = 4;

const LOOP_METHODS: ReadonlySet<string> = new Set(["forEach", "map", "flatMap"]);
/** Constructors whose first argument is the table they iterate (`new Set(rows.filter(...))`). */
const WRAPPING_CONSTRUCTORS: ReadonlySet<string> = new Set(["Set", "Map"]);
/** Nodes a `flatMap` callback is searched for an empty array literal; past it the callback is not read as a filter. */
const MAX_FLATMAP_NODES = 256;

function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

/** A range of 1-based lines, first and last included. */
export type LineRange = readonly [number, number];

/**
 * A filtered or conditionally emptied table: `line` is where TI03 reports it (the `filter` name, the conditional or
 * the empty array literal), and `ranges` are the lines whose edit changes what the table keeps (CORE-1291): the whole
 * `.filter(...)` call, conditional or empty literal, and the declaration of a same-file predicate the filter names.
 */
export interface FilterHit {
  line: number;
  ranges: readonly LineRange[];
}

/** The lines of a node, from its first token to its end. */
function rangeOf(node: ts.Node, sourceFile: ts.SourceFile): LineRange {
  return [lineOf(sourceFile, node.getStart(sourceFile)), lineOf(sourceFile, node.end)];
}

/** A file's single-bound filtered `const` tables and its single-bound predicate declarations, by name. */
interface FileFilters {
  vars: ReadonlyMap<string, FilterHit>;
  predicates: ReadonlyMap<string, LineRange>;
}

/** The value of a numeric literal, or of `-` before one, else null. */
function numberOf(expr: ts.Expression): number | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isNumericLiteral(unwrapped)) return Number(unwrapped.text);
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapped.operand)
  ) {
    return -Number(unwrapped.operand.text);
  }
  return null;
}

/** An object literal `{ length: 0 }` (what `Array.from({ length: 0 })` iterates): no rows. */
function isZeroLengthObject(expr: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(expr)) return false;
  return expr.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === "length" &&
      numberOf(property.initializer) === 0,
  );
}

/** `.slice(a, b)` with literal bounds that keep no row: `b <= a` with both at least 0, or `b` 0. */
function isEmptySlice(call: ts.CallExpression): boolean {
  const [start, end] = call.arguments;
  if (start === undefined || end === undefined) return false;
  const from = numberOf(start);
  const to = numberOf(end);
  if (from === null || to === null) return false;
  return to === 0 || (from >= 0 && to >= 0 && to <= from);
}

/** Whether a `flatMap` callback holds an empty array literal (`(r) => (r.on ? [r] : [])`): it can drop rows. */
function flatMapDrops(call: ts.CallExpression): boolean {
  const callback = call.arguments[0];
  if (callback === undefined) return false;
  const pending: ts.Node[] = [callback];
  let seen = 0;
  while (pending.length > 0 && seen < MAX_FLATMAP_NODES) {
    seen++;
    const node = pending.pop() as ts.Node;
    if (ts.isArrayLiteralExpression(node) && node.elements.length === 0) return true;
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return false;
}

/** Unwraps transparent JS/TS wrappers iteratively (parentheses, `as`, `satisfies`, `!`, `<T>x`, `await`). */
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (let i = 0; i < MAX_FILTER_CHAIN_HOPS; i++) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isAwaitExpression(current)) current = current.expression;
    else break;
  }
  return current;
}

/** The property name of a `.name` or `["name"]` access, with its AST node and receiver, else null. */
function accessMember(callee: ts.Expression): { name: string; node: ts.Node; receiver: ts.Expression } | null {
  if (ts.isPropertyAccessExpression(callee)) {
    return { name: callee.name.text, node: callee.name, receiver: callee.expression };
  }
  if (
    ts.isElementAccessExpression(callee) &&
    (ts.isStringLiteral(callee.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(callee.argumentExpression))
  ) {
    return { name: callee.argumentExpression.text, node: callee.argumentExpression, receiver: callee.expression };
  }
  return null;
}

/** Whether `callee` is `Array.from`, `Object.values`, `Object.entries` or `Object.keys`. */
function isCollectionWrapper(callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
  const root = callee.expression.text;
  const member = callee.name.text;
  if (root === "Array") return member === "from";
  if (root === "Object") return member === "values" || member === "entries" || member === "keys";
  return false;
}

/**
 * A filtered or conditionally-emptied table expression, else null.
 *
 * Matches:
 * - `.filter(...)` / `?.filter(...)` / `["filter"](...)` anywhere in a receiver/method chain (up to 32 hops);
 * - `Array.from(...)`, `Object.values/entries/keys(...)` and `[...x]` wrapping a filtered table;
 * - an empty array literal `[]`;
 * - a conditional expression `cond ? a : b`, and the left side of `??` or `||` when it is one of these;
 * - `.slice(a, b)` with literal bounds that keep nothing, and a `.flatMap(cb)` whose callback holds `[]`;
 * - `new Set(x)` and `new Map(x)` over a filtered table, `new Array()`, `new Array(0)` and `{ length: 0 }`;
 * - a single-bound same-file `const` or `let` in `filters.vars`.
 *
 * Does not match plain identifiers, `rows ?? []`, or unfiltered `.map`/`.slice` chains. A filter whose first argument
 * names a predicate in `filters.predicates` also carries that declaration's lines.
 * Every `ts.` value is read inside a function, never at module level.
 */
function filteredTableHit(
  expr: ts.Expression | undefined,
  sourceFile: ts.SourceFile,
  filters: FileFilters,
): FilterHit | null {
  if (expr === undefined) return null;
  const pending: ts.Expression[] = [expr];
  let visited = 0;
  while (pending.length > 0 && visited < MAX_FILTER_CHAIN_HOPS) {
    visited++;
    const current = unwrapExpression(pending.pop() as ts.Expression);
    if (ts.isIdentifier(current)) {
      const found = filters.vars.get(current.text);
      if (found !== undefined) return found;
      continue;
    }
    if (ts.isConditionalExpression(current)) {
      return { line: lineOf(sourceFile, current.getStart(sourceFile)), ranges: [rangeOf(current, sourceFile)] };
    }
    if (ts.isBinaryExpression(current)) {
      // `(cond ? null : rows) ?? []`: the left side decides; `rows ?? []` alone still reads as unfiltered.
      const op = current.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) pending.push(current.left);
      continue;
    }
    if (isZeroLengthObject(current)) {
      return { line: lineOf(sourceFile, current.getStart(sourceFile)), ranges: [rangeOf(current, sourceFile)] };
    }
    if (ts.isNewExpression(current)) {
      const ctor = unwrapExpression(current.expression);
      if (ts.isIdentifier(ctor) && WRAPPING_CONSTRUCTORS.has(ctor.text) && current.arguments?.[0] !== undefined) {
        pending.push(current.arguments[0]);
      } else if (
        ts.isIdentifier(ctor) &&
        ctor.text === "Array" &&
        (current.arguments === undefined ||
          current.arguments.length === 0 ||
          (current.arguments.length === 1 && numberOf(current.arguments[0] as ts.Expression) === 0))
      ) {
        return { line: lineOf(sourceFile, current.getStart(sourceFile)), ranges: [rangeOf(current, sourceFile)] };
      }
      continue;
    }
    if (ts.isArrayLiteralExpression(current)) {
      if (current.elements.length === 0) {
        return { line: lineOf(sourceFile, current.getStart(sourceFile)), ranges: [rangeOf(current, sourceFile)] };
      }
      for (let i = current.elements.length - 1; i >= 0; i--) {
        const element = current.elements[i] as ts.Expression;
        if (ts.isSpreadElement(element)) pending.push(element.expression);
      }
      continue;
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapExpression(current.expression);
      const member = accessMember(callee);
      if (
        member !== null &&
        (member.name === "filter" ||
          (member.name === "slice" && isEmptySlice(current)) ||
          (member.name === "flatMap" && flatMapDrops(current)))
      ) {
        const line = lineOf(sourceFile, member.node.getStart(sourceFile));
        const ranges: LineRange[] = [[line, lineOf(sourceFile, current.end)]];
        const predicate = current.arguments[0] === undefined ? undefined : unwrapExpression(current.arguments[0]);
        if (predicate !== undefined && ts.isIdentifier(predicate)) {
          const declared = filters.predicates.get(predicate.text);
          if (declared !== undefined) ranges.push(declared);
        }
        return { line, ranges };
      }
      if (isCollectionWrapper(callee) && current.arguments[0] !== undefined) {
        pending.push(current.arguments[0]);
        continue;
      }
      if (member !== null) {
        pending.push(member.receiver);
      }
    }
  }
  return null;
}

/**
 * If `node` is `<filtered>.forEach(cb)`, `<filtered>.map(cb)` or `<filtered>.flatMap(cb)`, returns the filter
 * and the call's arguments (so the walk marks tests registered inside the callback); else null.
 */
function filteredLoopCall(
  node: ts.CallExpression,
  table: (expr: ts.Expression | undefined) => FilterHit | null,
): { hit: FilterHit; args: readonly ts.Expression[] } | null {
  if (node.arguments.length === 0) return null;
  const callee = unwrapExpression(node.expression);
  const member = accessMember(callee);
  if (member === null || !LOOP_METHODS.has(member.name)) return null;
  const hit = table(member.receiver);
  return hit === null ? null : { hit, args: node.arguments };
}

/**
 * Whether a classic `for` loop never runs its body: one counter declared with a literal start and compared with a
 * literal in the condition (`for (let i = 0; i < 0; i++)`).
 */
function neverRuns(node: ts.ForStatement, cond: ts.BinaryExpression): boolean {
  const init = node.initializer;
  if (init === undefined || !ts.isVariableDeclarationList(init) || init.declarations.length !== 1) return false;
  const declaration = init.declarations[0] as ts.VariableDeclaration;
  if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) return false;
  const start = numberOf(declaration.initializer);
  if (start === null) return false;
  const name = declaration.name.text;
  const left = unwrapExpression(cond.left);
  const right = unwrapExpression(cond.right);
  let value: number | null = null;
  let flipped = false;
  if (ts.isIdentifier(left) && left.text === name) value = numberOf(right);
  else if (ts.isIdentifier(right) && right.text === name) {
    value = numberOf(left);
    flipped = true;
  }
  if (value === null) return false;
  const [a, b] = flipped ? [value, start] : [start, value];
  switch (cond.operatorToken.kind) {
    case ts.SyntaxKind.LessThanToken:
      return !(a < b);
    case ts.SyntaxKind.LessThanEqualsToken:
      return !(a <= b);
    case ts.SyntaxKind.GreaterThanToken:
      return !(a > b);
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return !(a >= b);
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return a === b;
    default:
      return false;
  }
}

/** The receiver of `<expr>.length`, else null. */
function lengthReceiver(expr: ts.Expression): ts.Expression | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "length") return unwrapped.expression;
  return null;
}

/**
 * For a classic `for (let i = 0; i < filtered.length; i++)` loop whose condition compares against `<filtered>.length`,
 * returns the filter; for one whose condition is constantly false (`false`, `0`, `let i = 0; i < 0`), the condition;
 * else null.
 */
function forStatementFilter(
  node: ts.ForStatement,
  table: (expr: ts.Expression | undefined) => FilterHit | null,
  constantHit: (cond: ts.Expression) => FilterHit,
): FilterHit | null {
  if (node.condition === undefined) return null;
  const cond = unwrapExpression(node.condition);
  if (cond.kind === ts.SyntaxKind.FalseKeyword || numberOf(cond) === 0) return constantHit(cond);
  if (!ts.isBinaryExpression(cond)) return null;
  const never = neverRuns(node, cond);
  if (never) return constantHit(cond);
  const op = cond.operatorToken.kind;
  const isCompare =
    op === ts.SyntaxKind.LessThanToken ||
    op === ts.SyntaxKind.LessThanEqualsToken ||
    op === ts.SyntaxKind.GreaterThanToken ||
    op === ts.SyntaxKind.GreaterThanEqualsToken ||
    op === ts.SyntaxKind.ExclamationEqualsToken ||
    op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
  if (!isCompare) return null;
  const right = lengthReceiver(cond.right);
  if (right !== null) {
    const hit = table(right);
    if (hit !== null) return hit;
  }
  const left = lengthReceiver(cond.left);
  return left === null ? null : table(left);
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

interface WalkEntry {
  node: ts.Node;
  depth: number;
  target: boolean;
}

/**
 * Same-file `const` variables bound exactly once whose initializer is a filtered table (up to 4 hops, e.g.
 * `const active = rows.filter(...); const mapped = active.map(...);`; a `let` or `var` too), the same-file variable
 * and function declarations bound exactly once, as the predicates a filter may name, and the single-bound functions a
 * loop over a filtered table calls by name (`rows.filter(...).forEach(register)`). Returns `"too-deep"` if the tree exceeds
 * `MAX_TEST_INDEX_DEPTH`. Iterative and linear in file size.
 */
function readFileFilters(
  sourceFile: ts.SourceFile,
): (FileFilters & { callbacks: ReadonlyMap<ts.Node, FilterHit> }) | "too-deep" {
  const candidates = new Map<string, ts.Expression>();
  const declarations = new Map<string, ts.Node>();
  const loopCalls: Array<{ receiver: ts.Expression; name: string }> = [];
  const counts = new Map<string, number>();
  const bind = (name: ts.Node | undefined): void => {
    if (name === undefined || !ts.isIdentifier(name)) return;
    counts.set(name.text, (counts.get(name.text) ?? 0) + 1);
  };

  const stack: WalkEntry[] = [{ node: sourceFile, depth: 0, target: false }];
  const children: ts.Node[] = [];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { node, depth } = entry;
    if (depth > MAX_TEST_INDEX_DEPTH) return "too-deep";

    let targetChild: ts.Node | undefined;
    if (entry.target && ts.isIdentifier(node)) {
      const parent = node.parent;
      if (!(parent !== undefined && ts.isPropertyAssignment(parent) && parent.name === node)) bind(node);
    }
    if (ts.isVariableStatement(node)) {
      // A `let` or `var` counts as a `const` while nothing else binds or assigns its name (`counts` is 1).
      const isDeclare = node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true;
      if (!isDeclare) {
        for (const declaration of node.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
            candidates.set(declaration.name.text, declaration.initializer);
            declarations.set(declaration.name.text, declaration);
          }
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      declarations.set(node.name.text, node);
    }
    if (ts.isCallExpression(node) && loopCalls.length < MAX_NAMED_LOOP_CALLS) {
      const member = accessMember(unwrapExpression(node.expression));
      if (member !== null && LOOP_METHODS.has(member.name)) {
        const named = node.arguments.find((argument) => ts.isIdentifier(unwrapExpression(argument)));
        if (named !== undefined)
          loopCalls.push({ receiver: member.receiver, name: (unwrapExpression(named) as ts.Identifier).text });
      }
    }
    if (
      ts.isVariableDeclaration(node) ||
      ts.isBindingElement(node) ||
      ts.isParameter(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node) ||
      ts.isImportClause(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportSpecifier(node) ||
      ts.isImportEqualsDeclaration(node)
    ) {
      bind(node.name);
    } else if (ts.isBinaryExpression(node)) {
      if (isAssignmentOperator(node.operatorToken.kind)) {
        bind(node.left);
        if (ts.isArrayLiteralExpression(node.left) || ts.isObjectLiteralExpression(node.left)) targetChild = node.left;
      }
    } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) {
        bind(node.operand);
      }
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      bind(node.initializer);
      if (ts.isArrayLiteralExpression(node.initializer) || ts.isObjectLiteralExpression(node.initializer)) {
        targetChild = node.initializer;
      }
    }

    children.length = 0;
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i] as ts.Node;
      stack.push({ node: child, depth: depth + 1, target: entry.target || child === targetChild });
    }
  }

  const predicates = new Map<string, LineRange>();
  for (const [name, node] of declarations) {
    if (counts.get(name) === 1) predicates.set(name, rangeOf(node, sourceFile));
  }
  const singleBound = new Map<string, ts.Expression>();
  for (const [name, init] of candidates) {
    if (counts.get(name) === 1) singleBound.set(name, init);
  }
  const resolved = new Map<string, FilterHit>();
  for (let hop = 0; hop < MAX_FILTER_VAR_HOPS; hop++) {
    let added = false;
    for (const [name, init] of singleBound) {
      if (resolved.has(name)) continue;
      const hit = filteredTableHit(init, sourceFile, { vars: resolved, predicates });
      if (hit !== null) {
        resolved.set(name, hit);
        added = true;
      }
    }
    if (!added) break;
  }
  // `rows.filter(...).forEach(register)`: the single-bound function `register` names runs once per kept row.
  const callbacks = new Map<ts.Node, FilterHit>();
  const filters = { vars: resolved, predicates };
  for (const { receiver, name } of loopCalls) {
    const declaration = counts.get(name) === 1 ? declarations.get(name) : undefined;
    if (declaration === undefined) continue;
    const fn = ts.isVariableDeclaration(declaration)
      ? declaration.initializer === undefined
        ? undefined
        : unwrapExpression(declaration.initializer)
      : declaration;
    if (fn === undefined || !ts.isFunctionLike(fn) || callbacks.has(fn)) continue;
    const hit = filteredTableHit(receiver, sourceFile, filters);
    if (hit !== null) callbacks.set(fn, hit);
  }
  return { ...filters, callbacks };
}

/** One file's filtered-table reads. Each expression is read once: a repeated read is served from a cache. */
export interface FilterReader {
  /** The filtered table `expr` is (see `filteredTableHit`), else null. */
  table(expr: ts.Expression | undefined): FilterHit | null;
  /** `<filtered>.forEach(cb)`, `.map(cb)` or `.flatMap(cb)`: the filter and the call's arguments, else null. */
  loopCall(node: ts.CallExpression): { hit: FilterHit; args: readonly ts.Expression[] } | null;
  /** A classic `for` loop bounded by `<filtered>.length`, or whose condition is constantly false: the filter, else null. */
  forStatement(node: ts.ForStatement): FilterHit | null;
  /** A single-bound function a loop over a filtered table calls by name (`.forEach(register)`): that filter, else null. */
  callback(node: ts.Node): FilterHit | null;
}

/**
 * The filtered-table reader of one file, or `"too-deep"` when the tree exceeds `MAX_TEST_INDEX_DEPTH`. The cache keeps
 * a file whose method chains each carry a large array literal linear: without it every call of a chain rescans the
 * tables of the calls inside it.
 */
export function createFilterReader(sourceFile: ts.SourceFile): FilterReader | "too-deep" {
  const filters = readFileFilters(sourceFile);
  if (filters === "too-deep") return "too-deep";
  const cache = new Map<ts.Expression, FilterHit | null>();
  const table = (expr: ts.Expression | undefined): FilterHit | null => {
    if (expr === undefined) return null;
    let hit = cache.get(expr);
    if (hit === undefined) {
      hit = filteredTableHit(expr, sourceFile, filters);
      cache.set(expr, hit);
    }
    return hit;
  };
  return {
    table,
    loopCall: (node) => filteredLoopCall(node, table),
    forStatement: (node) =>
      forStatementFilter(node, table, (cond) => ({
        line: lineOf(sourceFile, cond.getStart(sourceFile)),
        ranges: [rangeOf(node.initializer ?? cond, sourceFile), rangeOf(cond, sourceFile)],
      })),
    callback: (node) => filters.callbacks.get(node) ?? null,
  };
}
