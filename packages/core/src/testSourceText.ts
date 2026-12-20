const CHUNK_UNITS = 8192;

/**
 * The text of a file's bytes, or null when the file is not text: it holds a 0x00 byte, or the bytes are not
 * well-formed UTF-8 (an overlong form, a surrogate U+D800 to U+DFFF, a code point past U+10FFFF, a truncated sequence
 * or a stray continuation byte). Otherwise the exact text: a byte order mark stays U+FEFF and CRLF stays CRLF.
 * Written by hand because core has no `TextDecoder`.
 */
export function decodeTestSourceText(bytes: Uint8Array): string | null {
  const units: number[] = [];
  const parts: string[] = [];
  const push = (unit: number) => {
    units.push(unit);
    if (units.length >= CHUNK_UNITS) {
      parts.push(String.fromCharCode(...units));
      units.length = 0;
    }
  };
  const continuation = (at: number): number => {
    const byte = bytes[at];
    return byte !== undefined && (byte & 0xc0) === 0x80 ? byte & 0x3f : -1;
  };
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i] as number;
    if (first === 0x00) return null;
    if (first < 0x80) {
      push(first);
      i += 1;
      continue;
    }
    let codePoint: number;
    let length: number;
    if (first >= 0xc2 && first <= 0xdf) {
      length = 2;
      codePoint = first & 0x1f;
    } else if (first >= 0xe0 && first <= 0xef) {
      length = 3;
      codePoint = first & 0x0f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      length = 4;
      codePoint = first & 0x07;
    } else {
      return null;
    }
    for (let k = 1; k < length; k++) {
      const next = continuation(i + k);
      if (next < 0) return null;
      codePoint = (codePoint << 6) | next;
    }
    if (length === 3 && (codePoint < 0x800 || (codePoint >= 0xd800 && codePoint <= 0xdfff))) return null;
    if (length === 4 && (codePoint < 0x10000 || codePoint > 0x10ffff)) return null;
    if (codePoint >= 0x10000) {
      const offset = codePoint - 0x10000;
      push(0xd800 + (offset >> 10));
      push(0xdc00 + (offset & 0x3ff));
    } else {
      push(codePoint);
    }
    i += length;
  }
  parts.push(String.fromCharCode(...units));
  return parts.join("");
}

/**
 * The text of a requirements file's bytes as far as its includes go, where `decodeTestSourceText` has none: pip and uv
 * read UTF-16 with a byte order mark (PowerShell writes it), and a path is plain ASCII whatever surrounds it. So UTF-16 is
 * decoded, and of a file that is neither that nor UTF-8 each byte past ASCII is U+FFFD. Null only for UTF-32, which pip
 * reads and this does not.
 */
export function decodeRequirementsText(bytes: Uint8Array): string | null {
  const [a, b, c, d] = bytes;
  const little = a === 0xff && b === 0xfe;
  if ((little && c === 0 && d === 0) || (a === 0 && b === 0 && c === 0xfe && d === 0xff)) return null;
  const wide = little || (a === 0xfe && b === 0xff);
  if (!wide) {
    const text = decodeTestSourceText(bytes);
    if (text !== null) return text;
  }
  const size = wide ? 2 : 1;
  const parts: string[] = [];
  for (let from = 0; from + size <= bytes.length; from += CHUNK_UNITS * size) {
    const units: number[] = [];
    for (let i = from; i + size <= Math.min(bytes.length, from + CHUNK_UNITS * size); i += size) {
      const first = bytes[i] as number;
      const second = bytes[i + 1] as number;
      if (wide) units.push(little ? first | (second << 8) : (first << 8) | second);
      else units.push(first < 0x80 ? first : 0xfffd);
    }
    parts.push(String.fromCharCode(...units));
  }
  return parts.join("");
}
