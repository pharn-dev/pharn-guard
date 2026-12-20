import ts from "typescript5";
import { fnv1a32Hex } from "./hash.js";

/** One self-comparison assertion recorded by the JS/TS or Python test index. Only TI17 reads it; never in a report. */
export interface SelfComparisonRecord {
  /** 1-based start line of the assertion expression or statement. */
  line: number;
  /** 1-based end line of the assertion expression or statement (inclusive). */
  endLine: number;
  /** 16 lowercase hex digits: hash of assertion kind and canonical expression (never source text). */
  key: string;
}

/** The most AST nodes read per operand expression; larger expressions are skipped so the walk stays linear. */
export const MAX_SELF_COMPARISON_NODES = 256;
/** The most self-comparison records kept per file. */
export const MAX_SELF_COMPARISON_RECORDS = 1000;

/**
 * Positive matcher chains on `expect(actual)…(expected)` that compare by identity (`Object.is` or `===`). Never negated,
 * never `.resolves`/`.rejects`. An operand that makes a fresh value (a call, `new`, a literal object) is not read with
 * these (CORE-1245): `expect(getInstance()).toBe(getInstance())` is an honest singleton test.
 */
const EXPECT_IDENTITY_CHAINS: ReadonlySet<string> = new Set(["toBe", "to.equal", "to.equals", "to.eq", "to.be.equal"]);

/** Positive matcher chains on `expect(actual)…(expected)` that compare by value (deep or numeric equality). */
const EXPECT_VALUE_CHAINS: ReadonlySet<string> = new Set([
  "toEqual",
  "toStrictEqual",
  "toBeCloseTo",
  "to.eql",
  "to.deep.equal",
  "to.deep.equals",
  "to.deep.eql",
  "to.be.eql",
]);

/** Positive two-argument identity methods on `assert` / `assert.strict` / `<recv>.assert` (`Object.is` or `==`). */
const ASSERT_IDENTITY_METHODS: ReadonlySet<string> = new Set(["strictEqual", "equal"]);
/** Positive two-argument value methods on `assert` / `assert.strict` / `<recv>.assert`. */
const ASSERT_VALUE_METHODS: ReadonlySet<string> = new Set(["deepStrictEqual", "deepEqual"]);

/** 16-hex-digit digest from two independent 32-bit FNV-1a passes. */
function hashKey(kind: string, canonical: string): string {
  const payload = `${kind}\0${canonical}`;
  return `${fnv1a32Hex(payload)}${fnv1a32Hex(`#${payload}`)}`;
}

