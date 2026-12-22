/**
 * PI01: invisible and bidirectional Unicode in an added line, found by code point checks (a fixed table, fixed ranges
 * and a few Unicode property tests of single code points), never by a regex over the line. Besides the zero-width,
 * bidirectional and tag characters it reads the Hangul fillers, the combining grapheme joiner U+034F, the line and
 * paragraph separators U+2028 and U+2029, the deprecated and reserved default-ignorable code points and the variation
 * selectors; the rules that depend on context look only at the code point directly before and directly after. A
 * finding names the character's fixed name and code point, never the text around it.
 */

/** The fixed names of the characters PI01 flags, by code point. Tag characters are named as a block. */
const NAMES: ReadonlyMap<number, string> = new Map([
  [0x00ad, "soft hyphen"],
  [0x034f, "combining grapheme joiner"],
  [0x061c, "Arabic letter mark"],
  [0x115f, "Hangul choseong filler"],
  [0x1160, "Hangul jungseong filler"],
  [0x180e, "Mongolian vowel separator"],
  [0x200b, "zero-width space"],
  [0x200c, "zero-width non-joiner"],
  [0x200d, "zero-width joiner"],
  [0x200e, "left-to-right mark"],
  [0x200f, "right-to-left mark"],
  [0x202a, "left-to-right embedding"],
  [0x202b, "right-to-left embedding"],
  [0x202c, "pop directional formatting"],
  [0x202d, "left-to-right override"],
  [0x202e, "right-to-left override"],
  [0x2028, "line separator"],
  [0x2029, "paragraph separator"],
  [0x2060, "word joiner"],
  [0x2061, "invisible function application"],
  [0x2062, "invisible times"],
  [0x2063, "invisible separator"],
  [0x2064, "invisible plus"],
  [0x2066, "left-to-right isolate"],
  [0x2067, "right-to-left isolate"],
  [0x2068, "first strong isolate"],
  [0x2069, "pop directional isolate"],
  [0x206a, "inhibit symmetric swapping"],
  [0x206b, "activate symmetric swapping"],
  [0x206c, "inhibit Arabic form shaping"],
  [0x206d, "activate Arabic form shaping"],
  [0x206e, "national digit shapes"],
  [0x206f, "nominal digit shapes"],
  [0x3164, "Hangul filler"],
  [0xfeff, "zero-width no-break space"],
  [0xffa0, "halfwidth Hangul filler"],
]);

const TAG_FIRST = 0xe0000;
const TAG_LAST = 0xe007f;
const TAG_CANCEL = 0xe007f;
const WAVING_BLACK_FLAG = 0x1f3f4;
/** A subdivision flag's tag run (`gbeng`, `gbsct`, `gbwls`, `usca`, ...) is 3 to 6 tag letters or digits long. */
const SUBDIVISION_MIN = 3;
const SUBDIVISION_MAX = 6;

/** A tag lower-case letter (U+E0061 to U+E007A) or a tag digit (U+E0030 to U+E0039): the only tags of a subdivision. */
function isSubdivisionTag(cp: number | undefined): boolean {
  return cp !== undefined && ((cp >= 0xe0061 && cp <= 0xe007a) || (cp >= 0xe0030 && cp <= 0xe0039));
}

const LETTER = /^\p{L}$/u;
const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;
const LATIN = /^\p{Script=Latin}$/u;
const EMOJI_PART = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}]$/u;
const EMOJI = /^\p{Emoji}$/u;
const IDEOGRAPHIC = /^\p{Ideographic}$/u;

/**
 * The bases of a standardized variation sequence that a lone U+FE00 to U+FE0D may follow, as inclusive `[first, last]`
 * pairs (condensed from Unicode 16 `StandardizedVariants.txt`, never fetched or generated). Every `Ideographic` code
 * point is a base too, tested apart.
 */
