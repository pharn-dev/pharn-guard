import ts from "typescript5";
import { ParserWorkExceeded, parseTestFile } from "../testIndex/parse.js";
import { scriptKindOf } from "../testIndex/scriptKind.js";
import { MAX_TEST_INDEX_DEPTH } from "../testIndex/types.js";
import {
  type ConfigEntry,
  type ConfigValue,
  MAX_CONFIG_CHARS,
  MAX_CONFIG_EXPANDED_CHARS,
  MAX_CONFIG_IDENT_HOPS,
  MAX_CONFIG_TREE_DEPTH,
  MAX_CONFIG_VALUE_DEPTH,
  normalizeOpaque,
  type ReadResult,
} from "./value.js";

type ObjectValue = Extract<ConfigValue, { type: "object" }>;

const WRAPPERS_STEP_LIMIT = 64;
const DEFINE_CALLS: ReadonlySet<string> = new Set(["defineConfig", "defineProject", "defineWorkspace"]);

/** Whether `child` is the left side the parser reads in a loop: of a binary operator, or of a call or member chain. */
function continuesChain(node: ts.Node, child: ts.Node): boolean {
  if (ts.isBinaryExpression(node)) return node.left === child && node.operatorToken.kind !== ts.SyntaxKind.EqualsToken;
  return (
    (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
    node.expression === child
  );
}

/**
 * Whether the syntax tree nests deeper than the bound, or, its chains counted too, deeper than any test file may. Found
 * with an explicit stack so no recursion can overflow.
 */
function tooDeep(sourceFile: ts.SourceFile): boolean {
  const stack: Array<{ node: ts.Node; depth: number; nested: number }> = [{ node: sourceFile, depth: 0, nested: 0 }];
  while (stack.length > 0) {
    const { node, depth, nested } = stack.pop() as { node: ts.Node; depth: number; nested: number };
    if (nested > MAX_CONFIG_TREE_DEPTH || depth > MAX_TEST_INDEX_DEPTH) return true;
    ts.forEachChild(node, (child) => {
      stack.push({ node: child, depth: depth + 1, nested: continuesChain(node, child) ? nested : nested + 1 });
    });
  }
  return false;
}

/** The key a property name gives, or null for a computed or private name. */
function propertyKey(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return null;
}

/** The config reads as more than `MAX_CONFIG_EXPANDED_CHARS`. */
class ConfigTooLarge extends Error {}

/**
 * An object that is `a` with the keys of `b` laid over it, nested objects merged the same way; always open. `spend` is
 * told how many keys each merge copies.
 */
function mergeObjects(a: ObjectValue, b: ObjectValue, spend: (count: number) => void): ObjectValue {
  spend(a.entries.size + b.entries.size + a.extras.length + b.extras.length);
  const entries = new Map(a.entries);
  for (const [key, entry] of b.entries) {
    const existing = entries.get(key);
    if (existing !== undefined && existing.value.type === "object" && entry.value.type === "object") {
      entries.set(key, { value: mergeObjects(existing.value, entry.value, spend), line: entry.line });
    } else {
      entries.set(key, entry);
    }
  }
  return { type: "object", entries, open: true, extras: [...a.extras, ...b.extras] };
}

class JsConfigReader {
  private readonly consts = new Map<string, ts.Node>();
  private spent = 0;
  /** The line of each key read. Finding one scans the comments before it, and a key is read again at each use of its const. */
  private readonly lines = new Map<ts.Node, number>();
  /** What each function body returns. Finding it reads every statement, and a function is read again at each use of its name. */
  private readonly returns = new Map<ts.Block, ts.Node | null>();
  /** The normalized text of each node read as opaque. */
  private readonly texts = new Map<ts.Node, string>();
  /** What each identifier names. TypeScript builds the text of a `___name` again at each read, however long it is. */
  private readonly named = new Map<ts.Identifier, ts.Node | undefined>();
  /** What each `const` value and `mergeConfig` call reads as, by its depth and hops, with what reading it spent. */
  private readonly known = new Map<ts.Node, Map<number, { value: ConfigValue; cost: number }>>();

  constructor(private readonly sourceFile: ts.SourceFile) {
    for (const statement of sourceFile.statements) {
      if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
            this.consts.set(declaration.name.text, declaration.initializer);
          }
        }
      }
    }
  }

  /** Counts `chars` read, at least 1, against `MAX_CONFIG_EXPANDED_CHARS`, before anything that size is kept. */
  private spend(chars = 1): void {
    this.spent += Math.max(1, chars);
    if (this.spent > MAX_CONFIG_EXPANDED_CHARS) throw new ConfigTooLarge();
  }

  /**
   * `read()`, run once per node, depth and hops: a name used again gives the same value and spends the same again, so the
   * bound counts every use while a few hundred bytes of nested names take no time to refuse. Values are never changed
   * once read, so the uses can share one.
   */
  private once(node: ts.Node, depth: number, hops: number, read: () => ConfigValue): ConfigValue {
    const key = depth * (MAX_CONFIG_IDENT_HOPS + 1) + hops;
    const reads = this.known.get(node) ?? new Map<number, { value: ConfigValue; cost: number }>();
    this.known.set(node, reads);
    const known = reads.get(key);
    if (known !== undefined) {
      this.spend(known.cost);
      return known.value;
    }
    const before = this.spent;
    const value = read();
    reads.set(key, { value, cost: this.spent - before });
    return value;
  }

  /** The expression without parentheses, `as`, `satisfies`, `!` and type assertions, each one counted. */
  private strip(node: ts.Node): ts.Node {
    let current = node;
    for (let step = 0; step < WRAPPERS_STEP_LIMIT; step++) {
      if (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isNonNullExpression(current) ||
        ts.isTypeAssertionExpression(current)
      ) {
        this.spend();
        current = current.expression;
      } else {
        break;
      }
    }
    return current;
  }

  /** The text of a node read as opaque. */
  private opaqueText(node: ts.Node): string {
    this.spend(node.end - node.pos);
    let text = this.texts.get(node);
    if (text === undefined) {
      text = normalizeOpaque(node.getText(this.sourceFile));
      this.texts.set(node, text);
    }
    return text;
  }

  /** What the top-level `const` an identifier names holds, or undefined. */
  private constOf(node: ts.Identifier): ts.Node | undefined {
    if (!this.named.has(node)) this.named.set(node, this.consts.get(node.text));
    return this.named.get(node);
  }

  private line(node: ts.Node): number {
    let line = this.lines.get(node);
    if (line === undefined) {
      line = this.sourceFile.getLineAndCharacterOfPosition(node.getStart(this.sourceFile)).line + 1;
      this.lines.set(node, line);
    }
    return line;
  }

  private opaque(node: ts.Node): ConfigValue {
    return { type: "opaque", text: this.opaqueText(node) };
  }

  private identifier(node: ts.Identifier, depth: number, hops: number): ConfigValue {
    const init = this.constOf(node);
    if (init === undefined || hops >= MAX_CONFIG_IDENT_HOPS) return this.opaque(node);
    return this.once(init, depth, hops + 1, () => this.value(init, depth, hops + 1));
  }

  /** A value: a literal as itself, a top-level `const` name as what it holds, anything else opaque. */
  private value(expression: ts.Node, depth: number, hops: number): ConfigValue {
    const node = this.strip(expression);
    if (depth > MAX_CONFIG_VALUE_DEPTH) return this.opaque(node);
    const literal =
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isNumericLiteral(node) ||
      ts.isPrefixUnaryExpression(node);
    this.spend(literal ? node.end - node.pos : 1);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      return { type: "string", value: node.text };
    if (ts.isNumericLiteral(node)) return { type: "number", value: Number(node.text) };
    if (
      ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(this.strip(node.operand))
    ) {
      return { type: "number", value: -Number((this.strip(node.operand) as ts.NumericLiteral).text) };
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) return { type: "boolean", value: true };
    if (node.kind === ts.SyntaxKind.FalseKeyword) return { type: "boolean", value: false };
    if (node.kind === ts.SyntaxKind.NullKeyword) return { type: "null" };
    if (ts.isArrayLiteralExpression(node)) {
      const items: ConfigValue[] = node.elements.map((element) =>
        ts.isSpreadElement(element) || ts.isOmittedExpression(element)
          ? this.opaque(element)
          : this.value(element, depth + 1, hops),
      );
      return { type: "array", items };
    }
    if (ts.isObjectLiteralExpression(node)) return this.object(node, depth, hops);
    if (ts.isIdentifier(node)) return this.identifier(node, depth, hops);
    return this.opaque(node);
  }

  private object(node: ts.ObjectLiteralExpression, depth: number, hops: number): ConfigValue {
    const entries = new Map<string, ConfigEntry>();
    const extras: string[] = [];
    let open = false;
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property)) {
        const key = propertyKey(property.name);
        if (key === null) {
          open = true;
          extras.push(this.opaqueText(property));
        } else {
          this.spend(key.length);
          entries.set(key, {
            value: this.value(property.initializer, depth + 1, hops),
            line: this.line(property.name),
          });
        }
      } else if (ts.isShorthandPropertyAssignment(property)) {
        open = true;
        this.spend(property.name.end - property.name.pos);
        entries.set(property.name.text, {
          value: this.identifier(property.name, depth + 1, hops),
          line: this.line(property.name),
        });
      } else {
        open = true;
        extras.push(this.opaqueText(property));
      }
    }
    return { type: "object", entries, open, extras };
  }

  /** The single top-level `return` expression of a block body, or null. */
  private returned(body: ts.Block): ts.Node | null {
    let returned = this.returns.get(body);
    if (returned === undefined) {
      const returns = body.statements.filter(ts.isReturnStatement);
      returned = (returns.length === 1 ? returns[0]?.expression : undefined) ?? null;
      this.returns.set(body, returned);
    }
    return returned;
  }

  /** The value the config expression unwraps to. */
  private resolve(expression: ts.Node, depth: number): ConfigValue {
    let node = expression;
    let hops = 0;
    if (depth > MAX_CONFIG_VALUE_DEPTH) return this.opaque(node);
    for (let step = 0; step < WRAPPERS_STEP_LIMIT; step++) {
      this.spend();
      node = this.strip(node);
      if (ts.isIdentifier(node)) {
        const init = this.constOf(node);
        if (init === undefined || hops >= MAX_CONFIG_IDENT_HOPS) return this.opaque(node);
        node = init;
        hops++;
        continue;
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : null;
        if (name !== null && DEFINE_CALLS.has(name)) {
          const first = node.arguments[0];
          if (first === undefined) return this.opaque(node);
          node = first;
          continue;
        }
        if (name === "mergeConfig") {
          const call = node;
          // No hops: a `const` read by `identifier` has at least one, so the two never share a key.
          return this.once(call, depth + 1, 0, () => this.merge(call, depth + 1));
        }
        return this.opaque(node);
      }
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
        const body = node.body;
        if (body === undefined) return this.opaque(node);
        if (ts.isBlock(body)) {
          const returned = this.returned(body);
          if (returned === null) return this.opaque(node);
          node = returned;
        } else {
          node = body;
        }
        continue;
      }
      return this.value(node, 0, hops);
    }
    return this.opaque(node);
  }

  /** `mergeConfig(a, b, …)`: the arguments that unwrap to objects, later keys winning, as one open object. */
  private merge(call: ts.CallExpression, depth: number): ConfigValue {
    let merged: ObjectValue | null = null;
    for (const argument of call.arguments) {
      const value = this.resolve(argument, depth);
      if (value.type !== "object") continue;
      merged = merged === null ? { ...value, open: true } : mergeObjects(merged, value, (count) => this.spend(count));
    }
    return merged ?? this.opaque(call);
  }

  /** The config value of the file: the first default export, else the last CommonJS export assignment. */
  root(): ConfigValue {
    for (const statement of this.sourceFile.statements) {
      if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
        return this.resolve(statement.expression, 0);
      }
      if (ts.isFunctionDeclaration(statement)) {
        const kinds = statement.modifiers?.map((modifier) => modifier.kind) ?? [];
        if (kinds.includes(ts.SyntaxKind.ExportKeyword) && kinds.includes(ts.SyntaxKind.DefaultKeyword)) {
          return this.resolve(statement, 0);
        }
      }
    }
    let assigned: ts.Node | null = null;
    for (const statement of this.sourceFile.statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const expression = statement.expression;
      if (
        ts.isBinaryExpression(expression) &&
        expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(expression.left) &&
        ts.isIdentifier(expression.left.expression) &&
        expression.left.expression.text === "module" &&
        expression.left.name.text === "exports"
      ) {
        assigned = expression.right;
      }
    }
    return assigned === null ? { type: "opaque", text: "" } : this.resolve(assigned, 0);
  }
}

