import ts from "typescript5";
import { assertionChain, guardCall } from "./assertions.js";
import { blockCall } from "./blocks.js";
import { bodySkipLine } from "./bodySkip.js";
import type { ConstAlias } from "./constAliases.js";
import { isLiteralFalse } from "./falseCondition.js";
import { createFilterReader, type FilterHit } from "./filteredTable.js";
import { type FocusMove, focusCall, type TestFocus } from "./focus.js";
import { importSpecifier, MAX_TEST_IMPORTS } from "./imports.js";
import { mockCall } from "./mocks.js";
import {
  type BindingContext,
  collectRunnerBindings,
  createBindingContext,
  type RunnerBinding,
} from "./runnerBindings.js";
import { createRunnerNameCollector, type RunnerNames } from "./runnerNames.js";
import { MAX_SELF_COMPARISON_RECORDS, type SelfComparisonRecord, selfComparisonKey } from "./selfComparison.js";
import { guardName } from "./switchOff.js";
import type { LiteralRange } from "./text.js";
import {
  MAX_TEST_INDEX_DEPTH,
  type TestAssertion,
  type TestAssertionGuard,
  type TestBlockKind,
  type TestGuard,
  type TestModifier,
  type TestModuleMock,
} from "./types.js";

/** A block as the walk finds it. The text-dependent fields (body, hash) are filled in after the walk. */
export interface BlockDraft {
  kind: TestBlockKind;
  name: string;
  nameDynamic: boolean;
  path: string[];
  line: number;
  endLine: number;
  modifiers: TestModifier[];
  /** The first parameter of the callback when it is a plain identifier: the name a subtest is called on. */
  param: string | null;
  /** The callback body's source range, or -1 when the block has no function-literal callback. */
  bodyStart: number;
  bodyEnd: number;
  assertions: TestAssertion[];
  guards: TestAssertionGuard[];
  /** What sits between the block and its owner, worked out once the whole file is walked; `null` for nothing. */
  guarded: TestGuard | null;
  /** The filter lines of the filtered loops and tables around the block, outermost first (`TestBlock.filteredLoops`). */
  filteredLoops: readonly number[] | null;
  /** Those filters with their edit ranges (`TestBlock.filters`), shared with the other blocks of the same loop. */
  filters: readonly FilterHit[] | null;
  /** The `if` statements and `while` loops between the block and its owner (`TestBlock.guardDepth`). */
  guardDepth: number;
  emptyTable: boolean;
  /** The line of an unconditional skip call at the top of a test callback's body, else `null`. */
  bodySkip: number | null;
  generator: number | null;
}

/** A named function passed between a node and its owner, innermost first; the tail is shared with the outer nodes. */
interface FunctionLink {
  name: string;
  up: FunctionLink | null;
  /** Whether this function or one outside it is named nowhere else in the file; filled in after the walk. */
  uncalled?: boolean;
}

/** A filtered loop or table passed between a node and its owner, innermost first; the tail is shared. */
interface FilterLink {
  hit: FilterHit;
  up: FilterLink | null;
  /** The chain's lines and filters, outermost first, worked out once and shared by every block under this link. */
  flat?: { lines: readonly number[]; filters: readonly FilterHit[] };
}

/**
 * The `if` statements and named functions passed between a node and its owner (see `TestBlock.guarded`), and the
 * filtered loops (see `TestBlock.filteredLoops`), which are not guards.
 */
interface GuardTrail {
  /** How many `if` statements and `while` loops were passed. */
  ifDepth: number;
  filters: FilterLink | null;
  functions: FunctionLink | null;
}