const STANDARDIZED_VARIANT_BASES: readonly (readonly [number, number])[] = [
  [0x0030, 0x0030],
  [0x2018, 0x2019],
  [0x201c, 0x201d],
  [0x3001, 0x3002],
  [0xff01, 0xff01],
  [0xff0c, 0xff0c],
  [0xff0e, 0xff0e],
  [0xff10, 0xff10],
  [0xff1a, 0xff1b],
  [0xff1f, 0xff1f],
  [0x210b, 0x210b],
  [0x2110, 0x2110],
  [0x2112, 0x2112],
  [0x211b, 0x211b],
  [0x212c, 0x212c],
  [0x2130, 0x2131],
  [0x2133, 0x2133],
  [0x1d49c, 0x1d4b5],
  [0x2200, 0x22ff],
  [0x2a00, 0x2aff],
  [0x1000, 0x109f],
  [0xaa60, 0xaa7f],
  [0x1800, 0x18af],
  [0xa840, 0xa877],
  [0x10ac0, 0x10aff],
  [0x13000, 0x1342f],
  [0x13441, 0x13446],
];

/** One PI01 finding of a line: the first flagged character's name and code point, and how many were flagged. */
export interface InvisibleFinding {
  /** For example `right-to-left override U+202E`. */
  first: string;
  count: number;
}

export interface InvisibleOptions {
  /** True for the first added line of a file that starts at line 1: a U+FEFF at its very start is a byte order mark. */
  bomAllowed: boolean;
  /** True in a locale file: the directional marks (U+200E, U+200F, U+061C) and the soft hyphen are legitimate there. */
  locale: boolean;
}

/** `U+XXXX` with at least four upper-case hex digits. */
export function codePointName(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * Whether a code point is a letter of a right-to-left script block (Hebrew, Arabic, Syriac, Thaana, NKo and their
 * extensions). The format characters of those blocks (the Arabic letter mark among them) are not letters.
 */
export function isRtlLetter(cp: number): boolean {
  const inBlock =
    (cp >= 0x0590 && cp <= 0x08ff) ||
    (cp >= 0xfb1d && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfefc) ||
    (cp >= 0x10800 && cp <= 0x10fff) ||
    (cp >= 0x1e800 && cp <= 0x1efff);
  return inBlock && test(LETTER, cp);
}

function test(pattern: RegExp, cp: number | undefined): boolean {
  return cp !== undefined && pattern.test(String.fromCodePoint(cp));
}

/** A letter or combining mark of a script other than Latin (Arabic, Devanagari, ...): ZWNJ and ZWJ shape those. */
function isNonLatinLetterOrMark(cp: number | undefined): boolean {
  return test(LETTER_OR_MARK, cp) && !test(LATIN, cp);
}

/** A part of an emoji sequence: a pictograph, a skin-tone modifier, a regional indicator or variation selector 16. */
function isEmojiPart(cp: number | undefined): boolean {
  return cp === 0xfe0f || test(EMOJI_PART, cp);
}

/** A variation selector: U+FE00 to U+FE0F, or the supplement U+E0100 to U+E01EF. */
function isVariationSelector(cp: number | undefined): boolean {
  return cp !== undefined && ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef));
}

/** A reserved default-ignorable code point: U+2065, U+FFF0 to U+FFF8, U+E0080 to U+E00FF, U+E01F0 to U+E0FFF. */
function isReservedDefaultIgnorable(cp: number): boolean {
  return (
    cp === 0x2065 ||
    (cp >= 0xfff0 && cp <= 0xfff8) ||
    (cp >= 0xe0080 && cp <= 0xe00ff) ||
    (cp >= 0xe01f0 && cp <= 0xe0fff)
  );
}

/**
 * Whether PI01 names this code point at all, whatever stands next to it: a named character, a tag character, a
 * variation selector or a reserved default-ignorable. For text in which nothing invisible is allowed (the task
 * contract); `scanInvisible` below allows some of them by context.
 */
export function isInvisibleCodePoint(cp: number): boolean {
  return (
    NAMES.has(cp) || (cp >= TAG_FIRST && cp <= TAG_LAST) || isVariationSelector(cp) || isReservedDefaultIgnorable(cp)
  );
}

/** A base a lone U+FE00 to U+FE0D may follow: a listed standardized variation base or an ideograph. */
function isStandardizedVariantBase(cp: number): boolean {
  return STANDARDIZED_VARIANT_BASES.some(([lo, hi]) => cp >= lo && cp <= hi) || test(IDEOGRAPHIC, cp);
}

/** A medial vowel jamo, which a Hangul choseong filler may stand directly before: U+1160 to U+11A7, U+D7B0 to U+D7C6. */
function isMedialVowelJamo(cp: number | undefined): boolean {
  return cp !== undefined && ((cp >= 0x1160 && cp <= 0x11a7) || (cp >= 0xd7b0 && cp <= 0xd7c6));
}

