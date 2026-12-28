import ts from "typescript5";
import type { TestScriptKind } from "./scriptKind.js";

const FILE_NAME: Record<TestScriptKind, string> = {
  ts: "index.ts",
  tsx: "index.tsx",
  js: "index.js",
  jsx: "index.jsx",
};

/**
 * The parser's script kind for ours. A function, not a module-level table: reading `ts.ScriptKind` at module
 * evaluation would load TypeScript as soon as this module is imported, and the Action's bundle loads it lazily, on the
 * first parse of a test file or test config (packages/action/src/vendored-typescript.ts).
 */
function tsScriptKind(kind: TestScriptKind): ts.ScriptKind {
  switch (kind) {
    case "ts":
      return ts.ScriptKind.TS;
    case "tsx":
      return ts.ScriptKind.TSX;
    case "js":
      return ts.ScriptKind.JS;
    case "jsx":
      return ts.ScriptKind.JSX;
  }
}

/** `parseDiagnostics` is internal to TypeScript and absent from its .d.ts; this is the one place that reads it. */
function parseDiagnosticCount(sourceFile: ts.SourceFile): number {
  const diagnostics = (sourceFile as unknown as { parseDiagnostics?: unknown }).parseDiagnostics;
  if (!Array.isArray(diagnostics)) throw new Error("TypeScript no longer exposes parseDiagnostics");
  return diagnostics.length;
}

/**
 * The most syntax nodes one parse may make, per code unit of the text and at least. TypeScript's parser reads some
 * nestings again at every level (`async(a=async(a=…`, `a<{[a<{[…`), so 28 levels, some 280 bytes, would run for minutes.
 * Real files make under one node per code unit (0.69 at most in 31,000 files), the densest text about 1.5.
 */
const MAX_NODES_PER_CHAR = 4;
const MIN_NODE_BUDGET = 10_000;

/** What `parseTestFile` returns as `threw` when a parse made more nodes than its text accounts for. */
export class ParserWorkExceeded extends Error {}

type NodeConstructor = new (kind: ts.SyntaxKind, pos: number, end: number) => object;
type NodeAllocator = Record<(typeof NODE_CONSTRUCTORS)[number], () => NodeConstructor>;
const NODE_CONSTRUCTORS = [
  "getNodeConstructor",
  "getTokenConstructor",
  "getIdentifierConstructor",
  "getPrivateIdentifierConstructor",
] as const;

/** `objectAllocator` is internal to TypeScript and absent from its .d.ts; this is the one place that uses it. */
function nodeAllocator(): NodeAllocator {
  const allocator = (ts as unknown as { objectAllocator?: Partial<NodeAllocator> }).objectAllocator;
  for (const name of NODE_CONSTRUCTORS) {
    if (typeof allocator?.[name] !== "function") throw new Error("TypeScript no longer exposes objectAllocator");
  }
  return allocator as NodeAllocator;
}

/**
 * Runs `parse` with every node it makes counted, and throws `ParserWorkExceeded` past `budget`. The parser asks the
 * allocator for its constructors at the start of each parse, so wrapping them for this one is enough. A count, not a
 * clock: the same text gets the same answer on every machine.
 */
function withNodeBudget<T>(allocator: NodeAllocator, budget: number, parse: () => T): T {
  const original = { ...allocator };
  let left = budget;
  const counted = (Base: NodeConstructor): NodeConstructor => {
    // A function, which the parser can call with `new`; what it returns is a node of the parser's own class.
    function Counted(kind: ts.SyntaxKind, pos: number, end: number) {
      if (left-- <= 0) throw new ParserWorkExceeded("the parser made more nodes than the text accounts for");
      return new Base(kind, pos, end);
    }
    return Counted as unknown as NodeConstructor;
  };
  try {
    for (const name of NODE_CONSTRUCTORS) {
      const Counted = counted(original[name]());
      allocator[name] = () => Counted;
    }
    return parse();
  } finally {
    Object.assign(allocator, original);
  }
}

/** What `parseTestFile` gives back: the parse, or the value the parser threw (a stack overflow, or `ParserWorkExceeded`). */
export type ParsedTestFile =
  { ok: true; sourceFile: ts.SourceFile; syntaxErrors: number } | { ok: false; threw: unknown };

/**
 * The one parse of the test index: syntax only, so nothing is resolved, checked or evaluated. The parser gets a
 * synthetic file name for the kind, never the caller's path: a path ending `.d.ts` would switch it into declaration
 * mode, and a path may hold lone surrogates. The only `try` is around TypeScript's `createSourceFile`: a throw from
 * the parser is returned as `{ ok: false, threw }` for the caller to refuse, while a broken invariant of ours (the
 * diagnostics read after the parse) throws out of this function. A parse that makes more nodes than its text accounts for
 * is stopped the same way (`withNodeBudget`).
 */
export function parseTestFile(kind: TestScriptKind, text: string): ParsedTestFile {
  // The first read of the parser in a run, and deliberately outside the `try` below: the Action loads TypeScript on
  // that read, and a failure to load must throw out of here, never come back as `{ ok: false }` and be refused as a
  // parser throw (packages/core/test/parse-load-order.test.ts pins this placement).
  const scriptKind = tsScriptKind(kind);
  const allocator = nodeAllocator();
  const parse = (source: string) =>
    ts.createSourceFile(
      FILE_NAME[kind],
      source,
      { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
      true,
      scriptKind,
    );
  let sourceFile: ts.SourceFile;
  try {
    const budget = MIN_NODE_BUDGET + MAX_NODES_PER_CHAR * text.length;
    sourceFile = withNodeBudget(allocator, budget, () => parse(text));
  } catch (threw) {
    // A parse that throws leaves the parser's state behind: the positions it found to be no arrow function would be read
    // as that in the next file too. A parse that ends clears it.
    parse("");
    return { ok: false, threw };
  }
  return { ok: true, sourceFile, syntaxErrors: parseDiagnosticCount(sourceFile) };
}
