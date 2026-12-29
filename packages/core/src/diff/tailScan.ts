import { type CodeFileKind, codeFileKind } from "../signals/signalFiles.js";
import { TAIL_TRIGGER_TABLES } from "../signals/tailTriggers.js";

/**
 * The tail scan of a long added line, run by the diff reader (`unified.ts`) on each added line of a code file that is
 * longer than 400 characters and has a character other than a space, a tab or a carriage return past index 400.
 *
 * What it reads: the whole line, from index 0 to its end, in one left-to-right loop, for the spellings the line-reading
 * signals react to (`../signals/tailTriggers.ts`, the tables each signal exports). Any match anywhere on the line counts:
 * a token wholly past index 400, a token across it, or a token in the first 400 characters, since every listed reader is
 * treated as still reading at character 400 when its token is on a cut line. The scan may flag more than a reader would
 * report; it never flags less.
 *
 * The bound: `MAX_TAIL_SCAN_CHARS`, 65,536 UTF-16 code units, called 64 KiB in the docs. It counts code units, so a line
 * of non-ASCII text at the bound holds more than 64 KiB of UTF-8. A longer line is not scanned: the reader takes it as a
 * marker. The bound limits this scan only. The reader's ink test (whether anything but blanks lies past index 400) reads
 * every long added line to its end, whatever its length, so a marker behind more than 64 KiB of blanks is still seen.
 *
 * Time: linear in the line. A `substring` spelling is tested only where the line's code unit equals its first code unit
 * (a fixed set of spellings of at most 25 units each), and an `atoms` spelling only where an atom equal to its last atom
 * ends (a fixed set of at most `MAX_SPELLING_ATOMS` atoms each), compared backwards through a ring of the last atoms.
 * A word atom keeps at most as many code units as the longest word atom of any spelling, plus a flag for "longer than
 * that", so a run of 60,000 letters is one atom read in constant memory.
 *
 * Nothing of the line is kept: the ring, the current atom and the hash state live only while `scan` runs, and no
 * message or signal detail carries text from it.
 *
 * The word filter: for a JS/TS or Python test file, every word atom of a scanned line is hashed with FNV-1a (32 bits,
 * computed as the atom is read, so it needs no copy of the word) and sets two bits of a 1,024-bit filter, bits `h & 1023`
 * and `(h >>> 10) & 1023`. It lets the check ask afterwards whether a name of the file's alias map (built from the test
 * index after the diff is parsed) may be among the words of the scanned lines. It is fixed at 32 numbers so a `DiffFile`
 * entry stays small whatever the line, and the two bit positions cost no hash beyond the one already computed. It fills
 * up: with about 100 distinct words about 18 % of the bits are set and a one-word name is a false hit about 3 % of the
 * time; with a few hundred words false hits are common; past about 2,000 words it is close to full and every counted
 * alias name holds. That loss of precision is intended: a false hit only marks a file that the rule before the scan
 * marks too, and it never unmarks one.
 */

/** The most UTF-16 code units of one line the scan reads (64 KiB in the docs); a longer line is a marker. */
export const MAX_TAIL_SCAN_CHARS = 65_536;
/** The most atoms any `atoms` spelling has; the ring of last atoms holds no more than this. */
export const MAX_SPELLING_ATOMS = 8;
/** The size of the word filter, in 32-bit numbers (1,024 bits). */
const FILTER_NUMBERS = 32;
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** One long added line's scan, for one file; `words` is the filter of every line it read, or undefined. */
export interface TailScanner {
  /** Whether the line holds a spelling of the file's matcher (or is longer than the bound). */
  scan(line: string): boolean;
  /** The word filter of every line read so far: 32 unsigned 32-bit numbers, or undefined (no filter, or no word). */
  words(): readonly number[] | undefined;
}

/** A code unit of a word atom: an ASCII letter, digit or `_`. */
function isWordUnit(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
}

/** A code unit JavaScript's `\s` matches: it separates atoms and is never one. */
function isBlankUnit(c: number): boolean {
  if (c === 32 || (c >= 9 && c <= 13)) return true;
  if (c < 0xa0) return false;
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/** ASCII lower-casing; a word atom is ASCII by construction, so nothing non-ASCII ever folds to ASCII. */
function asciiLower(text: string): string {
  let upper = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 65 && c <= 90) upper = true;
  }
  return upper ? text.toLowerCase() : text;
}

/**
 * The atoms of a text, by the scan's rule: a maximal run of `[A-Za-z0-9_]` is one word atom, every blank (`\s`)
 * separates atoms, and every other code unit (`$`, punctuation, each non-ASCII unit) is a one-unit atom.
 */
export function tailAtoms(text: string): string[] {
  const atoms: string[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text.charCodeAt(i) : 32;
    if (isWordUnit(c)) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0) {
      atoms.push(text.slice(start, i));
      start = -1;
    }
    if (i < text.length && !isBlankUnit(c)) atoms.push(text.charAt(i));
  }
  return atoms;
}

