import ts from "typescript5";
import type { ConstAlias } from "./constAliases.js";
import { filteredTableLine } from "./filteredTable.js";
import { isEmptyTable, optionModifiers } from "./switchOff.js";
import { collapseWhitespace, cutName } from "./text.js";
import { TEST_MODIFIER_ORDER, type TestBlockKind, type TestModifier } from "./types.js";

/** Words that open a test. `x…` skips it and `f…` focuses it. */
const TEST_WORDS: ReadonlyMap<string, TestModifier | null> = new Map([
  ["it", null],
  ["test", null],
  ["xit", "skip"],
  ["xtest", "skip"],
  ["fit", "only"],
]);

/** Words that open a group. */
const DESCRIBE_WORDS: ReadonlyMap<string, TestModifier | null> = new Map([
  ["describe", null],
  ["suite", null],
  ["xdescribe", "skip"],
  ["fdescribe", "only"],
]);

/** Words that open a setup or teardown hook. A hook's name is its word. */
export const HOOK_WORDS: ReadonlySet<string> = new Set([
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
  "before",
  "after",
]);

/** Whether the word is one the index reads as it stands: a test, describe or hook word (so never an alias name). */
export function isIndexBlockWord(word: string): boolean {
  return TEST_WORDS.has(word) || DESCRIBE_WORDS.has(word) || HOOK_WORDS.has(word);
}

/** The property names that may follow a block word, and what each adds (`null` adds nothing). */
export const MEMBER_MODIFIERS: ReadonlyMap<string, TestModifier | null> = new Map([
  ["skip", "skip"],
  ["only", "only"],
  ["todo", "todo"],
  ["fails", "fails"],
  ["concurrent", "concurrent"],
  ["each", "each"],
  ["skipIf", "skipIf"],
  ["runIf", "runIf"],
  ["for", "each"],
  ["fixme", "skip"],
  ["fail", "fails"],
  ["serial", null],
  ["parallel", null],
  ["sequential", null],
  ["shuffle", null],
]);

/** The members after which the callee may be called or tagged with a template: `it.each(table)(…)`. */
const CALLABLE_MEMBERS: ReadonlySet<string> = new Set(["each", "for", "skipIf", "runIf"]);
/** The members after which the callee may be tagged with a template: ``it.each`table`(…)``. */
const TAGGABLE_MEMBERS: ReadonlySet<string> = new Set(["each", "for"]);

type Link =
  | { type: "prop"; name: string }
  | { type: "call"; emptyTable: boolean; filteredTableLine: number | null }
  | { type: "template" };

export interface BlockCall {
  kind: TestBlockKind;
  name: string;
  nameDynamic: boolean;
  modifiers: TestModifier[];
  /** The first argument that is a function literal, or `null`. */
  callback: ts.ArrowFunction | ts.FunctionExpression | null;
  /** The `.each` or `.for` table is an empty array literal. */
  emptyTable: boolean;
  /** The 1-based line of a filtered or conditional `.each`/`.for` table (when not an empty literal), else `null`. */
  filteredTableLine: number | null;
  /**
   * The index of the callback parameter that is the test context: 0, or 1 under Vitest's `.for` (a table row comes
   * first), or `null` under `.each`, whose callback receives only table data.
   */
  contextParam: number | null;
}

/** The callee as its root identifier (and that node) and the links after it, or `null` when it is any other shape. */
function decompose(
  callee: ts.Expression,
  sourceFile: ts.SourceFile,
  filteredVars?: ReadonlyMap<string, number>,
): { root: string; rootNode: ts.Identifier; links: Link[] } | null {
  const links: Link[] = [];
  let current: ts.Expression = callee;
  for (;;) {
    if (ts.isPropertyAccessExpression(current)) {
      links.push({ type: "prop", name: current.name.text });
      current = current.expression;
    } else if (ts.isCallExpression(current)) {
      const empty = isEmptyTable(current);
      links.push({
        type: "call",
        emptyTable: empty,
        filteredTableLine: empty ? null : filteredTableLine(current.arguments[0], sourceFile, filteredVars),
      });
      current = current.expression;
    } else if (ts.isTaggedTemplateExpression(current)) {
      links.push({ type: "template" });
      current = current.tag;
    } else {
      break;
    }
  }
  if (!ts.isIdentifier(current)) return null;
  return { root: current.text, rootNode: current, links: links.reverse() };
}

function isFunctionLiteral(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** The name of a block from its first argument. */
function nameFromArgument(
  argument: ts.Expression,
  each: boolean,
  sourceFile: ts.SourceFile,
): { name: string; nameDynamic: boolean } {
  const source = argument.getText(sourceFile);
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    if (!each) return { name: cutName(argument.text), nameDynamic: false };
    return { name: cutName(collapseWhitespace(source.slice(1, -1))), nameDynamic: true };
  }
  if (ts.isTemplateExpression(argument)) {
    return { name: cutName(collapseWhitespace(source.slice(1, -1))), nameDynamic: true };
  }
  return { name: cutName(collapseWhitespace(source)), nameDynamic: true };
}