export interface WalkResult {
  drafts: BlockDraft[];
  mocks: TestModuleMock[];
  ranges: LiteralRange[];
  /** The distinct module specifiers the file loads at run time (see `importSpecifier`), in source order, at most 1000. */
  imports: string[];
  /** The runner names the file imports and calls as globals (see `createRunnerNameCollector`). */
  runner: RunnerNames;
  /** Every focusing call (`it.only(`, `fit(`, `new it.only(`, …) in source order, one record per call; only TI04 reads it. */
  focus: TestFocus[];
  /** The `FocusMove` of each record of `focus`, at the same index. */
  focusMoves: FocusMove[];
  /** Self-comparison assertions (`expect(E).toBe(E)`, `assert.strictEqual(E, E)`, …) in source order; only TI17 reads it. */
  selfComparisons: SelfComparisonRecord[];
  /**
   * The offset of the first token (`getStart`, past trivia and with modifiers such as `async`) of every `const`, `let`
   * or `var` declaration list and every function declaration that binds when the code runs, in pre-order. Never a
   * function expression (its name binds only inside itself), a declaration in an ambient context (`declare global`,
   * `declare module`, `declare namespace`) or a function overload signature without a body. Only TI17's shadow form reads it, on the base side of a compared file.
   */
  declarationStarts: number[];
  /**
   * Every binding of a runner name (`expect`, `assert`, `it`, `test`, `describe`) that binds when the code runs, in
   * pre-order: a `const`, `let`, `var` or `using` declarator (any binding pattern, any place a declaration list stands),
   * a function declaration with a body or a class declaration, never in an ambient context, and never a declarator whose
   * value is the runner module itself or Vitest's own test extended with fixtures (`collectRunnerBindings`). Only TI17's
   * shadow form reads it, where the file is read exactly.
   */
  runnerBindings: RunnerBinding[];
}

/** The `return` statements seen so far in one function: the smallest end offset. */
interface FunctionFrame {
  firstReturnEnd: number;
}

interface Entry {
  node: ts.Node;
  depth: number;
  /** The innermost block whose callback holds the node. */
  owner: BlockDraft | null;
  fn: FunctionFrame | null;
  inTry: boolean;
  /** The node sits in the then-branch of an `if` with a literal falsy condition, inside the owner's callback. */
  inFalseIf: boolean;
  /** The node is the callback of the block its parent call opens. */
  isCallback: boolean;
  trail: GuardTrail | null;
  /** The node is the node or a descendant of a node with a `declare` modifier: an ambient context, which binds nothing. */
  ambient: boolean;
}

/** Whether a node carries a `declare` modifier (`declare global`, `declare module`, `declare const`, …). */
function hasDeclareModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false)
  );
}

/** The trail a function, `if` or filtered loop adds to; a block's callback starts a new one. */
function extend(
  trail: GuardTrail | null,
  guard: boolean,
  name: string | null,
  filter: FilterHit | null = null,
): GuardTrail {
  const up = trail?.functions ?? null;
  const filters = trail?.filters ?? null;
  return {
    ifDepth: (trail?.ifDepth ?? 0) + (guard ? 1 : 0),
    filters: filter === null ? filters : { hit: filter, up: filters },
    functions: name === null ? up : { name, up },
  };
}

/**
 * The report lines and filters of a filter chain, outermost first. Each link keeps its own, built from its parent's, so
 * a loop holding many tests costs one array per link, not one per test (CORE-1291, third review of #447).
 */
function filterLines(link: FilterLink | null): { lines: readonly number[]; filters: readonly FilterHit[] } | null {
  if (link === null) return null;
  if (link.flat === undefined) {
    const pending: FilterLink[] = [];
    for (let at: FilterLink | null = link; at !== null && at.flat === undefined; at = at.up) pending.push(at);
    for (let i = pending.length - 1; i >= 0; i--) {
      const at = pending[i] as FilterLink;
      const up = at.up?.flat;
      at.flat = {
        lines: up === undefined ? [at.hit.line] : [...up.lines, at.hit.line],
        filters: up === undefined ? [at.hit] : [...up.filters, at.hit],
      };
    }
  }
  return link.flat as { lines: readonly number[]; filters: readonly FilterHit[] };
}

/** The loop methods whose callback a plain call runs (`rows.forEach(reg)`). */
const LOOP_CALLBACK_METHODS: ReadonlySet<string> = new Set(["forEach", "map", "flatMap"]);

/**
 * The name a function is bound to as a declaration: a `function` declaration's, or that of a `const`, `let` or `var`
 * whose initializer it is. A property, a method or an assignment binds no name here (CORE-1291, fifth review of #447).
 */
function bindingName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? null;
  if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return null;
  let current: ts.Node = node;
  while (current.parent !== undefined && ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const parent = current.parent;
  return parent !== undefined && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
    ? parent.name.text
    : null;
}

