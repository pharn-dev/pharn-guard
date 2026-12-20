/**
 * The CODEOWNERS reader that rule P13 (`policy/selfmod/codeowners.ts`) and the upload (`upload/codeowners.ts`) share.
 * The text is untrusted. Nothing here judges a rule: each caller decides what an `opaque` or `unclear` line means for it.
 */

/** The three places GitHub looks for a CODEOWNERS file, in its order: only the first one found counts. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

/** One rule line of a CODEOWNERS file. */
export interface CodeownersRule {
  pattern: string;
  /** The owners as written, in order; empty for a rule that names none. */
  owners: string[];
  /** The line without its comment, untrimmed. */
  raw: string;
  /** The line holds white space other than a space or a tab, or another line break, so its tokens are not trusted. */
  opaque: boolean;
  /**
   * GitHub may read the line in another way: a carriage return with no line feed ends or starts it, so it can be the rest
   * of a comment, or its comment starts right after other text, so the `#` can be part of a path. P13 does not use this.
   */
  unclear: boolean;
}

/** Where the comment of a line starts: the first `#` not right after a backslash; -1 when there is none. Linear. */
function commentStart(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "#" && (i === 0 || line[i - 1] !== "\\")) return i;
  }
  return -1;
}

/** White space other than a space or a tab. */
const OTHER_SPACE = /[^\S \t]/;
/** The characters some readers break lines at besides CR and LF; this reader splits at CR and LF only. */
const OTHER_LINE_BREAK = /[\x85\u{2028}\u{2029}]/u;

/**
 * The rule lines of a CODEOWNERS text: comments (`#` not escaped) and blank lines dropped. A line with another line
 * break in it is kept whole as an opaque rule, even when it starts as a comment.
 */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const whole of text.split(/\r\n|\n/)) {
    const lines = whole.split("\r");
    const cut = lines.length > 1;
    for (const line of lines) {
      if (OTHER_LINE_BREAK.test(line)) {
        rules.push({ pattern: "", owners: [], raw: line, opaque: true, unclear: cut });
        continue;
      }
      const at = commentStart(line);
      const raw = at === -1 ? line : line.slice(0, at);
      const bare = raw.trim();
      if (bare === "") continue;
      const tokens = bare.split(/(?<!\\)\s+/);
      const unclear = cut || (at !== -1 && !/\s$/.test(raw));
      const opaque = OTHER_SPACE.test(raw);
      rules.push({ pattern: tokens[0] as string, owners: tokens.slice(1), raw, opaque, unclear });
    }
  }
  return rules;
}
