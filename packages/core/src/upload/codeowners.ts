import { type CodeownersRule, parseCodeowners } from "../codeowners.js";
import { redactSecrets } from "../secrets/redact.js";
import { codePointCount, hasUnsafeChar, utf8ByteLength } from "../text.js";

/** Most rules the section holds. */
export const UPLOAD_CODEOWNERS_MAX_RULES = 1000;
/**
 * Most bytes the section takes in `meta.json` as written there. pharn.dev refuses a run whose `meta.json` is over 256 KiB,
 * so this leaves 64 KiB for everything else in it.
 */
export const UPLOAD_CODEOWNERS_MAX_BYTES = 196_608;
/** Most characters (code points, as the schema counts them) of a pattern. */
export const UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS = 512;
/** Most owners of one rule. */
export const UPLOAD_CODEOWNERS_MAX_OWNERS = 50;
/**
 * An owner the section may hold: `@user`, an Enterprise Managed User login included (the two forms of `GITHUB_LOGIN` in
 * acceptLabel.ts), or `@org/team`. Never an e-mail address. `schema/upload-meta.v1.json` carries the same text.
 */
export const UPLOAD_CODEOWNERS_OWNER_PATTERN =
  "^@(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:/[A-Za-z0-9_-]{1,100})?|(?=[A-Za-z0-9_-]{1,39}$)[A-Za-z0-9][A-Za-z0-9-]*_[A-Za-z0-9]{3,8})$";
const OWNER = new RegExp(UPLOAD_CODEOWNERS_OWNER_PATTERN);

/** The bytes of the section besides its rules: its keys, brackets and three counts, rounded up. */
const FRAME_BYTES = 256;
/** How far `meta.json` indents a rule, and the comma and line break after it. */
const RULE_INDENT_BYTES = 6;
const RULE_SEPARATOR_BYTES = 2;

/** One rule as the upload carries it; no owners means that no owner is known for its paths. */
export interface UploadCodeownersRule {
  pattern: string;
  owners: string[];
}

/**
 * The `codeowners` section of `meta.json` (`schema/upload-meta.v1.json`): rules in file order, and what was left out.
 * `rules.length + droppedLines + droppedRules` is the number of rule lines of the file.
 */
export interface UploadCodeowners {
  rules: UploadCodeownersRule[];
  /** Rule lines cut from the start of the file: every one above a dropped line, or over a limit of the section. */
  droppedRules: number;
  /** Rule lines that could not be sent as they are written: 0 or 1, since the section stops at the first from the end. */
  droppedLines: number;
  /** Owners left out of the rules that are sent. */
  droppedOwners: number;
}

/**
 * An e-mail address where the pattern stands, as when the owners of a rule wrap onto a line of their own: text on both
 * sides of an `@` before any slash. A path such as `patches/react@18.2.0.patch` or `@types/node/`, or a glob such as
 * `*@2x.png`, is not one. A file name with no directory, such as `logo@2x.png`, cannot be told from one, so it counts.
 */
const ADDRESS = /^[^/]*[^/*?]@[^/*?]/;
/**
 * A backslash that may not escape what the pattern was cut at: one at its end (`/notes\ ` loses its space), an escaped
 * one before white space, or one before white space and then an `@` in the same part of the path (`/docs\ dev@example.com`
 * can be a path and an owner). Linear: each part is looked at once.
 */
function hasStrayBackslash(pattern: string): boolean {
  if (pattern.endsWith("\\") || /\\\\\s/.test(pattern)) return true;
  return pattern.split("/").some((part) => {
    const at = part.search(/\\\s/);
    return at !== -1 && part.includes("@", at);
  });
}

/**
 * Whether a line can be sent as written. A changed pattern would be a different rule, so a line whose pattern is too
 * long, hides a character, holds a secret (which the upload redacts) or is an e-mail address is not sent, like one that
 * GitHub may read in another way than this reader.
 */
function isUsable({ opaque, unclear, pattern }: CodeownersRule): boolean {
  return (
    !opaque &&
    !unclear &&
    codePointCount(pattern) <= UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS &&
    !ADDRESS.test(pattern) &&
    !hasStrayBackslash(pattern) &&
    !hasUnsafeChar(pattern) &&
    redactSecrets(pattern) === pattern
  );
}

/** The owners to send, as written, and how many are left out. A repeated owner (in any letter case) is not counted. */
function usableOwners(owners: readonly string[]): { owners: string[]; dropped: number } {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const owner of owners) {
    const key = owner.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (kept.length < UPLOAD_CODEOWNERS_MAX_OWNERS && OWNER.test(owner) && redactSecrets(owner) === owner) {
      kept.push(owner);
    }
  }
  return { owners: kept, dropped: seen.size - kept.length };
}

/** The bytes a rule takes in `meta.json`. */
function ruleBytes(rule: UploadCodeownersRule): number {
  const text = JSON.stringify(rule, null, 2);
  return utf8ByteLength(text) + RULE_INDENT_BYTES * text.split("\n").length + RULE_SEPARATOR_BYTES;
}

/**
 * The section for a CODEOWNERS text. The file is read from its end, and the first line that cannot be sent, or rule that
 * would pass a limit, is cut with every line before it: the last matching line wins, so the rules in force are the last
 * ones. A path whose rule was cut then has no owner here, never the owner of a rule that a later line overrules. For the
 * same reason a rule whose owners cannot be sent stays, with none. No comment and no e-mail address that stands as an
 * owner or a pattern is in the result; the first word of any other line is, since that is what a pattern is.
 */
export function buildUploadCodeowners(text: string): UploadCodeowners {
  const lines = parseCodeowners(text);
  const rules: UploadCodeownersRule[] = [];
  let droppedRules = 0;
  let droppedLines = 0;
  let droppedOwners = 0;
  let bytes = FRAME_BYTES;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as CodeownersRule;
    if (!isUsable(line)) {
      droppedLines = 1;
      droppedRules = i;
      break;
    }
    const { owners, dropped } = usableOwners(line.owners);
    const rule = { pattern: line.pattern, owners };
    bytes += ruleBytes(rule);
    if (rules.length === UPLOAD_CODEOWNERS_MAX_RULES || bytes > UPLOAD_CODEOWNERS_MAX_BYTES) {
      droppedRules = i + 1;
      break;
    }
    rules.push(rule);
    droppedOwners += dropped;
  }
  return { rules: rules.reverse(), droppedRules, droppedLines, droppedOwners };
}
