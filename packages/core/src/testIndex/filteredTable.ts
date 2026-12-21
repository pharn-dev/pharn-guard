import ts from "typescript5";
import { MAX_TEST_INDEX_DEPTH, type TestFilter } from "./types.js";

/** Maximum expression unwrapping / method-chain steps per filtered-table check. */
const MAX_FILTER_CHAIN_HOPS = 32;
/** Maximum `const` indirection hops when resolving a local filtered-table variable. */
const MAX_FILTER_VAR_HOPS = 4;

const LOOP_METHODS: ReadonlySet<string> = new Set(["forEach", "map", "flatMap"]);
/** Constructors whose first argument is the table they iterate (`new Set(rows.filter(...))`). */
const WRAPPING_CONSTRUCTORS: ReadonlySet<string> = new Set(["Set", "Map"]);
/** The longest part, in characters, whose tokens are compared; a longer one gets an opaque key (`partText`). */
const MAX_PART_CHARS = 64 * 1024;
/** The start of the key of a part too long to compare: TI03 always counts it as edited. */
export const OPAQUE_PART = "\u0000opaque:";
/** Nodes a `flatMap` callback is read for the values it returns; past it the callback is read as a filter. */
const MAX_FLATMAP_NODES = 4096;
/** Hops from a predicate a filter names to the same-file functions it uses (`keep` calls `big`). */
const MAX_PREDICATE_HOPS = 4;
/** Declaration ranges one filter carries for the predicates it names, directly or through others. */
const MAX_PREDICATE_RANGES = 16;
/** Nodes one declaration is read for the other declarations it uses, so nested declarations stay linear. */
const MAX_DECLARATION_NODES = 4096;
/** Names one declaration is read for as the other declarations it uses. */
const MAX_DECLARATION_REFS = 64;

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
export type FilterHit = TestFilter;

/** The lines of a node, from its first token to its end. */
function rangeOf(node: ts.Node, sourceFile: ts.SourceFile): LineRange {
  return [lineOf(sourceFile, node.getStart(sourceFile)), lineOf(sourceFile, node.end)];
}

/** A single-bound same-file declaration a filter may name: its node, its lines and the other such names it uses. */
interface Predicate {
  node: ts.Node;
  range: LineRange;
  /** The other predicates it uses (`usedNames`), worked out the first time a filter reaches it. */
  refs?: readonly string[];
  /** Its `tokenText`, worked out the first time a filter names it. */
  text?: string;
}

/** One stretch of a filter whose edit changes it: its lines and its `tokenText`. */
interface Part {
  range: LineRange;
  text: string;
}

/**
 * The `tokenText` of a stretch of the file, or, past `MAX_PART_CHARS`, a key that starts with `OPAQUE_PART` and
 * names only its length: TI03 counts such a part as edited whenever an added line falls in it, so a huge table costs
 * no tokenizing per level of nesting and still fails closed (CORE-1291, fifth review of #447).
 */
function partText(sourceFile: ts.SourceFile, start: number, end: number): string {
  if (end - start > MAX_PART_CHARS) return `${OPAQUE_PART}${end - start}`;
  return tokenText(sourceFile.text.slice(start, end));
}

/** The part a node is. */
function partOf(node: ts.Node, sourceFile: ts.SourceFile): Part {
  const start = node.getStart(sourceFile);
  return { range: rangeOf(node, sourceFile), text: partText(sourceFile, start, node.end) };
}

/** A filter at `line` made of `parts`. */
function hitOf(line: number, parts: readonly Part[]): FilterHit {
  return { line, ranges: parts.map((part) => part.range), texts: parts.map((part) => part.text) };
}

/** A filter that is one node, reported at its first line. */
function nodeHit(node: ts.Node, sourceFile: ts.SourceFile): FilterHit {
  return hitOf(lineOf(sourceFile, node.getStart(sourceFile)), [partOf(node, sourceFile)]);
}

/** A file's single-bound filtered tables and its single-bound declarations, by name. */
interface FileFilters {
  vars: ReadonlyMap<string, FilterHit>;
  predicates: ReadonlyMap<string, Predicate>;
}

/**
 * The tokens of a stretch of JS/TS source joined by single spaces, comments, whitespace and a trailing comma before
 * `)`, `]` or `}` left out: two stretches that give the same text differ only in layout and comments (CORE-1291,
 * third and fourth review of #447).
 */
export function tokenText(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const token = scanner.getTokenText();
    if ((token === ")" || token === "]" || token === "}") && tokens[tokens.length - 1] === ",") tokens.pop();
    tokens.push(token);
  }
  return tokens.join(" ");
}

/**
 * The parts whose edit changes what a conditional table keeps: its condition, a branch that is not an array literal
 * with rows, and each spread of one that is (`[...rows.filter(...)]`); a row added to or taken from an array literal
 * keeps more or fewer rows of data, not fewer runs of the same test (CORE-1291, fourth review of #447).
 */
