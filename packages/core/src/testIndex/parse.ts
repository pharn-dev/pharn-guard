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
 * The most characters one parse may read: this many times the text, and a fixed number more. TypeScript's parser reads
 * some nestings again at every level (`async(a=async(a=…`, `a<{[a<{[…`) and looks ahead over long runs (`export export …`),
 * so 280 bytes, or one file under the size cap, could keep it busy for minutes. 31,000 real files were read 3.8 times at most.
 */
const MAX_READS_PER_CHAR = 32;
const FREE_READS = 500_000;

/** What `parseTestFile` returns as `threw` when a parse read far more than its text accounts for. */
export class ParserWorkExceeded extends Error {}

/**
 * The text of a file as the parser reads it, each character read counted; past the limit it throws `ParserWorkExceeded`.
 * A count, not a clock: the same text gets the same answer on every machine. The scanner reads characters through these two
 * methods alone, and takes slices only of what it has read.
 */
class CountedText extends String {
  private left: number;

  constructor(private readonly source: string) {
    super(source);
    this.left = FREE_READS + MAX_READS_PER_CHAR * source.length;
  }

  private count(): void {
    if (this.left-- <= 0) throw new ParserWorkExceeded("the parser read far more than the text accounts for");
  }

  override charCodeAt(index: number): number {
    this.count();
    return this.source.charCodeAt(index);
  }

  override codePointAt(index: number): number | undefined {
    this.count();
    return this.source.codePointAt(index);
  }

  override substring(start: number, end?: number): string {
    return this.source.substring(start, end);
  }

  override slice(start?: number, end?: number): string {
    return this.source.slice(start, end);
  }
}

const parseText = (kind: TestScriptKind, text: string): ts.SourceFile =>
  ts.createSourceFile(
    FILE_NAME[kind],
    text,
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    true,
    tsScriptKind(kind),
  );

/**
 * Clears what an earlier parse left behind, and throws when that cannot be done. The parser keeps its state outside a
 * parse, and one that throws leaves it as it was. This parse, which ends, resets all of it but one counter of the scanner:
 * raised inside a `function(…)` type, it makes every later file lose a `*` that starts a line, with no syntax error. The
 * text here starts a line with one. Nothing resets that counter, so the run must not go on: a file misread could hide a finding.
 */
function readyParser(kind: TestScriptKind): void {
  if (parseText(kind, "a\n* b").statements.length === 1) return;
  throw new Error(
    "TypeScript's parser cannot read another file in this run: a JS or TS test file or test config it gave up on left it " +
      "in a state it does not reset. Look for one with deeply nested `function(…)` types",
  );
}

/** What `parseTestFile` gives back: the parse, or the value the parser threw (a stack overflow, or `ParserWorkExceeded`). */
export type ParsedTestFile =
  { ok: true; sourceFile: ts.SourceFile; syntaxErrors: number } | { ok: false; threw: unknown };

/**
 * The one parse of the test index: syntax only, so nothing is resolved, checked or evaluated. The parser gets a
 * synthetic file name for the kind, never the caller's path: a path ending `.d.ts` would switch it into declaration
 * mode, and a path may hold lone surrogates. The only `try` is around TypeScript's `createSourceFile`: a throw from
 * the parser is returned as `{ ok: false, threw }` for the caller to refuse, while a broken invariant of ours (the
 * diagnostics read after the parse) throws out of this function. A parse that reads far more than its text accounts for
 * is stopped the same way (`CountedText`), and no text is read by a parser an earlier one left unfit (`readyParser`).
 */
export function parseTestFile(kind: TestScriptKind, text: string): ParsedTestFile {
  // The first read of the parser in a run, and deliberately outside the `try` below: the Action loads TypeScript on
  // that read, and a failure to load must throw out of here, never come back as `{ ok: false }` and be refused as a
  // parser throw (packages/core/test/parse-load-order.test.ts pins this placement).
  readyParser(kind);
  let sourceFile: ts.SourceFile;
  try {
    // A string object where the parser's types ask for a string: it only ever calls the methods of one.
    sourceFile = parseText(kind, new CountedText(text) as unknown as string);
  } catch (threw) {
    return { ok: false, threw };
  }
  sourceFile.text = text;
  return { ok: true, sourceFile, syntaxErrors: parseDiagnosticCount(sourceFile) };
}
