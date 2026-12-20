/**
 * Whether a code unit is white space to Python's `str.strip` and `\s`, which is also all of it to uv (Rust). JavaScript's
 * `trim` differs: it keeps U+001C to U+001F and U+0085, and cuts U+FEFF, which neither tool does.
 */
export const isSpace = (c: number) =>
  (c >= 0x09 && c <= 0x0d) ||
  (c >= 0x1c && c <= 0x20) ||
  c === 0x85 ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000;

/** The text without the white space (`isSpace`) at its start and end. */
export function strip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text.charCodeAt(start))) start++;
  while (end > start && isSpace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}