/**
 * Whether a call surely runs when the file loads: a statement of its own (`reg(x);`, `await reg(x);`), at module level
 * or directly in a `describe` callback, outside every `if`, `while`, named function and filtered loop. A call that may
 * never run (`if (NEVER) reg(x)`, `NEVER && reg(x)`, a call in a function nobody calls) does not count, so one added
 * line cannot stop a helper from carrying the filters of the loops that call it (CORE-1291, fifth review of #447).
 */
function runsPlainly(
  call: ts.CallExpression,
  trail: GuardTrail | null,
  describeCallbacks: ReadonlySet<ts.Node>,
): boolean {
  if ((trail?.ifDepth ?? 0) > 0 || (trail?.functions ?? null) !== null) return false;
  let parent: ts.Node | undefined = call.parent;
  while (parent !== undefined && (ts.isParenthesizedExpression(parent) || ts.isAwaitExpression(parent))) {
    parent = parent.parent;
  }
  if (parent === undefined || !ts.isExpressionStatement(parent)) return false;
  for (let at: ts.Node | undefined = parent.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionLike(at)) return describeCallbacks.has(at);
    if (ts.isClassLike(at)) return false;
  }
  return true;
}

/** An expression without the parentheses around it. */
function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/**
 * A chain of `inner` links laid on top of `outer`: each inner link gets one stacked copy per `outer`, built from the
 * stacked copy of its parent, so chains that share links share their copies and the whole costs one link per inner
 * link (CORE-1291, fourth review of #447: a copy per chain grew with the cube of the nesting depth).
 */
function stackFilters(
  inner: FilterLink | null,
  outer: FilterLink,
  memo: Map<FilterLink, Map<FilterLink, FilterLink>>,
): FilterLink {
  let byInner = memo.get(outer);
  if (byInner === undefined) {
    byInner = new Map();
    memo.set(outer, byInner);
  }
  const pending: FilterLink[] = [];
  let base: FilterLink = outer;
  for (let at = inner; at !== null; at = at.up) {
    const known = byInner.get(at);
    if (known !== undefined) {
      base = known;
      break;
    }
    pending.push(at);
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    const at = pending[i] as FilterLink;
    base = { hit: at.hit, up: base };
    byInner.set(at, base);
  }
  return base;
}

/** Whether any function of the chain is named only once in the file (by its own declaration). Each link is judged once. */
function anyUncalled(link: FunctionLink, counts: ReadonlyMap<string, number>): boolean {
  const pending: FunctionLink[] = [];
  let at: FunctionLink | null = link;
  while (at !== null && at.uncalled === undefined) {
    pending.push(at);
    at = at.up;
  }
  let outer = at?.uncalled ?? false;
  for (let i = pending.length - 1; i >= 0; i--) {
    const current = pending[i] as FunctionLink;
    outer = outer || (counts.get(current.name) ?? 0) <= 1;
    current.uncalled = outer;
  }
  return link.uncalled as boolean;
}

/** Whether a chain node is the top of its chain: its parent neither reads a property of it nor calls it. */
function isChainTop(node: ts.Node): boolean {
  const parent = node.parent;
  if (parent === undefined) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return false;
  if (ts.isCallExpression(parent) && parent.expression === node) return false;
  return true;
}

/**
 * Walks the tree without recursion, in pre-order and source order, collecting blocks, their assertions and guards,
 * module mocks, the module specifiers the file loads, and the literal ranges the body normalizer needs. Returns `"too-deep"` as soon as a node is deeper
 * than the cap.
 */