/** Strips grouping parentheses and TypeScript-only compile-time type wrappers from any node. */
function unwrapNode(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

/** Strips grouping parentheses and TypeScript-only compile-time type wrappers from an expression. */
function unwrap(expression: ts.Expression): ts.Expression {
  return unwrapNode(expression) as ts.Expression;
}

/** Whether an already-unwrapped expression is a bare scalar literal (left to TI06). */
function isBareScalarLiteral(expression: ts.Expression): boolean {
  switch (expression.kind) {
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.BigIntLiteral:
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.RegularExpressionLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return true;
    case ts.SyntaxKind.Identifier:
      return (expression as ts.Identifier).text === "undefined";
    case ts.SyntaxKind.PrefixUnaryExpression: {
      const unary = expression as ts.PrefixUnaryExpression;
      if (unary.operator !== ts.SyntaxKind.PlusToken && unary.operator !== ts.SyntaxKind.MinusToken) return false;
      const inner = unwrap(unary.operand);
      return inner.kind === ts.SyntaxKind.NumericLiteral || inner.kind === ts.SyntaxKind.BigIntLiteral;
    }
    default:
      return false;
  }
}

/** Whether an already-unwrapped expression is a function or class expression (fresh identity each evaluation). */
function isTopLevelFunctionOrClass(expression: ts.Expression): boolean {
  return (
    expression.kind === ts.SyntaxKind.ArrowFunction ||
    expression.kind === ts.SyntaxKind.FunctionExpression ||
    expression.kind === ts.SyntaxKind.ClassExpression
  );
}

type StackItem = { kind: "node"; node: ts.Node } | { kind: "tok"; text: string };

/**
 * Canonical structural serialization of a JS/TS expression, ignoring whitespace, comments, grouping parentheses,
 * trailing commas, TypeScript type assertions/arguments, string quote style, numeric separators, and `{ a }` vs
 * `{ a: a }` shorthand. Returns null for bare scalar literals, top-level function/class expressions, state-mutating
 * expressions (`++`, `--`, assignments, `delete`, `yield`), unsupported nodes, or expressions past the node budget.
 * Iterative (explicit stack) so deeply nested input never overflows the call stack.
 */
export function canonicalizeJsExpression(root: ts.Expression): string | null {
  return canonicalizeJs(root)?.text ?? null;
}

/**
 * `canonicalizeJsExpression` with a `fresh` flag: true when the expression holds a call, `new`, a tagged template, or an
 * array, object or arrow literal anywhere, so two evaluations can give two different objects (CORE-1245: an identity
 * form such as `toBe` or `is` on such an operand is an honest identity test, not an always-true one).
 */
function canonicalizeJs(root: ts.Expression): { text: string; fresh: boolean } | null {
  const start = unwrap(root);
  if (isBareScalarLiteral(start) || isTopLevelFunctionOrClass(start)) return null;

  let fresh = false;
  const parts: string[] = [];
  const stack: StackItem[] = [{ kind: "node", node: start }];
  let nodes = 0;

  while (stack.length > 0) {
    const item = stack.pop() as StackItem;
    if (item.kind === "tok") {
      parts.push(item.text);
      continue;
    }
    const node = unwrapNode(item.node);
    if (++nodes > MAX_SELF_COMPARISON_NODES) return null;

    switch (node.kind) {
      case ts.SyntaxKind.Identifier:
        parts.push(`id:${(node as ts.Identifier).text}`);
        break;
      case ts.SyntaxKind.PrivateIdentifier:
        parts.push(`priv:${(node as ts.PrivateIdentifier).text}`);
        break;
      case ts.SyntaxKind.NumericLiteral: {
        const text = (node as ts.NumericLiteral).text;
        const num = Number(text);
        parts.push(`num:${Number.isFinite(num) ? String(num) : text.replace(/_/g, "")}`);
        break;
      }
      case ts.SyntaxKind.BigIntLiteral:
        parts.push(`bigint:${(node as ts.BigIntLiteral).text.replace(/_/g, "")}`);
        break;
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        parts.push(`str:${JSON.stringify((node as ts.LiteralLikeNode).text)}`);
        break;
      case ts.SyntaxKind.RegularExpressionLiteral:
        parts.push(`re:${(node as ts.RegularExpressionLiteral).text}`);
        break;
      case ts.SyntaxKind.TrueKeyword:
      case ts.SyntaxKind.FalseKeyword:
      case ts.SyntaxKind.NullKeyword:
      case ts.SyntaxKind.ThisKeyword:
      case ts.SyntaxKind.SuperKeyword:
        parts.push(`kw:${node.kind}`);
        break;
      case ts.SyntaxKind.MetaProperty: {
        const meta = node as ts.MetaProperty;
        parts.push(`meta:${meta.keywordToken}:${meta.name.text}`);
        break;
      }
      case ts.SyntaxKind.OmittedExpression:
        parts.push("hole");
        break;
      case ts.SyntaxKind.PropertyAccessExpression: {
        const prop = node as ts.PropertyAccessExpression;
        const member = ts.isPrivateIdentifier(prop.name) ? `#${prop.name.text}` : prop.name.text;
        stack.push({ kind: "tok", text: `.${member})` });
        stack.push({ kind: "node", node: prop.expression });
        parts.push(`prop(${prop.questionDotToken ? "q:" : ""}`);
        break;
      }
      case ts.SyntaxKind.ElementAccessExpression: {
        const elem = node as ts.ElementAccessExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: elem.argumentExpression });
        stack.push({ kind: "tok", text: "," });
        stack.push({ kind: "node", node: elem.expression });
        parts.push(`elem(${elem.questionDotToken ? "q:" : ""}`);
        break;
      }
      case ts.SyntaxKind.CallExpression: {
        fresh = true;
        const call = node as ts.CallExpression;
        stack.push({ kind: "tok", text: "))" });
        for (let i = call.arguments.length - 1; i >= 0; i--) {
          stack.push({ kind: "node", node: call.arguments[i] as ts.Expression });
          if (i > 0) stack.push({ kind: "tok", text: "," });
        }
        stack.push({ kind: "tok", text: ",(" });
        stack.push({ kind: "node", node: call.expression });
        parts.push(`call(${call.questionDotToken ? "q:" : ""}`);
        break;
      }
      case ts.SyntaxKind.NewExpression: {
        fresh = true;
        const expr = node as ts.NewExpression;
        const args = expr.arguments ?? [];
        stack.push({ kind: "tok", text: "))" });
        for (let i = args.length - 1; i >= 0; i--) {
          stack.push({ kind: "node", node: args[i] as ts.Expression });
          if (i > 0) stack.push({ kind: "tok", text: "," });
        }
        stack.push({ kind: "tok", text: ",(" });
        stack.push({ kind: "node", node: expr.expression });
        parts.push("new(");
        break;
      }
      case ts.SyntaxKind.BinaryExpression: {
        const bin = node as ts.BinaryExpression;
        const op = bin.operatorToken.kind;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return null;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: bin.right });
        stack.push({ kind: "tok", text: `,op${op},` });
        stack.push({ kind: "node", node: bin.left });
        parts.push("bin(");
        break;
      }
      case ts.SyntaxKind.PrefixUnaryExpression: {
        const unary = node as ts.PrefixUnaryExpression;
        if (unary.operator === ts.SyntaxKind.PlusPlusToken || unary.operator === ts.SyntaxKind.MinusMinusToken) {
          return null;
        }
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: unary.operand });
        parts.push(`pre(${unary.operator},`);
        break;
      }
      case ts.SyntaxKind.PostfixUnaryExpression: {
        const unary = node as ts.PostfixUnaryExpression;
        if (unary.operator === ts.SyntaxKind.PlusPlusToken || unary.operator === ts.SyntaxKind.MinusMinusToken) {
          return null;
        }
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: unary.operand });
        parts.push(`post(${unary.operator},`);
        break;
      }
      case ts.SyntaxKind.ConditionalExpression: {
        const cond = node as ts.ConditionalExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: cond.whenFalse });
        stack.push({ kind: "tok", text: ":" });
        stack.push({ kind: "node", node: cond.whenTrue });
        stack.push({ kind: "tok", text: "?" });
        stack.push({ kind: "node", node: cond.condition });
        parts.push("cond(");
        break;
      }
      case ts.SyntaxKind.ArrayLiteralExpression: {
        fresh = true;
        const arr = node as ts.ArrayLiteralExpression;
        stack.push({ kind: "tok", text: "]" });
        for (let i = arr.elements.length - 1; i >= 0; i--) {
          stack.push({ kind: "node", node: arr.elements[i] as ts.Expression });
          if (i > 0) stack.push({ kind: "tok", text: "," });
        }
        parts.push("arr[");
        break;
      }
      case ts.SyntaxKind.ObjectLiteralExpression: {
        fresh = true;
        const obj = node as ts.ObjectLiteralExpression;
        stack.push({ kind: "tok", text: "}" });
        for (let i = obj.properties.length - 1; i >= 0; i--) {
          const prop = obj.properties[i] as ts.ObjectLiteralElementLike;
          if (ts.isSpreadAssignment(prop)) {
            stack.push({ kind: "tok", text: ")" });
            stack.push({ kind: "node", node: prop.expression });
            stack.push({ kind: "tok", text: "spread(" });
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            if (prop.objectAssignmentInitializer !== undefined) return null;
            stack.push({ kind: "tok", text: `k:${JSON.stringify(prop.name.text)}:id:${prop.name.text}` });
          } else if (ts.isPropertyAssignment(prop)) {
            stack.push({ kind: "node", node: prop.initializer });
            stack.push({ kind: "tok", text: ":" });
            const name = prop.name;
            if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
              stack.push({ kind: "tok", text: `k:${JSON.stringify(name.text)}` });
            } else if (ts.isNumericLiteral(name)) {
              const num = Number(name.text);
              stack.push({ kind: "tok", text: `k:${JSON.stringify(Number.isFinite(num) ? String(num) : name.text)}` });
            } else if (ts.isComputedPropertyName(name)) {
              stack.push({ kind: "tok", text: "]" });
              stack.push({ kind: "node", node: name.expression });
              stack.push({ kind: "tok", text: "comp[" });
            } else {
              return null;
            }
          } else {
            return null;
          }
          if (i > 0) stack.push({ kind: "tok", text: "," });
        }
        parts.push("obj{");
        break;
      }
      case ts.SyntaxKind.SpreadElement: {
        const spread = node as ts.SpreadElement;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: spread.expression });
        parts.push("spread(");
        break;
      }
      case ts.SyntaxKind.AwaitExpression: {
        const expr = node as ts.AwaitExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: expr.expression });
        parts.push("await(");
        break;
      }
      case ts.SyntaxKind.TypeOfExpression: {
        const expr = node as ts.TypeOfExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: expr.expression });
        parts.push("typeof(");
        break;
      }
      case ts.SyntaxKind.VoidExpression: {
        const expr = node as ts.VoidExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: expr.expression });
        parts.push("void(");
        break;
      }
      case ts.SyntaxKind.TemplateExpression: {
        const tpl = node as ts.TemplateExpression;
        stack.push({ kind: "tok", text: ")" });
        for (let i = tpl.templateSpans.length - 1; i >= 0; i--) {
          const span = tpl.templateSpans[i] as ts.TemplateSpan;
          stack.push({ kind: "tok", text: `,${JSON.stringify(span.literal.text)}` });
          stack.push({ kind: "node", node: span.expression });
          stack.push({ kind: "tok", text: "," });
        }
        parts.push(`tpl(${JSON.stringify(tpl.head.text)}`);
        break;
      }
      case ts.SyntaxKind.TaggedTemplateExpression: {
        fresh = true;
        const tagged = node as ts.TaggedTemplateExpression;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: tagged.template });
        stack.push({ kind: "tok", text: "," });
        stack.push({ kind: "node", node: tagged.tag });
        parts.push("tagged(");
        break;
      }
      case ts.SyntaxKind.ArrowFunction: {
        fresh = true;
        const arrow = node as ts.ArrowFunction;
        if (ts.isBlock(arrow.body)) return null;
        const paramNames: string[] = [];
        for (const p of arrow.parameters) {
          if (!ts.isIdentifier(p.name) || p.initializer !== undefined) return null;
          paramNames.push(`${p.dotDotDotToken ? "..." : ""}${p.name.text}`);
        }
        const isAsync = arrow.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true;
        stack.push({ kind: "tok", text: ")" });
        stack.push({ kind: "node", node: arrow.body });
        parts.push(`arrow(${isAsync ? "a:" : ""}${paramNames.join(",")}=>`);
        break;
      }
      default:
        return null;
    }
  }
  return { text: parts.join(""), fresh };
}

