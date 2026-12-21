import ts from "typescript5";
import { MAX_TEST_INDEX_DEPTH } from "./types.js";

/** Maximum expression unwrapping / method-chain steps per filtered-table check. */
const MAX_FILTER_CHAIN_HOPS = 32;
/** Maximum `const` indirection hops when resolving a local filtered-table variable. */
const MAX_FILTER_VAR_HOPS = 4;

const LOOP_METHODS: ReadonlySet<string> = new Set(["forEach", "map", "flatMap"]);

function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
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
 * The 1-based line of a filtered or conditionally-emptied table expression, else null.
 *
 * Matches:
 * - `.filter(...)` / `?.filter(...)` / `["filter"](...)` anywhere in a receiver/method chain (up to 32 hops);
 * - `Array.from(...)`, `Object.values/entries/keys(...)` and `[...x]` wrapping a filtered table;
 * - an empty array literal `[]`;
 * - a conditional expression `cond ? a : b`;
 * - a single-bound same-file `const` in `filteredVars`.
 *
 * Does not match plain identifiers, `rows ?? []`, or unfiltered `.map`/`.slice` chains.
 * Every `ts.` value is read inside a function, never at module level.
 */
export function filteredTableLine(
  expr: ts.Expression | undefined,
  sourceFile: ts.SourceFile,
  filteredVars?: ReadonlyMap<string, number>,
): number | null {
  if (expr === undefined) return null;
  const pending: ts.Expression[] = [expr];
  let visited = 0;
  while (pending.length > 0 && visited < MAX_FILTER_CHAIN_HOPS) {
    visited++;
    const current = unwrapExpression(pending.pop() as ts.Expression);
    if (ts.isIdentifier(current)) {
      const found = filteredVars?.get(current.text);
      if (found !== undefined) return found;
      continue;
    }
    if (ts.isConditionalExpression(current)) {
      return lineOf(sourceFile, current.getStart(sourceFile));
    }
    if (ts.isArrayLiteralExpression(current)) {
      if (current.elements.length === 0) return lineOf(sourceFile, current.getStart(sourceFile));
      for (let i = current.elements.length - 1; i >= 0; i--) {
        const element = current.elements[i] as ts.Expression;
        if (ts.isSpreadElement(element)) pending.push(element.expression);
      }
      continue;
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapExpression(current.expression);
      const member = accessMember(callee);
      if (member !== null && member.name === "filter") {
        return lineOf(sourceFile, member.node.getStart(sourceFile));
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
 * If `node` is `<filtered>.forEach(cb)`, `<filtered>.map(cb)` or `<filtered>.flatMap(cb)`, returns the filter line
 * and the call's arguments (so the walk marks tests registered inside the callback); else null.
 */
export function filteredLoopCall(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  filteredVars?: ReadonlyMap<string, number>,
): { line: number; args: readonly ts.Expression[] } | null {
  if (node.arguments.length === 0) return null;
  const callee = unwrapExpression(node.expression);
  const member = accessMember(callee);
  if (member === null || !LOOP_METHODS.has(member.name)) return null;
  const line = filteredTableLine(member.receiver, sourceFile, filteredVars);
  return line === null ? null : { line, args: node.arguments };
}

/** The receiver of `<expr>.length`, else null. */
function lengthReceiver(expr: ts.Expression): ts.Expression | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "length") return unwrapped.expression;
  return null;
}

/**
 * For a classic `for (let i = 0; i < filtered.length; i++)` loop whose condition compares against `<filtered>.length`,
 * returns the filter line; else null.
 */
export function forStatementFilterLine(
  node: ts.ForStatement,
  sourceFile: ts.SourceFile,
  filteredVars?: ReadonlyMap<string, number>,
): number | null {
  if (node.condition === undefined) return null;
  const cond = unwrapExpression(node.condition);
  if (!ts.isBinaryExpression(cond)) return null;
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
    const line = filteredTableLine(right, sourceFile, filteredVars);
    if (line !== null) return line;
  }
  const left = lengthReceiver(cond.left);
  return left === null ? null : filteredTableLine(left, sourceFile, filteredVars);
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
 * `const active = rows.filter(...); const mapped = active.map(...);`), mapped to the 1-based line of the filter.
 * Returns `"too-deep"` if the tree exceeds `MAX_TEST_INDEX_DEPTH`. Iterative and linear in file size.
 */
export function readFilteredTableVars(sourceFile: ts.SourceFile): ReadonlyMap<string, number> | "too-deep" {
  const candidates = new Map<string, ts.Expression>();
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
      const isConst = (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
      const isDeclare = node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true;
      if (isConst && !isDeclare) {
        for (const declaration of node.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
            candidates.set(declaration.name.text, declaration.initializer);
          }
        }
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

  const singleBound = new Map<string, ts.Expression>();
  for (const [name, init] of candidates) {
    if (counts.get(name) === 1) singleBound.set(name, init);
  }
  const resolved = new Map<string, number>();
  for (let hop = 0; hop < MAX_FILTER_VAR_HOPS; hop++) {
    let added = false;
    for (const [name, init] of singleBound) {
      if (resolved.has(name)) continue;
      const line = filteredTableLine(init, sourceFile, resolved);
      if (line !== null) {
        resolved.set(name, line);
        added = true;
      }
    }
    if (!added) break;
  }
  return resolved;
}