function conditionalParts(node: ts.ConditionalExpression, sourceFile: ts.SourceFile): Part[] {
  const parts: Part[] = [partOf(node.condition, sourceFile)];
  for (const branch of [node.whenTrue, node.whenFalse]) {
    const unwrapped = unwrapExpression(branch);
    if (ts.isArrayLiteralExpression(unwrapped) && unwrapped.elements.length > 0) {
      for (const element of unwrapped.elements) {
        if (ts.isSpreadElement(element)) parts.push(partOf(element, sourceFile));
      }
    } else {
      parts.push(partOf(branch, sourceFile));
    }
  }
  return parts;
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

/** Whether an expression is a literal that is always falsy or nullish: `null`, `undefined`, `false`, `0`, `""`. */
function isFalsyLiteral(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  return (
    unwrapped.kind === ts.SyntaxKind.NullKeyword ||
    unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined") ||
    numberOf(unwrapped) === 0 ||
    (ts.isStringLiteral(unwrapped) && unwrapped.text === "")
  );
}

/**
 * Whether a `flatMap` callback can drop a row: a value it returns (its expression body, or a `return` of its block body
 * outside nested functions) is an empty array literal, a conditional with one as a branch, a variable of the callback
 * holding one reached through such a choice (`c ? [x] : none`), or `a ?? []` / `a || []` whose `a` is a falsy literal,
 * a conditional, or a `&&` whose right side is an array literal (`(c && [x]) || []`, `null ?? []`). `x.cases ?? []`,
 * `(s.cases && s.cases.map(f)) || []` and a local filled with `.push` and returned are not drops. Read breadth-first from the start of the body; a callback
 * too large to read (`MAX_FLATMAP_NODES`) is read as dropping (CORE-1291, third and fourth review of #447).
 */
function flatMapDrops(call: ts.CallExpression): boolean {
  const callback = call.arguments[0] === undefined ? undefined : unwrapExpression(call.arguments[0]);
  if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return false;
  const locals = new Map<string, ts.Expression>();
  const returned: ts.Expression[] = [];
  const body = callback.body;
  if (ts.isBlock(body)) {
    const queue: ts.Node[] = [body];
    for (let at = 0; at < queue.length; at++) {
      if (at >= MAX_FLATMAP_NODES) return true;
      const node = queue[at] as ts.Node;
      if (ts.isReturnStatement(node) && node.expression !== undefined) returned.push(node.expression);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        locals.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, (child) => {
        if (!ts.isFunctionLike(child) && !ts.isClassLike(child)) queue.push(child);
      });
    }
  } else {
    returned.push(body);
  }
  // Each value with whether it was reached through a choice (a conditional branch, or the right side of a deciding
  // `||`/`??`): only there is a local followed, so a local filled with `.push` and returned is no drop.
  const pending: Array<{ expr: ts.Expression; choice: boolean }> = returned.map((expr) => ({ expr, choice: false }));
  const followed = new Set<string>();
  for (let at = 0; at < pending.length; at++) {
    if (at >= MAX_FLATMAP_NODES) return true;
    const { expr, choice } = pending[at] as { expr: ts.Expression; choice: boolean };
    const current = unwrapExpression(expr);
    if (ts.isArrayLiteralExpression(current) && current.elements.length === 0) return true;
    if (ts.isConditionalExpression(current)) {
      pending.push({ expr: current.whenTrue, choice: true }, { expr: current.whenFalse, choice: true });
    } else if (ts.isIdentifier(current) && choice && !followed.has(current.text)) {
      followed.add(current.text);
      const local = locals.get(current.text);
      if (local !== undefined) pending.push({ expr: local, choice: true });
    } else if (ts.isBinaryExpression(current)) {
      const op = current.operatorToken.kind;
      if (op !== ts.SyntaxKind.QuestionQuestionToken && op !== ts.SyntaxKind.BarBarToken) continue;
      const left = unwrapExpression(current.left);
      const decides =
        isFalsyLiteral(left) ||
        ts.isConditionalExpression(left) ||
        (ts.isBinaryExpression(left) &&
          left.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          ts.isArrayLiteralExpression(unwrapExpression(left.right)));
      if (decides) pending.push({ expr: current.right, choice: true });
      pending.push({ expr: current.left, choice: false });
    }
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
 * The lines of the same-file declaration a filter names and of those it uses in turn (`keep` calls `big`), up to
 * `MAX_PREDICATE_HOPS` hops and `MAX_PREDICATE_RANGES` declarations.
 */
function predicateParts(names: readonly string[], filters: FileFilters, sourceFile: ts.SourceFile): Part[] {
  const parts: Part[] = [];
  const seen = new Set<string>(names);
  let frontier = [...names];
  for (let hop = 0; hop <= MAX_PREDICATE_HOPS && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const at of frontier) {
      const declared = filters.predicates.get(at);
      if (declared === undefined) continue;
      if (parts.length >= MAX_PREDICATE_RANGES) return parts;
      declared.text ??= partText(sourceFile, declared.node.getStart(sourceFile), declared.node.end);
      parts.push({ range: declared.range, text: declared.text });
      declared.refs ??= usedNames(declared.node, filters.predicates);
      for (const ref of declared.refs) {
        if (!seen.has(ref)) {
          seen.add(ref);
          next.push(ref);
        }
      }
    }
    frontier = next;
  }
  return parts;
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
      return hitOf(lineOf(sourceFile, current.getStart(sourceFile)), conditionalParts(current, sourceFile));
    }
    if (ts.isBinaryExpression(current)) {
      // `(cond ? null : rows) ?? []`: the left side decides; `rows ?? []` alone still reads as unfiltered.
      const op = current.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) pending.push(current.left);
      continue;
    }
    if (isZeroLengthObject(current)) {
      return nodeHit(current, sourceFile);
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
        return nodeHit(current, sourceFile);
      }
      continue;
    }
    if (ts.isArrayLiteralExpression(current)) {
      if (current.elements.length === 0) {
        return nodeHit(current, sourceFile);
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
        // The whole call, its receiver and the rest of the chain before it included (CORE-1291, fifth review of #447).
        const parts: Part[] = [partOf(current, sourceFile)];
        const predicate = current.arguments[0] === undefined ? undefined : unwrapExpression(current.arguments[0]);
        if (predicate !== undefined && ts.isIdentifier(predicate)) {
          parts.push(...predicateParts([predicate.text], filters, sourceFile));
        } else if (predicate !== undefined && (ts.isArrowFunction(predicate) || ts.isFunctionExpression(predicate))) {
          // `rows.filter((x) => keep(x))`: the same-file predicates the callback uses.
          parts.push(...predicateParts(usedNames(predicate, filters.predicates), filters, sourceFile));
        }
        return hitOf(line, parts);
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

/**
 * The names of `predicates` a declaration uses, other than its own: at most `MAX_DECLARATION_REFS`, read from at most
 * `MAX_DECLARATION_NODES` nodes, so declarations nested in each other cost no more than that each.
 */
function usedNames(node: ts.Node, predicates: ReadonlyMap<string, Predicate>): string[] {
  const own = ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) ? node.name : undefined;
  const found = new Set<string>();
  const pending: ts.Node[] = [node];
  for (let seen = 0; pending.length > 0 && found.size < MAX_DECLARATION_REFS && seen < MAX_DECLARATION_NODES; seen++) {
    const current = pending.pop() as ts.Node;
    if (ts.isIdentifier(current) && current !== own && predicates.has(current.text)) found.add(current.text);
    ts.forEachChild(current, (child) => {
      pending.push(child);
    });
  }
  return [...found];
}

/**
 * Same-file `const` variables bound exactly once whose initializer is a filtered table (up to 4 hops, e.g.
 * `const active = rows.filter(...); const mapped = active.map(...);`; a `let` or `var` too), the same-file variable
 * and function declarations bound exactly once, as the predicates a filter may name, each with the other such names it
 * uses. Returns `"too-deep"` if the tree exceeds
 * `MAX_TEST_INDEX_DEPTH`. Iterative and linear in file size.
 */
function readFileFilters(sourceFile: ts.SourceFile): FileFilters | "too-deep" {
  const candidates = new Map<string, ts.Expression>();
  const declarations = new Map<string, ts.Node>();
  const counts = new Map<string, number>();
  const bind = (name: ts.Node | undefined): void => {
    if (name === undefined || !ts.isIdentifier(name)) return;
    counts.set(name.text, (counts.get(name.text) ?? 0) + 1);
  };

  /** Every identifier of a destructuring target binds its name, but not the property names of the pattern. */
  const bindTargets = (target: ts.Node): void => {
    const pending: ts.Node[] = [target];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        if (!(parent !== undefined && ts.isPropertyAssignment(parent) && parent.name === node)) bind(node);
      }
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
    }
  };

  // One iterative pass with parallel node and depth stacks: no object per node (CORE-1291, fifth review of #447: the
  // earlier pass cost a fifth of the index time on a file of thousands of tests). Order does not matter here.
  const nodes: ts.Node[] = [sourceFile];
  const depths: number[] = [0];
  let childDepth = 0;
  const push = (child: ts.Node): void => {
    nodes.push(child);
    depths.push(childDepth);
  };
  while (nodes.length > 0) {
    const node = nodes.pop() as ts.Node;
    const depth = depths.pop() as number;
    if (depth > MAX_TEST_INDEX_DEPTH) return "too-deep";
    switch (node.kind) {
      case ts.SyntaxKind.VariableStatement: {
        // A `let` or `var` counts as a `const` while nothing else binds or assigns its name (`counts` is 1).
        const statement = node as ts.VariableStatement;
        const isDeclare =
          statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true;
        if (!isDeclare) {
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
              candidates.set(declaration.name.text, declaration.initializer);
              declarations.set(declaration.name.text, declaration);
            }
          }
        }
        break;
      }
      case ts.SyntaxKind.FunctionDeclaration: {
        const fn = node as ts.FunctionDeclaration;
        if (fn.name !== undefined && fn.body !== undefined) declarations.set(fn.name.text, fn);
        bind(fn.name);
        break;
      }
      case ts.SyntaxKind.VariableDeclaration:
      case ts.SyntaxKind.BindingElement:
      case ts.SyntaxKind.Parameter:
      case ts.SyntaxKind.FunctionExpression:
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.ClassExpression:
      case ts.SyntaxKind.EnumDeclaration:
      case ts.SyntaxKind.ModuleDeclaration:
      case ts.SyntaxKind.ImportClause:
      case ts.SyntaxKind.NamespaceImport:
      case ts.SyntaxKind.ImportSpecifier:
      case ts.SyntaxKind.ImportEqualsDeclaration:
        bind((node as ts.NamedDeclaration).name);
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const binary = node as ts.BinaryExpression;
        if (isAssignmentOperator(binary.operatorToken.kind)) {
          bind(binary.left);
          if (ts.isArrayLiteralExpression(binary.left) || ts.isObjectLiteralExpression(binary.left)) {
            bindTargets(binary.left);
          }
        }
        break;
      }
      case ts.SyntaxKind.PrefixUnaryExpression:
      case ts.SyntaxKind.PostfixUnaryExpression: {
        const unary = node as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
        if (unary.operator === ts.SyntaxKind.PlusPlusToken || unary.operator === ts.SyntaxKind.MinusMinusToken) {
          bind(unary.operand);
        }
        break;
      }
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.ForInStatement: {
        const loop = node as ts.ForOfStatement | ts.ForInStatement;
        bind(loop.initializer);
        if (ts.isArrayLiteralExpression(loop.initializer) || ts.isObjectLiteralExpression(loop.initializer)) {
          bindTargets(loop.initializer);
        }
        break;
      }
      default:
        break;
    }
    childDepth = depth + 1;
    ts.forEachChild(node, push);
  }

  const predicates = new Map<string, Predicate>();
  for (const [name, node] of declarations) {
    if (counts.get(name) !== 1) continue;
    predicates.set(name, { node, range: rangeOf(node, sourceFile) });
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
  return { vars: resolved, predicates };
}