/** Whether `callee` is `expect`, `expect.soft`, `<recv>.expect`, or `<recv>.expect.soft`. */
function isExpectCallee(callee: ts.Expression): boolean {
  const expr = unwrap(callee);
  if (ts.isIdentifier(expr)) return expr.text === "expect";
  if (!ts.isPropertyAccessExpression(expr)) return false;
  if (expr.name.text === "expect") return true;
  if (expr.name.text === "soft") {
    const inner = unwrap(expr.expression);
    if (ts.isIdentifier(inner)) return inner.text === "expect";
    return ts.isPropertyAccessExpression(inner) && inner.name.text === "expect";
  }
  return false;
}

/** Whether `expr` ends in `assert` or `assert.strict` (`assert`, `t.assert`, `chai.assert`, `assert.strict`, `t.assert.strict`). */
function isAssertReceiver(expr: ts.Expression): boolean {
  let current = unwrap(expr);
  if (ts.isPropertyAccessExpression(current) && current.name.text === "strict") {
    current = unwrap(current.expression);
  }
  if (ts.isIdentifier(current)) return current.text === "assert";
  return ts.isPropertyAccessExpression(current) && current.name.text === "assert";
}

/**
 * Compares two candidate argument expressions; returns their hash key when both canonicalize and match, else null. For
 * an identity form (`identity`), an operand that makes a fresh value is refused.
 */