/**
 * Reads a JS or TS test-runner config: the config object behind the first default export or the last CommonJS export
 * assignment. Syntax only; nothing is evaluated, imported or resolved outside the file. Refuses a text that is too
 * large, that the parser needs too much work for, or that reads as too much once its names are followed, has a syntax error or is nested too deep, or that the
 * parser threw on. It throws only when Pharn Guard's own
 * code fails, so a bug of ours is never reported as a refusal of the config.
 */
export function readJs(path: string, text: string): ReadResult {
  if (text.length > MAX_CONFIG_CHARS) return { ok: false, reason: "too-large" };
  const parsed = parseTestFile(scriptKindOf(path), text);
  if (!parsed.ok) {
    if (parsed.threw instanceof ParserWorkExceeded) return { ok: false, reason: "too-large" };
    return { ok: false, reason: parsed.threw instanceof RangeError ? "too-deep" : "syntax-error" };
  }
  const { sourceFile, syntaxErrors } = parsed;
  if (syntaxErrors > 0) return { ok: false, reason: "syntax-error" };
  if (tooDeep(sourceFile)) return { ok: false, reason: "too-deep" };
  try {
    return { ok: true, root: new JsConfigReader(sourceFile).root() };
  } catch (error) {
    if (error instanceof ConfigTooLarge) return { ok: false, reason: "too-large" };
    throw error;
  }
}