/** One file's filtered-table reads. Each expression is read once: a repeated read is served from a cache. */
export interface FilterReader {
  /** The filtered table `expr` is (see `filteredTableHit`), else null. */
  table(expr: ts.Expression | undefined): FilterHit | null;
  /** `<filtered>.forEach(cb)`, `.map(cb)` or `.flatMap(cb)`: the filter and the call's arguments, else null. */
  loopCall(node: ts.CallExpression): { hit: FilterHit; args: readonly ts.Expression[] } | null;
  /** A classic `for` loop bounded by `<filtered>.length`, or whose condition is constantly false: the filter, else null. */
  forStatement(node: ts.ForStatement): FilterHit | null;
}

/**
 * The filtered-table reader of one file. The cache keeps
 * a file whose method chains each carry a large array literal linear: without it every call of a chain rescans the
 * tables of the calls inside it.
 */
export function createFilterReader(sourceFile: ts.SourceFile): FilterReader {
  // The file pass (`readFileFilters`) runs the first time a table names a variable or a filter names a predicate, so a
  // file whose tables are literals never pays for it (CORE-1291, fifth review of #447: it cost a fifth of the index
  // time on a file of thousands of tests). A tree too deep for it gives no variables or predicates; the walk that
  // asked stops at the same depth and reports the file as too deep.
  let loaded: FileFilters | undefined;
  const load = (): FileFilters => {
    if (loaded === undefined) {
      const read = readFileFilters(sourceFile);
      loaded = read === "too-deep" ? { vars: new Map(), predicates: new Map() } : read;
    }
    return loaded;
  };
  const filters: FileFilters = {
    get vars() {
      return load().vars;
    },
    get predicates() {
      return load().predicates;
    },
  };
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
      forStatementFilter(node, table, (cond) =>
        hitOf(lineOf(sourceFile, cond.getStart(sourceFile)), [
          ...(node.initializer === undefined ? [] : [partOf(node.initializer, sourceFile)]),
          partOf(cond, sourceFile),
        ]),
      ),
  };
}