function matchPair(
  kind: string,
  left: ts.Expression | undefined,
  right: ts.Expression | undefined,
  identity: boolean,
): string | null {
  if (left === undefined || right === undefined) return null;
  if (ts.isSpreadElement(left) || ts.isSpreadElement(right)) return null;
  const a = canonicalizeJs(left);
  if (a === null || (identity && a.fresh)) return null;
  const b = canonicalizeJs(right);
  if (b === null || (identity && b.fresh) || a.text !== b.text) return null;
  return hashKey(kind, a.text);
}

/**
 * Checks whether `call` is a positive self-comparison assertion (`expect(E).toEqual(E)`, `assert.deepStrictEqual(E, E)`,
 * `expect(E).toBe(E)`, `assert(E === E)`, etc.). Returns its hash key when both sides are structurally identical
 * non-literal, non-mutating expressions, else null; an identity form whose operand makes a fresh value is not read.
 */
export function selfComparisonKey(call: ts.CallExpression): string | null {
  const callee = unwrap(call.expression);

  // 1. `expect(actual).<matcherChain>(expected)` (Vitest / Jest / Chai)
  if (ts.isPropertyAccessExpression(callee)) {
    const members: string[] = [];
    let current: ts.Expression = callee;
    while (ts.isPropertyAccessExpression(current)) {
      if (current.questionDotToken !== undefined) break;
      members.push(current.name.text);
      current = unwrap(current.expression);
    }
    if (members.length > 0 && ts.isCallExpression(current) && isExpectCallee(current.expression)) {
      members.reverse();
      const chain = members.join(".");
      if (EXPECT_IDENTITY_CHAINS.has(chain) || EXPECT_VALUE_CHAINS.has(chain)) {
        return matchPair("expect", current.arguments[0], call.arguments[0], EXPECT_IDENTITY_CHAINS.has(chain));
      }
    }

    // 2. `assert.strictEqual(a, b)` / `assert.strict.equal(a, b)` / `t.assert.deepStrictEqual(a, b)`
    const method = callee.name.text;
    if (
      (ASSERT_IDENTITY_METHODS.has(method) || ASSERT_VALUE_METHODS.has(method)) &&
      isAssertReceiver(callee.expression)
    ) {
      return matchPair("assert", call.arguments[0], call.arguments[1], ASSERT_IDENTITY_METHODS.has(method));
    }

    // 3. `assert.ok(a === b)` / `assert.strict.ok(a === b)` / `t.assert.ok(a === b)`
    if (callee.name.text === "ok" && isAssertReceiver(callee.expression)) {
      return matchSingleAssertArg(call.arguments[0]);
    }
  }

  // 4. `assert(a === b)` / `assert.strict(a === b)` / `t.assert(a === b)`
  if (isAssertReceiver(callee)) {
    return matchSingleAssertArg(call.arguments[0]);
  }

  return null;
}

/** Checks `E1 === E2`, `E1 == E2`, or `Object.is(E1, E2)` inside `assert(...)` / `assert.ok(...)`. */
function matchSingleAssertArg(arg: ts.Expression | undefined): string | null {
  if (arg === undefined || ts.isSpreadElement(arg)) return null;
  const inner = unwrap(arg);
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind;
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
      return matchPair("assert-eq", inner.left, inner.right, true);
    }
    return null;
  }
  if (ts.isCallExpression(inner)) {
    const fn = unwrap(inner.expression);
    if (
      ts.isPropertyAccessExpression(fn) &&
      fn.name.text === "is" &&
      ts.isIdentifier(unwrap(fn.expression)) &&
      (unwrap(fn.expression) as ts.Identifier).text === "Object"
    ) {
      return matchPair("assert-eq", inner.arguments[0], inner.arguments[1], true);
    }
  }
  return null;
}