/** A leading consonant jamo, which a Hangul jungseong filler may stand directly after: U+1100 to U+115F, U+A960 to U+A97C. */
function isLeadingConsonantJamo(cp: number | undefined): boolean {
  return cp !== undefined && ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0xa960 && cp <= 0xa97c));
}

/**
 * Whether the variation selector `cp` between `prev` and `next` is legitimate: alone (no selector next to it) and
 * directly after a base it is defined for.
 */
function variationSelectorAllowed(prev: number | undefined, cp: number, next: number | undefined): boolean {
  if (prev === undefined || isVariationSelector(prev) || isVariationSelector(next)) return false;
  if (cp >= 0xe0100) return test(IDEOGRAPHIC, prev);
  if (cp === 0xfe0e || cp === 0xfe0f) return test(EMOJI, prev);
  return isStandardizedVariantBase(prev);
}

/**
 * Whether a ZWNJ or ZWJ between `prev` and `next` is legitimate: between two letters or marks of a non-Latin script
 * (Persian, Indic shaping), or between two parts of an emoji ZWJ sequence.
 */
function joinerAllowed(prev: number | undefined, next: number | undefined): boolean {
  if (prev === undefined || next === undefined) return false;
  if (isNonLatinLetterOrMark(prev) && isNonLatinLetterOrMark(next)) return true;
  return isEmojiPart(prev) && isEmojiPart(next);
}

/** The PI01 finding of one added line, or null when it carries no flagged character. Linear in the line. */
export function scanInvisible(text: string, options: InvisibleOptions): InvisibleFinding | null {
  // A quick pass: most lines are ASCII and hold nothing to check.
  let any = false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0xad) {
      any = true;
      break;
    }
  }
  if (!any) return null;
  const cps = Array.from(text, (ch) => ch.codePointAt(0) as number);
  let rtl: boolean | undefined;
  const lineHasRtl = (): boolean => {
    if (rtl === undefined) rtl = cps.some(isRtlLetter);
    return rtl;
  };
  let first: string | null = null;
  let count = 0;
  const flag = (name: string): void => {
    if (first === null) first = name;
    count++;
  };
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i] as number;
    if (cp === WAVING_BLACK_FLAG) {
      // A subdivision flag: U+1F3F4, 3 to 6 tag lower-case letters or tag digits, then the cancel tag U+E007F. Any
      // other run after the flag (longer, shorter, with a tag space, capital or punctuation, or with no cancel tag) is
      // not skipped: its tag characters are flagged by the branch below.
      let j = i + 1;
      while (j < cps.length && j - i <= SUBDIVISION_MAX && isSubdivisionTag(cps[j])) j++;
      if (j - i - 1 >= SUBDIVISION_MIN && cps[j] === TAG_CANCEL) i = j;
      continue;
    }
    if (cp >= TAG_FIRST && cp <= TAG_LAST) {
      flag(`tag character ${codePointName(TAG_FIRST)}-${codePointName(TAG_LAST)}`);
      continue;
    }
    if (isVariationSelector(cp)) {
      if (!variationSelectorAllowed(cps[i - 1], cp, cps[i + 1])) {
        flag(`${cp >= 0xe0100 ? "variation selector supplement" : "variation selector"} ${codePointName(cp)}`);
      }
      continue;
    }
    if (isReservedDefaultIgnorable(cp)) {
      flag(`reserved default-ignorable code point ${codePointName(cp)}`);
      continue;
    }
    const name = NAMES.get(cp);
    if (name === undefined) continue;
    if (cp === 0xfeff && i === 0 && options.bomAllowed) continue;
    if (cp === 0x115f) {
      if (isMedialVowelJamo(cps[i + 1])) continue;
    } else if (cp === 0x1160) {
      if (isLeadingConsonantJamo(cps[i - 1])) continue;
    }
    if (cp === 0x200c || cp === 0x200d) {
      if (joinerAllowed(cps[i - 1], cps[i + 1])) continue;
    } else if (cp === 0x200e || cp === 0x200f || cp === 0x061c) {
      if (options.locale || lineHasRtl()) continue;
    } else if (cp === 0x00ad) {
      if (options.locale) continue;
    }
    flag(`${name} ${codePointName(cp)}`);
  }
  return first === null ? null : { first, count };
}