/** Whether the arguments make a call a block: a function literal anywhere, or a string-like first argument. */
function hasBlockArguments(args: readonly ts.Expression[]): boolean {
  if (args.some(isFunctionLiteral)) return true;
  const first = args[0];
  return (
    first !== undefined &&
    (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first) || ts.isTemplateExpression(first))
  );
}

function finish(
  kind: TestBlockKind,
  hookWord: string | null,
  modifiers: Set<TestModifier>,
  args: readonly ts.Expression[],
  sourceFile: ts.SourceFile,
  emptyTable = false,
  contextParam: number | null = 0,
  filteredTable: number | null = null,
): BlockCall | null {
  if (!hasBlockArguments(args)) return null;
  const callback = args.find(isFunctionLiteral) ?? null;
  if (hookWord !== null) {
    const ordered = TEST_MODIFIER_ORDER.filter((m) => modifiers.has(m));
    return {
      kind,
      name: hookWord,
      nameDynamic: false,
      modifiers: ordered,
      callback,
      emptyTable,
      filteredTableLine: filteredTable,
      contextParam,
    };
  }
  for (const modifier of optionModifiers(args)) modifiers.add(modifier);
  const ordered = TEST_MODIFIER_ORDER.filter((m) => modifiers.has(m));
  const first = args[0] as ts.Expression;
  const { name, nameDynamic } = nameFromArgument(first, modifiers.has("each"), sourceFile);
  return {
    kind,
    name,
    nameDynamic,
    modifiers: ordered,
    callback,
    emptyTable,
    filteredTableLine: filteredTable,
    contextParam,
  };
}

/**
 * Whether a call opens a test block, and which. `subtestParam` is the first parameter of the innermost enclosing
 * test's callback: `<param>.test(…)` is then a subtest. A call that is itself the callee of another call is the
 * caller's business, not a block.
 *
 * `aliases` are the same-file top-level `const` aliases of the file (`const d = describe.skip`). A callee whose root is in
 * none of the word tables, is a key of the map and is written with no escape is read as the alias's spelling written in
 * its place: the alias's members come first, as property links, before the call's own links. The word tables are always
 * consulted first, so an alias never changes how a literal spelling is read.
 */
export function blockCall(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  subtestParam: string | null,
  aliases?: ReadonlyMap<string, ConstAlias>,
  filteredVars?: ReadonlyMap<string, number>,
): BlockCall | null {
  const callee = call.expression;
  if (
    subtestParam !== null &&
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "test" &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === subtestParam
  ) {
    return finish("test", null, new Set(), call.arguments, sourceFile);
  }

  const parts = decompose(callee, sourceFile, filteredVars);
  if (parts === null) return null;
  let root = parts.root;
  let links = parts.links;
  if (aliases !== undefined && !isIndexBlockWord(root)) {
    const alias = aliases.get(root);
    if (alias !== undefined && parts.rootNode.getText(sourceFile) === root) {
      root = alias.root;
      links = [...alias.members.map((name): Link => ({ type: "prop", name })), ...links];
    }
  }
  const modifiers = new Set<TestModifier>();

  let kind: TestBlockKind;
  let hookWord: string | null = null;
  const testWord = TEST_WORDS.get(root);
  const describeWord = DESCRIBE_WORDS.get(root);
  if (testWord !== undefined) {
    kind = "test";
    if (testWord !== null) modifiers.add(testWord);
  } else if (describeWord !== undefined) {
    kind = "describe";
    if (describeWord !== null) modifiers.add(describeWord);
  } else if (HOOK_WORDS.has(root)) {
    kind = "hook";
    hookWord = root;
  } else {
    return null;
  }

  let from = 0;
  const first = links[0];
  if (root === "test" && first !== undefined && first.type === "prop") {
    if (first.name === "describe") {
      kind = "describe";
      from = 1;
    } else if (HOOK_WORDS.has(first.name)) {
      kind = "hook";
      hookWord = first.name;
      from = 1;
    }
  }

  if (kind === "hook") {
    if (links.length > from) return null;
    return finish(kind, hookWord, modifiers, call.arguments, sourceFile);
  }

  let previous: string | null = null;
  let emptyTable = false;
  let filteredTable: number | null = null;
  let contextParam: number | null = 0;
  for (let i = from; i < links.length; i++) {
    const link = links[i] as Link;
    if (link.type === "prop") {
      if (!MEMBER_MODIFIERS.has(link.name)) return null;
      if (link.name === "each") contextParam = null;
      else if (link.name === "for" && contextParam !== null) contextParam = 1;
      const added = MEMBER_MODIFIERS.get(link.name);
      if (added !== undefined && added !== null) modifiers.add(added);
      previous = link.name;
    } else if (link.type === "call") {
      if (previous === null || !CALLABLE_MEMBERS.has(previous)) return null;
      if (TAGGABLE_MEMBERS.has(previous)) {
        if (link.emptyTable) emptyTable = true;
        else if (link.filteredTableLine !== null) filteredTable = link.filteredTableLine;
      }
      previous = null;
    } else {
      if (previous === null || !TAGGABLE_MEMBERS.has(previous)) return null;
      previous = null;
    }
  }
  return finish(kind, null, modifiers, call.arguments, sourceFile, emptyTable, contextParam, filteredTable);
}