const isWordAtom = (atom: string): boolean => atom.length > 0 && isWordUnit(atom.charCodeAt(0));

/** The 32-bit FNV-1a hash of an ASCII word. */
function fnv1a(word: string): number {
  let h = FNV_OFFSET;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), FNV_PRIME) >>> 0;
  return h;
}

interface AtomSpelling {
  /** The atoms, word atoms lower-cased when `fold`. */
  readonly atoms: readonly string[];
  readonly fold: boolean;
}

interface Matcher {
  /** `substring` spellings by their first code unit (ASCII), and by it for any other unit. */
  readonly substringsAscii: readonly (readonly string[] | undefined)[];
  readonly substringsOther: ReadonlyMap<number, readonly string[]>;
  readonly hasSubstrings: boolean;
  /** `atoms` spellings by their last atom: raw for exact tables, lower-cased for fold tables. */
  readonly byLastRaw: ReadonlyMap<string, readonly AtomSpelling[]>;
  readonly byLastFolded: ReadonlyMap<string, readonly AtomSpelling[]>;
  readonly hasFold: boolean;
  /** The most atoms of any spelling: the size of the ring. */
  readonly ringSize: number;
  /** The longest word atom of any spelling; a longer word atom never matches. */
  readonly maxWordAtom: number;
  /** Whether a scanner keeps the word filter (JS/TS and Python test files, the two with alias maps). */
  readonly filter: boolean;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** The matcher for one kind of code file, from every table whose `files` and `languages` take it; null when none does. */
function compile(kind: CodeFileKind): Matcher | null {
  const substringsAscii: (string[] | undefined)[] = [];
  const substringsOther = new Map<number, string[]>();
  const byLastRaw = new Map<string, AtomSpelling[]>();
  const byLastFolded = new Map<string, AtomSpelling[]>();
  let any = false;
  let hasSubstrings = false;
  let hasFold = false;
  let ringSize = 1;
  let maxWordAtom = 0;
  for (const table of TAIL_TRIGGER_TABLES) {
    if (table.files !== kind.kind && table.files !== "both") continue;
    if (!table.languages.includes(kind.language)) continue;
    for (const spelling of table.spellings) {
      if (spelling === "") continue;
      any = true;
      if (table.match === "substring") {
        hasSubstrings = true;
        const first = spelling.charCodeAt(0);
        if (first < 128) {
          const list = substringsAscii[first];
          if (list === undefined) substringsAscii[first] = [spelling];
          else if (!list.includes(spelling)) list.push(spelling);
        } else {
          pushTo(substringsOther, first, spelling);
        }
        continue;
      }
      const raw = tailAtoms(spelling);
      if (raw.length === 0) continue;
      for (const atom of raw) if (isWordAtom(atom)) maxWordAtom = Math.max(maxWordAtom, atom.length);
      ringSize = Math.max(ringSize, raw.length);
      const atoms = table.foldCase ? raw.map((atom) => (isWordAtom(atom) ? asciiLower(atom) : atom)) : raw;
      const entry: AtomSpelling = { atoms, fold: table.foldCase };
      const last = atoms[atoms.length - 1] as string;
      if (table.foldCase) {
        hasFold = true;
        pushTo(byLastFolded, last, entry);
      } else {
        pushTo(byLastRaw, last, entry);
      }
    }
  }
  if (!any) return null;
  const filter = kind.kind === "test" && (kind.language === "jsts" || kind.language === "python");
  return {
    substringsAscii,
    substringsOther,
    hasSubstrings,
    byLastRaw,
    byLastFolded,
    hasFold,
    ringSize,
    maxWordAtom,
    filter,
  };
}

/** The matchers, built on first need and kept, per kind and language (so no table is read while modules load). */
const matchers = new Map<string, Matcher | null>();

function matcherFor(kind: CodeFileKind): Matcher | null {
  const key = `${kind.kind}/${kind.language}`;
  let matcher = matchers.get(key);
  if (matcher === undefined) {
    matcher = compile(kind);
    matchers.set(key, matcher);
  }
  return matcher;
}

/**
 * The shape of a kind's matcher, for the unit test that bounds the work per atom: the ring size (most atoms of any
 * spelling), the longest list of spellings that share a last atom, and the longest list that share a first code unit.
 * Null when no table takes the kind.
 */
export function tailMatcherShape(kind: CodeFileKind): { ring: number; lastAtom: number; firstUnit: number } | null {
  const matcher = matcherFor(kind);
  if (matcher === null) return null;
  let lastAtom = 0;
  for (const list of [...matcher.byLastRaw.values(), ...matcher.byLastFolded.values()]) {
    lastAtom = Math.max(lastAtom, list.length);
  }
  let firstUnit = 0;
  for (const list of [...matcher.substringsAscii, ...matcher.substringsOther.values()]) {
    firstUnit = Math.max(firstUnit, list?.length ?? 0);
  }
  return { ring: matcher.ringSize, lastAtom, firstUnit };
}

/** Whether the atoms at the end of the ring, newest last, equal `atoms` (folded ones compared folded). */
function ringEndsWith(
  ring: readonly string[],
  folded: readonly string[],
  next: number,
  count: number,
  spelling: AtomSpelling,
): boolean {
  const atoms = spelling.atoms;
  if (atoms.length > count) return false;
  const size = ring.length;
  for (let j = 0; j < atoms.length; j++) {
    const at = (next - 1 - j + size * 2) % size;
    const have = spelling.fold ? folded[at] : ring[at];
    if (have !== atoms[atoms.length - 1 - j]) return false;
  }
  return true;
}

function scannerOf(matcher: Matcher): TailScanner {
  const filter: number[] | undefined = matcher.filter ? new Array<number>(FILTER_NUMBERS).fill(0) : undefined;
  let sawWord = false;
  const ring = new Array<string>(matcher.ringSize).fill("");
  const folded = new Array<string>(matcher.ringSize).fill("");

  const scan = (line: string): boolean => {
    if (line.length > MAX_TAIL_SCAN_CHARS) return true;
    let next = 0;
    let count = 0;
    /** Records an atom (the empty string for a word atom too long to match) and tests the spellings it ends. */
    const push = (atom: string, word: boolean): boolean => {
      const fold = matcher.hasFold && word ? asciiLower(atom) : atom;
      ring[next] = atom;
      folded[next] = fold;
      next = (next + 1) % ring.length;
      if (count < ring.length) count++;
      if (atom === "") return false;
      for (const spelling of matcher.byLastRaw.get(atom) ?? []) {
        if (ringEndsWith(ring, folded, next, count, spelling)) return true;
      }
      if (!matcher.hasFold) return false;
      for (const spelling of matcher.byLastFolded.get(fold) ?? []) {
        if (ringEndsWith(ring, folded, next, count, spelling)) return true;
      }
      return false;
    };
    let wordStart = -1;
    let h = FNV_OFFSET;
    for (let i = 0; i <= line.length; i++) {
      const c = i < line.length ? line.charCodeAt(i) : 32;
      if (matcher.hasSubstrings && i < line.length) {
        const candidates = c < 128 ? matcher.substringsAscii[c] : matcher.substringsOther.get(c);
        if (candidates !== undefined) {
          for (const spelling of candidates) if (line.startsWith(spelling, i)) return true;
        }
      }
      if (isWordUnit(c)) {
        if (wordStart < 0) {
          wordStart = i;
          h = FNV_OFFSET;
        }
        if (filter !== undefined) h = Math.imul(h ^ c, FNV_PRIME) >>> 0;
        continue;
      }
      if (wordStart >= 0) {
        const length = i - wordStart;
        if (filter !== undefined) {
          setBits(filter, h);
          sawWord = true;
        }
        if (push(length <= matcher.maxWordAtom ? line.slice(wordStart, i) : "", true)) return true;
        wordStart = -1;
      }
      if (i < line.length && !isBlankUnit(c) && push(line.charAt(i), false)) return true;
    }
    return false;
  };

  return {
    scan,
    words: () => (filter === undefined || !sawWord ? undefined : [...filter]),
  };
}

/** Sets the two bits of a word's hash: `h & 1023` and `(h >>> 10) & 1023`. */
function setBits(filter: number[], h: number): void {
  setBit(filter, h & 1023);
  setBit(filter, (h >>> 10) & 1023);
}

function setBit(filter: number[], bit: number): void {
  const index = bit >>> 5;
  filter[index] = ((filter[index] as number) | (1 << (bit & 31))) >>> 0;
}

/**
 * The scanner for a file by its path: the matcher of `codeFileKind(path)` (test or source; JS/TS, Python or Go), with
 * a word filter of its own for a JS/TS or Python test file. Null when the path is no code file, or when no table takes
 * its kind, so the reader leaves such a file unscanned and the long-line rule keeps marking it on a cut.
 */
export function tailScanFor(path: string): TailScanner | null {
  const kind = codeFileKind(path);
  if (kind === null) return null;
  const matcher = matcherFor(kind);
  return matcher === null ? null : scannerOf(matcher);
}

/**
 * Whether a name may be among the words a filter holds: every word atom of the name has both its bits set. A name with
 * no word atom (`$`, or only non-ASCII units) always holds, and so does every name once the filter is full: a false hit
 * only marks a file, so the filter fails closed.
 */
export function tailWordsHold(words: readonly number[], name: string): boolean {
  for (const atom of tailAtoms(name)) {
    if (!isWordAtom(atom)) continue;
    const h = fnv1a(atom);
    for (const bit of [h & 1023, (h >>> 10) & 1023]) {
      if ((((words[bit >>> 5] ?? 0) >>> (bit & 31)) & 1) === 0) return false;
    }
  }
  return true;
}
