import { readJson } from "../testConfig/readJson.js";

/** One string script entry in a `package.json` `scripts` object, with its 1-based key line. */
export interface PackageScriptEntry {
  value: string;
  line: number;
}

/**
 * The `scripts` object of a `package.json` text: each script that is a string, and the 1-based line of each member key.
 * Both are `Map`s, so a key named `__proto__`, `constructor` or `toString` is stored and read like any other.
 * `entries` holds every string value across every top-level `scripts` object in source order, so a repeated key (which
 * `node --run` reads by its first value while `JSON.parse`, npm and pnpm take the last) is never hidden.
 */
export interface PackageScripts {
  /** The string values of the last `scripts` object, as `JSON.parse` keeps them. */
  values: Map<string, string>;
  /** The line of each key of the last `scripts` object; null when the scan did not find it. */
  lines: Map<string, number | null>;
  /** Every string value of each key across every top-level `scripts` object, in source order. */
  entries: Map<string, PackageScriptEntry[]>;
  /** The key set of each top-level `scripts` object, in source order. */
  scriptsObjects: Set<string>[];
  /** True when `scripts` appears more than once at top level, or any key repeats inside a `scripts` object. */
  hasDuplicates: boolean;
}

const isJsonSpace = (ch: string | undefined) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

interface ScannedScripts {
  lines: Map<string, number | null>;
  entries: Map<string, PackageScriptEntry[]>;
  scriptsObjects: Set<string>[];
  hasDuplicates: boolean;
}

/**
 * One linear scan of a well-formed `package.json` text: records the line of each key of the last top-level `scripts`
 * object, every string value and key line across every top-level `scripts` object, each `scripts` object's key set,
 * and whether `scripts` or any member key inside it was repeated. Keys and string values are decoded as JSON does.
 */
function scanPackageScripts(text: string): ScannedScripts {
  let lines = new Map<string, number | null>();
  const entries = new Map<string, PackageScriptEntry[]>();
  const scriptsObjects: Set<string>[] = [];
  let currentKeys: Set<string> | null = null;
  let scriptsKeyCount = 0;
  let hasDuplicates = false;
  const stack: string[] = [];
  let line = 1;
  let afterScriptsKey = false;
  /** The depth of the `scripts` object being read, or 0. */
  let scriptsDepth = 0;
  let pendingScriptKey: { name: string; line: number } | null = null;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "\n") {
      line++;
      i++;
    } else if (ch === '"') {
      const start = i;
      i++;
      while (i < text.length && text.charAt(i) !== '"') i += text.charAt(i) === "\\" ? 2 : 1;
      i++;
      let after = i;
      while (isJsonSpace(text.charAt(after))) after++;
      const isKey = text.charAt(after) === ":" && stack[stack.length - 1] === "{";
      if (isKey) {
        const name = JSON.parse(text.slice(start, i)) as string;
        if (stack.length === 1 && name === "scripts") {
          scriptsKeyCount++;
          if (scriptsKeyCount > 1) hasDuplicates = true;
          lines = new Map();
          afterScriptsKey = true;
          pendingScriptKey = null;
        } else if (scriptsDepth > 0 && stack.length === scriptsDepth) {
          lines.set(name, line);
          if (currentKeys !== null) {
            if (currentKeys.has(name)) hasDuplicates = true;
            currentKeys.add(name);
          }
          pendingScriptKey = { name, line };
          afterScriptsKey = false;
        } else {
          afterScriptsKey = false;
          pendingScriptKey = null;
        }
      } else {
        if (pendingScriptKey !== null && scriptsDepth > 0 && stack.length === scriptsDepth) {
          const value = JSON.parse(text.slice(start, i)) as string;
          const list = entries.get(pendingScriptKey.name);
          const item: PackageScriptEntry = { value, line: pendingScriptKey.line };
          if (list === undefined) entries.set(pendingScriptKey.name, [item]);
          else list.push(item);
        }
        afterScriptsKey = false;
        pendingScriptKey = null;
      }
    } else if (ch === "{" || ch === "[") {
      stack.push(ch);
      if (afterScriptsKey && ch === "{" && stack.length === 2) {
        scriptsDepth = 2;
        currentKeys = new Set<string>();
        scriptsObjects.push(currentKeys);
      }
      afterScriptsKey = false;
      pendingScriptKey = null;
      i++;
    } else if (ch === "}" || ch === "]") {
      if (stack.length === scriptsDepth) {
        scriptsDepth = 0;
        currentKeys = null;
      }
      pendingScriptKey = null;
      stack.pop();
      i++;
    } else {
      if (ch !== ":" && !isJsonSpace(ch)) {
        afterScriptsKey = false;
        pendingScriptKey = null;
      }
      i++;
    }
  }
  return { lines, entries, scriptsObjects, hasDuplicates };
}

/**
 * Reads the `scripts` of a `package.json` text with `readJson` (its size cap, depth check and BOM handling). A `scripts`
 * that is absent or not an object reads as empty in `values`/`lines`, while `entries` still holds any earlier top-level
 * `scripts` object's string values. Null when the text is not read (too large, too deep, not JSON, or not an object), so
 * the caller falls back to diff lines.
 */
export function readPackageScripts(text: string): PackageScripts | null {
  const read = readJson(text);
  if (!read.ok || read.root === null || read.root.type !== "object") return null;
  const values = new Map<string, string>();
  if (!read.root.entries.has("scripts")) {
    return { values, lines: new Map(), entries: new Map(), scriptsObjects: [], hasDuplicates: false };
  }
  const scanned = scanPackageScripts(text);
  const scripts = read.root.entries.get("scripts")?.value;
  const lines = new Map<string, number | null>();
  if (scripts !== undefined && scripts.type === "object") {
    for (const [key, entry] of scripts.entries) {
      if (entry.value.type === "string") values.set(key, entry.value.value);
      lines.set(key, scanned.lines.get(key) ?? null);
    }
  }
  return {
    values,
    lines,
    entries: scanned.entries,
    scriptsObjects: scanned.scriptsObjects,
    hasDuplicates: scanned.hasDuplicates,
  };
}