export function walkTestFile(
  sourceFile: ts.SourceFile,
  aliases?: ReadonlyMap<string, ConstAlias>,
): WalkResult | "too-deep" {
  const filters = createFilterReader(sourceFile);
  const drafts: BlockDraft[] = [];
  const mocks: TestModuleMock[] = [];
  const ranges: LiteralRange[] = [];
  const imports = new Set<string>();
  const focus: TestFocus[] = [];
  const focusMoves: FocusMove[] = [];
  const selfComparisons: SelfComparisonRecord[] = [];
  const declarationStarts: number[] = [];
  const runnerBindings: RunnerBinding[] = [];
  let bindingContext: BindingContext | null = null;
  const bindingContextOf = (): BindingContext => {
    bindingContext ??= createBindingContext(sourceFile);
    return bindingContext;
  };
  const lineOf = (position: number): number => sourceFile.getLineAndCharacterOfPosition(position).line + 1;

  const stack: Entry[] = [
    {
      node: sourceFile,
      depth: 0,
      owner: null,
      fn: null,
      inTry: false,
      inFalseIf: false,
      isCallback: false,
      trail: null,
      ambient: false,
    },
  ];
  const runnerNames = createRunnerNameCollector();
  const children: ts.Node[] = [];
  /** How often each identifier appears in the file: a function named only once (its own name) is called by no one. */
  const identifierCounts = new Map<string, number>();
  const trails = new Map<BlockDraft, GuardTrail>();
  /** The innermost filters around the first call of each function name made inside a filtered loop or callback. */
  const calledFrom = new Map<string, FilterLink>();
  /** Names a call that surely runs makes outside every filtered loop (`runsPlainly`): such a helper runs anyway. */
  const calledPlainly = new Set<string>();
  /** How many function declarations and variable bindings of a function carry each name (`bindingName`). */
  const declaredFunctions = new Map<string, number>();
  /** The callbacks of the `describe` blocks seen so far: a call directly in one runs when the file loads. */
  const describeCallbacks = new Set<ts.Node>();

  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { node, depth, owner } = entry;
    if (depth > MAX_TEST_INDEX_DEPTH) return "too-deep";
    let fn = entry.fn;
    let callback: ts.Node | null = null;
    let created: BlockDraft | null = null;
    let tryBlock: ts.Node | null = null;

    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
        ranges.push({ start: node.getStart(sourceFile), end: node.end, kind: "verbatim" });
        break;
      case ts.SyntaxKind.RegularExpressionLiteral:
        ranges.push({ start: node.getStart(sourceFile), end: node.end, kind: "shielded" });
        break;
      case ts.SyntaxKind.JsxText:
        ranges.push({ start: node.pos, end: node.end, kind: "shielded" });
        break;
      case ts.SyntaxKind.VariableDeclarationList:
      case ts.SyntaxKind.FunctionDeclaration:
        // Only a declaration that binds when the code runs: not one in an ambient context (`declare global`,
        // `declare module`, `declare namespace`) and not a function overload signature, which has no body.
        if (
          !entry.ambient &&
          !hasDeclareModifier(node) &&
          !(ts.isFunctionDeclaration(node) && node.body === undefined)
        ) {
          declarationStarts.push(node.getStart(sourceFile));
          collectRunnerBindings(node, sourceFile, bindingContextOf(), runnerBindings);
        }
        break;
      case ts.SyntaxKind.ClassDeclaration:
        if (!entry.ambient && !hasDeclareModifier(node))
          collectRunnerBindings(node, sourceFile, bindingContextOf(), runnerBindings);
        break;
      case ts.SyntaxKind.ReturnStatement:
        if (fn !== null) fn.firstReturnEnd = Math.min(fn.firstReturnEnd, node.end);
        break;
      case ts.SyntaxKind.TryStatement:
        if ((node as ts.TryStatement).catchClause !== undefined) tryBlock = (node as ts.TryStatement).tryBlock;
        break;
      default:
        break;
    }
    if (ts.isFunctionLike(node)) fn = { firstReturnEnd: Number.POSITIVE_INFINITY };
    if (ts.isIdentifier(node)) identifierCounts.set(node.text, (identifierCounts.get(node.text) ?? 0) + 1);
    runnerNames.visit(node);
    let trail = entry.trail;
    if (!entry.isCallback && ts.isFunctionLike(node)) {
      const name = guardName(node);
      if (name !== null) trail = extend(trail, false, name);
      const bound = bindingName(node);
      if (bound !== null) declaredFunctions.set(bound, (declaredFunctions.get(bound) ?? 0) + 1);
    }
    const ifStatement = ts.isIfStatement(node) ? node : null;
    // A `while` loop decides whether its body runs at all, as an `if` does (CORE-1291, second review of #447).
    const whileStatement = ts.isWhileStatement(node) ? node : null;
    let filteredLoopStatement: ts.Node | null = null;
    let filteredLoop: FilterHit | null = null;
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const hit = filters.table(node.expression);
      if (hit !== null) {
        filteredLoopStatement = node.statement;
        filteredLoop = hit;
      }
    } else if (ts.isForStatement(node)) {
      const hit = filters.forStatement(node);
      if (hit !== null) {
        filteredLoopStatement = node.statement;
        filteredLoop = hit;
      }
    }
    let filteredCallArgs: readonly ts.Expression[] | null = null;
    let filteredCall: FilterHit | null = null;
    if (imports.size < MAX_TEST_IMPORTS) {
      const specifier = importSpecifier(node);
      if (specifier !== null) imports.add(specifier);
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const focused = focusCall(node, sourceFile, aliases);
      if (focused !== null) {
        focus.push({ kind: focused.kind, name: focused.name, line: lineOf(node.getStart(sourceFile)) });
        focusMoves.push({ statement: focused.statement });
      }
    }
    if (ts.isCallExpression(node)) {
      const loopCall = filters.loopCall(node);
      if (loopCall !== null) {
        filteredCallArgs = loopCall.args;
        filteredCall = loopCall.hit;
        // `rows.filter(...).forEach(register)`: the function named runs once per kept row.
        const link = extend(trail, false, null, loopCall.hit).filters as FilterLink;
        for (const argument of loopCall.args) {
          const named = unwrapParens(argument);
          if (ts.isIdentifier(named) && !calledFrom.has(named.text)) calledFrom.set(named.text, link);
        }
      }
      // `for (const r of rows.filter(...)) register(r)` or `.forEach((r) => register(r))`: the same.
      const callee = unwrapParens(node.expression);
      const around = trail?.filters ?? null;
      const plain = around === null && runsPlainly(node, trail, describeCallbacks);
      if (ts.isIdentifier(callee)) {
        if (plain) calledPlainly.add(callee.text);
        else if (around !== null && !calledFrom.has(callee.text)) calledFrom.set(callee.text, around);
      }
      // `rows.forEach(reg)` run plainly: the function named runs plainly too.
      if (plain && loopCall === null) {
        const member = unwrapParens(node.expression);
        if (ts.isPropertyAccessExpression(member) && LOOP_CALLBACK_METHODS.has(member.name.text)) {
          for (const argument of node.arguments) {
            const named = unwrapParens(argument);
            if (ts.isIdentifier(named)) calledPlainly.add(named.text);
          }
        }
      }
      const parent = node.parent;
      const calleeOfCall = parent !== undefined && ts.isCallExpression(parent) && parent.expression === node;
      const found = calleeOfCall
        ? null
        : blockCall(node, sourceFile, owner?.kind === "test" ? owner.param : null, aliases, filters);
      if (found !== null) {
        const callbackFunction = found.callback;
        if (found.kind === "describe" && callbackFunction !== null) describeCallbacks.add(callbackFunction);
        const first = callbackFunction?.parameters[0]?.name;
        const context =
          found.contextParam === null ? undefined : callbackFunction?.parameters[found.contextParam]?.name;
        let bodyStart = -1;
        let bodyEnd = -1;
        if (callbackFunction !== null) {
          const body = callbackFunction.body;
          if (ts.isBlock(body)) {
            bodyStart = body.getStart(sourceFile) + 1;
            bodyEnd = Math.max(bodyStart, body.end - 1);
          } else {
            bodyStart = body.getStart(sourceFile);
            bodyEnd = body.end;
          }
        }
        created = {
          kind: found.kind,
          name: found.name,
          nameDynamic: found.nameDynamic,
          path: [...(owner?.path ?? []), found.name],
          line: lineOf(node.getStart(sourceFile)),
          endLine: lineOf(node.end),
          modifiers: found.modifiers,
          param: first !== undefined && ts.isIdentifier(first) ? first.text : null,
          bodyStart,
          bodyEnd,
          assertions: [],
          guards: [],
          guarded: null,
          filteredLoops: null,
          filters: null,
          guardDepth: 0,
          emptyTable: found.emptyTable,
          generator: null,
          bodySkip:
            found.kind === "test" && callbackFunction !== null
              ? bodySkipLine(
                  callbackFunction,
                  context !== undefined && ts.isIdentifier(context) ? context.text : null,
                  sourceFile,
                )
              : null,
        };
        const star = found.kind === "test" ? callbackFunction?.asteriskToken : undefined;
        if (star !== undefined) created.generator = lineOf(star.getStart(sourceFile));
        drafts.push(created);
        const blockTrail = found.filteredTable !== null ? extend(trail, false, null, found.filteredTable) : trail;
        if (blockTrail !== null) trails.set(created, blockTrail);
        callback = callbackFunction;
      } else {
        const guard = owner === null ? null : guardCall(node);
        if (owner !== null && guard !== null) {
          owner.guards.push({ kind: guard.kind, count: guard.count, line: lineOf(node.getStart(sourceFile)) });
        }
      }
      const mock = mockCall(node);
      if (mock !== null) mocks.push({ ...mock, line: lineOf(node.getStart(sourceFile)) });
      if (selfComparisons.length < MAX_SELF_COMPARISON_RECORDS) {
        const selfKey = selfComparisonKey(node);
        if (selfKey !== null) {
          selfComparisons.push({
            line: lineOf(node.getStart(sourceFile)),
            endLine: lineOf(node.end),
            key: selfKey,
          });
        }
      }
    }

    if (
      owner !== null &&
      (node.kind === ts.SyntaxKind.PropertyAccessExpression || node.kind === ts.SyntaxKind.CallExpression) &&
      isChainTop(node)
    ) {
      const chain = assertionChain(node);
      if (chain !== null) {
        const start = node.getStart(sourceFile);
        owner.assertions.push({
          chain,
          line: lineOf(start),
          awaited: node.parent?.kind === ts.SyntaxKind.AwaitExpression,
          inTryCatch: entry.inTry,
          afterEarlyReturn: fn !== null && fn.firstReturnEnd <= start,
          ...(entry.inFalseIf ? { underFalseIf: true as const } : {}),
        });
      }
    }

    children.length = 0;
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    const ambient = entry.ambient || hasDeclareModifier(node);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i] as ts.Node;
      const isCallback = child === callback;
      stack.push({
        node: child,
        ambient,
        depth: depth + 1,
        owner: isCallback ? created : owner,
        fn,
        inTry: isCallback ? false : child === tryBlock ? true : entry.inTry,
        inFalseIf: isCallback
          ? false
          : ifStatement !== null && child === ifStatement.thenStatement && isLiteralFalse(ifStatement.expression)
            ? true
            : entry.inFalseIf,
        isCallback,
        trail: isCallback
          ? null
          : (ifStatement !== null && child !== ifStatement.expression) ||
              (whileStatement !== null && child === whileStatement.statement)
            ? extend(trail, true, null)
            : filteredLoopStatement !== null && child === filteredLoopStatement
              ? extend(trail, false, null, filteredLoop)
              : filteredCallArgs !== null && filteredCallArgs.includes(child as ts.Expression)
                ? extend(trail, false, null, filteredCall)
                : trail,
      });
    }
  }
  const stacked = new Map<FilterLink, Map<FilterLink, FilterLink>>();
  for (const [draft, trail] of trails) {
    // A block inside a named function that a filtered loop calls carries that loop's filters under its own.
    let link = trail.filters;
    for (let fn = trail.functions; fn !== null; fn = fn.up) {
      const caller = calledFrom.get(fn.name);
      if (caller !== undefined && declaredFunctions.get(fn.name) === 1 && !calledPlainly.has(fn.name)) {
        link = trail.filters === null ? caller : stackFilters(trail.filters, caller, stacked);
        break;
      }
    }
    const filtered = filterLines(link);
    draft.filteredLoops = filtered?.lines ?? null;
    draft.filters = filtered?.filters ?? null;
    draft.guardDepth = trail.ifDepth;
    if (trail.ifDepth > 0) draft.guarded = "if";
    else if (trail.functions !== null && anyUncalled(trail.functions, identifierCounts)) {
      draft.guarded = "uncalled-function";
    }
  }
  return {
    drafts,
    mocks,
    ranges,
    imports: [...imports],
    runner: runnerNames.result(),
    focus,
    focusMoves,
    selfComparisons,
    declarationStarts,
    runnerBindings,
  };
}
