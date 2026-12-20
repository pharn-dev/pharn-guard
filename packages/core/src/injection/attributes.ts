import type { DiffFile } from "../diff/unified.js";
import { foldCase, hasMarkdownExtension, isDefaultExemptPath, MARKDOWN_EXTENSIONS } from "./paths.js";
import { isInScope, type PathRules } from "./scope.js";

/**
 * The `working-tree-encoding` attribute: a checkout writes a file that has one in that encoding, so an agent reads other
 * bytes than the diff shows. Read from the `.gitattributes` lines a change adds. The text is untrusted: one pass over a
 * line, no regular expression built from it, and a pattern counts as matching whenever it might.
 */

const ENCODING = "working-tree-encoding=";
/** The values git takes for no re-encoding. */
const UTF8: ReadonlySet<string> = new Set(["utf-8", "utf8"]);

/** Most different pattern ends one run compares with the tracked files; a further one counts as matching. */
export const MAX_ENCODING_PATTERNS = 100;

/** Names an agent reads in some directory, for a pattern that matches none of the tracked files yet. */
const CANONICAL_NAMES: readonly string[] = [
  ...[...MARKDOWN_EXTENSIONS].map((extension) => `x.${extension}`),
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  ".roorules",
  ".continuerules",
  ".rules",
  ".goosehints",
  ".augment-guidelines",
];

/** Whether git reads the file as attributes for paths the scan covers: not one in a fixture or test data directory. */
export function isGitattributesPath(path: string): boolean {
  return foldCase(path.slice(path.lastIndexOf("/") + 1)) === ".gitattributes" && !isDefaultExemptPath(path);
}

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\r";

/** The words of a line, split at git's attribute blanks only: a space, a tab or a carriage return. */
function wordsOf(line: string): string[] {
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i < line.length; i++) {
    if (!isBlank(line[i])) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      words.push(line.slice(start, i));
      start = -1;
    }
  }
  if (start !== -1) words.push(line.slice(start));
  return words;
}

/** Whether the word gives a file an encoding that is not UTF-8. */
function encodes(word: string): boolean {
  return word.startsWith(ENCODING) && !UTF8.has(word.slice(ENCODING.length).toLowerCase());
}

/**
 * The pattern of a line that sets an encoding; null when it counts as matching every path: a macro (`[attr]`, also in
 * quotes), whatever it is called, because a later line gives it to a file, and a pattern with an escape. Undefined for a line that sets
 * none: a comment, an empty line, one with other attributes.
 */
function encodedPattern(line: string): string | null | undefined {
  let from = 0;
  while (isBlank(line[from])) from++;
  if (from === line.length || line[from] === "#") return undefined;
  if (line[from] === '"') {
    // A quoted pattern may hold blanks, and the attributes may follow its closing quote with no blank between. Where it
    // ends is git's to say once there is an escape, so any encoding on the rest of the line counts then.
    if (line.includes("\\", from)) {
      const named = line.slice(from).split(ENCODING).slice(1);
      return named.some((rest) => encodes(ENCODING + (wordsOf(rest.slice(0, 8))[0] ?? ""))) ? null : undefined;
    }
    const close = line.indexOf('"', from + 1);
    if (close !== -1) {
      return wordsOf(line.slice(close + 1)).some(encodes) ? unlessMacro(line.slice(from + 1, close)) : undefined;
    }
  }
  const [pattern = "", ...attributes] = wordsOf(line.slice(from));
  if (!attributes.some(encodes)) return undefined;
  return pattern.includes("\\") ? null : unlessMacro(pattern);
}

/** The pattern, or null when it names a macro: git takes `[attr]` at its start for one, in quotes too. */
function unlessMacro(pattern: string): string | null {
  return pattern.startsWith("[attr]") ? null : pattern;
}

/** The literal end of a pattern in one letter case: what follows the last wildcard of its last segment. */
function literalEnd(pattern: string): string {
  let from = pattern.length;
  while (from > 0 && !"/*?[]".includes(pattern[from - 1] as string)) from--;
  return foldCase(pattern.slice(from));
}

/** The directory of a `.gitattributes`, below which its patterns count, and the literal end of one (null: any path). */
interface EncodingPattern {
  directory: string;
  end: string | null;
}

/** The different patterns to which the lines a `.gitattributes` adds give an encoding other than UTF-8. */
function encodingPatterns(file: DiffFile): EncodingPattern[] {
  const directory = file.path.slice(0, file.path.lastIndexOf("/") + 1);
  const ends = new Set<string | null>();
  for (const { line, text } of file.addedText ?? []) {
    if (!text.includes(ENCODING)) continue;
    const pattern = encodedPattern(line === 1 && text.startsWith("\uFEFF") ? text.slice(1) : text);
    if (pattern !== undefined) ends.add(pattern === null ? null : literalEnd(pattern));
  }
  return [...ends].map((end) => ({ directory, end }));
}

/**
 * A judge of the `.gitattributes` files of one run: whether a line the file adds sets a `working-tree-encoding` other
 * than UTF-8 that may reach a file in scope. A pattern is compared by its literal end only, below the directory of the
 * `.gitattributes`, with the tracked files in scope and with names an agent reads, so `*.ps1` is free and `*`, `docs/*`
 * and `[A]GENTS.md` are not.
 */
export function createEncodingJudge(repoFiles: readonly string[], rules: PathRules): (file: DiffFile) => boolean {
  let inScope: readonly { path: string; folded: string }[] | undefined;
  const known = new Map<string, boolean>();

  const mayMatch = ({ directory, end }: EncodingPattern): boolean => {
    if (end === null) return true;
    // `AGENTS.md`, `*.md` and `docs/old-[a-z].md` all end in a Markdown extension, whatever comes before it.
    if (hasMarkdownExtension(`x${end}`) && isInScope(`${directory}x.md`, rules)) return true;
    const key = `${directory}\0${end}`;
    const seen = known.get(key);
    if (seen !== undefined) return seen;
    if (known.size >= MAX_ENCODING_PATTERNS) return true;
    inScope ??= repoFiles.filter((path) => isInScope(path, rules)).map((path) => ({ path, folded: foldCase(path) }));
    const found =
      CANONICAL_NAMES.some((name) => name.endsWith(end) && isInScope(directory + name, rules)) ||
      inScope.some(({ path, folded }) => folded.endsWith(end) && path.startsWith(directory));
    known.set(key, found);
    return found;
  };

  return (file) => encodingPatterns(file).some(mayMatch);
}

/**
 * Whether an encoding set in one of the `.gitattributes` files may reach a path, whatever kind of file it is: for a file
 * an agent reads under another name, through a link. Past `MAX_ENCODING_PATTERNS` patterns every path counts as reached.
 */
export function createEncodingReach(files: readonly DiffFile[]): (path: string) => boolean {
  const patterns = files.flatMap(encodingPatterns);
  if (patterns.length === 0) return () => false;
  if (patterns.length > MAX_ENCODING_PATTERNS) return () => true;
  return (path) => {
    const folded = foldCase(path);
    return patterns.some(({ directory, end }) => path.startsWith(directory) && (end === null || folded.endsWith(end)));
  };
}
