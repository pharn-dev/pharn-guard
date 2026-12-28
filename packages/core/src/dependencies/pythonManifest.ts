import { normalizePypiName } from "./names.js";
import { isSpace, strip } from "./pythonText.js";
import { parseTomlDocument, type TomlTableValue, type TomlValue, valueAt } from "./toml.js";
import type { IndexOption, ManifestDependency, ParsedManifest, RequirementInclude, SourceKind } from "./types.js";
import { isAllowedRegistryUrl, isArchiveName, isPlainRegistryUrl, REGISTRY_HOSTS, requirementUrl } from "./urls.js";

const VCS = ["git", "hg", "svn", "bzr"];

const isNameChar = (c: string) =>
  (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "." || c === "_" || c === "-";

/**
 * The kind of a Python location, by its scheme, or null when the text has none a tool knows. The scheme is read as
 * Python's `urlsplit` and URL parsers read it: without the tabs and line ends in the text and the control characters
 * before it. `https:host/x`, with no `//`, has one too.
 */
function locationKind(text: string): "git" | "url" | "file" | null {
  let start = 0;
  while (start < text.length && text.charCodeAt(start) <= 0x20) start++;
  // A scheme is short: the characters dropped from it are looked for up to the first other one that cannot be in it.
  let scheme = "";
  let at = start;
  for (; at < text.length && scheme.length < 32; at++) {
    const c = text[at] as string;
    if (c === "\t" || c === "\r" || c === "\n") continue;
    if (!isNameChar(c) && c !== "+") break;
    scheme += c.toLowerCase();
  }
  if (text[at] !== ":") return null;
  if (VCS.some((vcs) => scheme.startsWith(`${vcs}+`))) return "git";
  if (scheme === "file") return "file";
  return ["http", "https", "ftp"].includes(scheme) || text.startsWith("://", at) ? "url" : null;
}

/** Where a Python direct reference points: a VCS location, a URL (allowed when plain and on a registry host) or a local file. */
function urlKind(url: string): { kind: SourceKind; allowedUrl?: boolean } {
  const kind = locationKind(url) ?? "file";
  return kind === "url" ? { kind, allowedUrl: isPlainRegistryUrl(url) } : { kind };
}

/** White space to uv (Rust's `char::is_whitespace`): `isSpace` without U+001C to U+001F. */
const isUvSpace = (c: number) => isSpace(c) && !(c >= 0x1c && c <= 0x1f);

/** Whether a path names an archive pip or uv installs: its last segment, with `.` and `..` resolved. */
function endsInArchive(path: string): boolean {
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") segments.pop();
    else if (part !== "" && part !== ".") segments.push(part);
  }
  return isArchiveName(segments.at(-1) ?? "");
}

/**
 * Whether a path names an archive, with a `[extra]` at its end cut off first (also one after a slash: `x.whl/[a]`), as a
 * whole or without the `#fragment` uv cuts off.
 */
function isArchive(path: string): boolean {
  const extras = path.endsWith("]") ? path.lastIndexOf("[") : -1;
  const file = extras > 0 ? strip(path.slice(0, extras)) : path;
  const fragment = file.indexOf("#");
  return endsInArchive(file) || (fragment !== -1 && endsInArchive(file.slice(0, fragment)));
}

/**
 * A location without its marker, as uv ends it: at white space that a `;`, a `#` or the end follows, or before a `;` or
 * `#` that white space follows, and never inside `[…]`. Any other `;` is part of the path.
 */
function uvLocation(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x5b) depth++;
    else if (c === 0x5d) depth = Math.max(0, depth - 1);
    if (depth > 0) continue;
    if (isUvSpace(c)) {
      let next = i + 1;
      while (next < text.length && isUvSpace(text.charCodeAt(next))) next++;
      if (next === text.length || text[next] === ";" || text[next] === "#") return text.slice(0, i);
      i = next - 1;
    } else if ((text[i + 1] === ";" || text[i + 1] === "#") && isUvSpace(text.charCodeAt(i + 2))) {
      return text.slice(0, i + 1);
    }
  }
  return text;
}

/**
 * What a requirement with no scheme and no `name @` is when a tool takes it for a path: a local archive, also a bare
 * `x-1.0.tar.gz`, where pip ends the path (at the first `;`) or where uv does; or a directory. Null for one with a name.
 */
function localPath(text: string): "archive" | "directory" | null {
  const semicolon = text.indexOf(";");
  const path = strip(semicolon === -1 ? text : text.slice(0, semicolon));
  if (isArchive(path) || isArchive(uvLocation(text))) return "archive";
  let at = 0;
  while (at < path.length && isNameChar(path[at] as string)) at++;
  return /^[./~\\]/.test(path) || path[at] === "/" || path[at] === "\\" ? "directory" : null;
}

/** The name a requirement starts with, and what follows it and its `[extras]`. The name is empty when there is none. */
function leadingName(text: string): { name: string; rest: string } {
  let at = 0;
  while (at < text.length && isNameChar(text[at] as string)) at++;
  let rest = strip(text.slice(at));
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    rest = close === -1 ? "" : strip(rest.slice(close + 1));
  }
  return { name: text.slice(0, at), rest };
}

/** A name and what follows an operator: versions, commas and blanks, up to digits that are a part of their own. */
const PLAIN_REQUIREMENT = /^([\w-][\w.-]*)[ \t]*((?:===?|[<>!~]=|[<>])[\w.*+!<>=~, \t-]*(?<=[.=<>~!])\d+)$/;
const MAX_PLAIN = 256;

/** A name pip accepts for a requirement. */
const VALID_NAME = /^[A-Za-z0-9](?:[\w.-]*\w)?$/;

/**
 * One PEP 508 requirement (or a requirements-file line): `name[extras] spec ; marker`, `name @ url`, a bare URL or VCS
 * location, or a local archive. A local directory (`.`, `./pkg`, `vendor/pkg`) is the project or a vendored package and
 * is not a dependency here (null), and so is text with no name.
 */
export function parseRequirement(text: string, line: number, section: string): ManifestDependency | null {
  const t = strip(text);
  if (t === "") return null;
  // The common case, a name and versions that end in digits: no location, no path and no archive.
  const plain = t.length <= MAX_PLAIN ? PLAIN_REQUIREMENT.exec(t) : null;
  if (plain !== null) {
    return { name: plain[1] as string, named: true, spec: plain[2] as string, section, line, kind: "registry" };
  }
  const location = locationKind(t);
  const { name, rest } = leadingName(t);
  const local = location === null && !(name !== "" && rest.startsWith("@")) ? localPath(t) : null;
  if (local === "directory") return null;
  if (location !== null || local === "archive") {
    const egg = t.indexOf("#egg=");
    const project = egg === -1 ? "" : strip(t.slice(egg + 5).split("&", 1)[0] as string);
    const url = requirementUrl(t);
    const kind = location === null ? { kind: "file" as const } : urlKind(url);
    return {
      name: project === "" ? t : project,
      named: project !== "",
      spec: t,
      section,
      line,
      kind: kind.kind,
      ...(kind.kind === "url" ? { allowedUrl: kind.allowedUrl === true, url } : {}),
    };
  }
  if (name === "") return null;
  const semicolon = rest.indexOf(";");
  const body = strip(semicolon === -1 ? rest : rest.slice(0, semicolon));
  if (rest.startsWith("@")) {
    const reference = strip(rest.slice(1));
    const url = requirementUrl(reference);
    const kind = urlKind(url);
    return {
      name,
      named: true,
      // All of it but the marker: uv takes white space in the middle for a part of the URL, so what follows it counts.
      spec: uvLocation(reference),
      section,
      line,
      kind: kind.kind,
      ...(kind.kind === "url" ? { allowedUrl: kind.allowedUrl === true, url } : {}),
    };
  }
  const spec = body.startsWith("(") && body.endsWith(")") ? strip(body.slice(1, -1)) : body;
  return { name, named: true, spec, section, line, kind: "registry" };
}

/**
 * The one form of an environment variable pip and uv fill in, in a requirements file: pip anywhere in a line outside a
 * comment, before it splits the options, uv in a path, a URL and the value of an option. Neither reads `$NAME`,
 * `%NAME%` or a lower-case name.
 */
const VARIABLE = /\$\{[A-Z0-9_]+\}/;

/** A line of which a variable decides what is installed, with no name that is sure. */
const variableLine = (text: string, line: number, section = "requirements"): ManifestDependency => ({
  name: text,
  named: false,
  spec: text,
  section,
  line,
  kind: "registry",
  variable: text,
});

/**
 * The dependency of a requirement in a requirements file. With an environment variable in it, the line does not say what
 * is installed (the run picks the value, and in CI a pull request author picks some of them, such as the branch name), so
 * there is always one, marked `variable`: under the name it starts with, when the variable cannot change that name.
 */
function fileRequirement(
  text: string,
  line: number,
  read: (text: string, line: number) => ManifestDependency | null,
): ManifestDependency | null {
  const dep = read(text, line);
  if (!VARIABLE.test(text)) return dep;
  const t = strip(text);
  const named = dep !== null && (dep.kind !== "registry" || t[dep.name.length] !== "$");
  return named ? { ...dep, variable: t } : variableLine(t, line);
}

/**
 * The value of an `-e` option. pip reads `git:`, `hg:`, `svn:` and `bzr:` as `git+git:` and so on; a text that is neither
 * a location nor a `name @ location` is a directory (null).
 */
function parseEditable(text: string, line: number): ManifestDependency | null {
  const dep = parseRequirement(text, line, "requirements");
  const t = strip(text).toLowerCase();
  if (dep !== null && VCS.some((vcs) => t.startsWith(`${vcs}:`))) {
    return {
      name: dep.name,
      named: dep.kind === "url" && dep.named,
      spec: strip(text),
      section: dep.section,
      line,
      kind: "git",
    };
  }
  return dep?.kind === "registry" ? null : dep;
}

/**
 * The dependency of a requirement string in a pyproject.toml. Build backends fill in fields there before they read it:
 * hatchling `{env:NAME}` and its other context fields, pdm-backend `${NAME}`. No requirement holds a `{` otherwise, so one
 * with it does not say what is installed, and is marked `variable` like a line of a requirements file; not where it is off
 * the registries as written (`x @ {root:uri}/x`).
 */
function projectRequirement(text: string, line: number, section: string): ManifestDependency | null {
  const dep = parseRequirement(text, line, section);
  if (!text.includes("{")) return dep;
  const t = strip(text);
  if (dep === null) return variableLine(t, line, section);
  if (dep.kind !== "registry" && dep.allowedUrl !== true) return dep;
  const named = dep.kind !== "registry" || !/[{$]/.test(t[dep.name.length] ?? "");
  return named ? { ...dep, variable: t } : variableLine(t, line, section);
}

/**
 * The pip versions whose requirements-file options differ, as bits: pip 20.3 to 23.0 (`--install-option` and
 * `--global-option`), 23.3 to 25.0 (`--global-option`, `-C`), 25.3 (`-C`) and 26.3 (`-C`, `--no-require-hashes`,
 * `--all-releases`, `--only-final`). Each set was read from that version's `req_file.build_parser()`.
 */
const PIP_20 = 1;
const PIP_23 = 2;
const PIP_25 = 4;
const PIP_26 = 8;
const PIP_VERSIONS = [PIP_20, PIP_23, PIP_25, PIP_26];
const EVERY_PIP = PIP_20 | PIP_23 | PIP_25 | PIP_26;

/** One option pip's requirements-file parser knows: its spellings, whether it takes a value, what D05 reads from it. */
interface PipOption {
  short: string[];
  long: string[];
  value: boolean;
  role: "index" | "editable" | "requirements" | "constraints" | "other";
  pip: number;
}

const pipOption = (
  names: string[],
  value: boolean,
  role: PipOption["role"] = "other",
  pip: number = EVERY_PIP,
): PipOption => ({
  short: names.filter((name) => !name.startsWith("--")),
  long: names.filter((name) => name.startsWith("--")),
  value,
  role,
  pip,
});

/** pip's `SUPPORTED_OPTIONS` and `SUPPORTED_OPTIONS_REQ` (pip/_internal/req/req_file.py), pip 20.3 to 26.3. */
const PIP_OPTIONS: readonly PipOption[] = [
  pipOption(["-i", "--index-url", "--pypi-url"], true, "index"),
  pipOption(["--extra-index-url"], true, "index"),
  pipOption(["--no-index"], false),
  pipOption(["-c", "--constraint"], true, "constraints"),
  pipOption(["-r", "--requirement"], true, "requirements"),
  pipOption(["-e", "--editable"], true, "editable"),
  pipOption(["-f", "--find-links"], true, "index"),
  pipOption(["--no-binary"], true),
  pipOption(["--only-binary"], true),
  pipOption(["--prefer-binary"], false),
  pipOption(["--require-hashes"], false),
  pipOption(["--no-require-hashes"], false, "other", PIP_26),
  pipOption(["--pre"], false),
  pipOption(["--all-releases"], true, "other", PIP_26),
  pipOption(["--only-final"], true, "other", PIP_26),
  pipOption(["--trusted-host"], true),
  pipOption(["--use-feature"], true),
  pipOption(["--install-option"], true, "other", PIP_20),
  pipOption(["--global-option"], true, "other", PIP_20 | PIP_23),
  pipOption(["--hash"], true),
  pipOption(["-C", "--config-settings"], true, "other", PIP_23 | PIP_25 | PIP_26),
];

/**
 * The option a long option name means, the way optparse resolves it (an exact name, else the one name it is a prefix
 * of), in any pip version: a name that one version reads as an index option is read as one. Null when no version
 * resolves it, or versions resolve it to different options.
 */
function longOption(name: string): PipOption | null {
  const found = new Set<PipOption>();
  for (const version of PIP_VERSIONS) {
    const options = PIP_OPTIONS.filter((option) => (option.pip & version) !== 0);
    const exact = options.find((option) => option.long.includes(name));
    if (exact !== undefined) {
      found.add(exact);
      continue;
    }
    const matches = options.flatMap((option) => option.long.filter((long) => long.startsWith(name)).map(() => option));
    if (matches.length === 1) found.add(matches[0] as PipOption);
  }
  return found.size === 1 ? ([...found][0] as PipOption) : null;
}

const shortOption = (letter: string): PipOption | null =>
  PIP_OPTIONS.find((option) => option.short.includes(`-${letter}`)) ?? null;

/**
 * The words of an option line as Python's `shlex.split` makes them (POSIX mode): split at white space, `'…'` literal,
 * `"…"` with `\"` and `\\` escapes, `\x` outside quotes. Null on an unclosed quote or a trailing `\`, which pip refuses.
 */
function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word: string[] = [];
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      if (inWord) words.push(word.join(""));
      word = [];
      inWord = false;
      continue;
    }
    inWord = true;
    if (c === "\\") {
      if (i + 1 >= text.length) return null;
      word.push(text[++i] as string);
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) return null;
      word.push(text.slice(i + 1, close));
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "\\" && (text[j + 1] === '"' || text[j + 1] === "\\")) j++;
        word.push(text[j] as string);
      }
      if (j >= text.length) return null;
      i = j;
    } else {
      word.push(c);
    }
  }
  if (inWord) words.push(word.join(""));
  return words;
}

/** What an include brings in: requirements to install (`-r`), or constraints on those installed for another reason (`-c`). */
type IncludeKind = NonNullable<IndexOption["include"]>;

/** What D05 reads from an option line: the values by role, and whether a variable stands anywhere else on it. */
interface OptionLine {
  indexes: string[];
  includes: Array<{ file: string; of: IncludeKind }>;
  editables: string[];
  variable: boolean;
}

/**
 * The index URLs, included files and editable requirements of an option line, read the way pip's optparse reads them:
 * several options on one line, a long option by its unique prefix, `--name=value` or `--name value`, a value attached to
 * a short option (`-ihttps://…`) or in the next word, `--` ending the options. Null when pip would refuse the line: an
 * option no pip version knows or one prefix of several options, a missing value, a value given to a flag, or a broken
 * quote.
 */
function optionLine(text: string): OptionLine | null {
  const words = shellWords(text);
  if (words === null) return null;
  const read: OptionLine = { indexes: [], includes: [], editables: [], variable: false };
  const take = (option: PipOption, value: string) => {
    // An empty index or find-links value is the directory of the file to pip, so it is judged like any other.
    if (option.role === "index") read.indexes.push(value);
    else if (option.role === "requirements" || option.role === "constraints") {
      read.includes.push({ file: value, of: option.role });
    } else if (option.role === "editable" && value !== "") read.editables.push(value);
    else if (VARIABLE.test(value)) read.variable = true;
  };
  for (let k = 0; k < words.length; k++) {
    const word = words[k] as string;
    if (word === "--") break;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const option = longOption(eq === -1 ? word : word.slice(0, eq));
      if (option === null) return null;
      if (!option.value) {
        if (eq !== -1) return null;
        continue;
      }
      if (eq !== -1) take(option, word.slice(eq + 1));
      else if (k + 1 < words.length) take(option, words[++k] as string);
      else return null;
    } else if (word.startsWith("-") && word.length > 1) {
      for (let c = 1; c < word.length; c++) {
        const option = shortOption(word[c] as string);
        if (option === null) return null;
        if (!option.value) continue;
        if (c + 1 < word.length) take(option, word.slice(c + 1));
        else if (k + 1 < words.length) take(option, words[++k] as string);
        else return null;
        break;
      }
    } else if (VARIABLE.test(word)) {
      // Any other word is a positional argument, which pip drops from an option line; a variable can make it an option.
      read.variable = true;
    }
  }
  return read;
}

/** The text with every `\` at its start and end cut off (Python's `str.strip("\\")`). */
function withoutBackslashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "\\") start++;
  while (end > start && text[end - 1] === "\\") end--;
  return text.slice(start, end);
}

/** One logical line of a requirements file, and the 1-based line of the file (as git counts them) it starts on. */
interface LogicalLine {
  text: string;
  line: number;
}

/** The characters that end a line to Python's `str.splitlines`, besides CR and LF, which end one to uv as well. */
const isPythonLineEnd = (c: number) =>
  c === 0x0b || c === 0x0c || (c >= 0x1c && c <= 0x1e) || c === 0x85 || c === 0x2028 || c === 0x2029;

/** The lines of a requirements file as pip splits them (`str.splitlines`). */
function physicalLines(text: string): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let start = 0;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 0x0a && c !== 0x0d && !isPythonLineEnd(c)) continue;
    lines.push({ text: text.slice(start, i), line });
    if (c === 0x0d && text.charCodeAt(i + 1) === 0x0a) i++;
    if (text.charCodeAt(i) === 0x0a) line++;
    start = i + 1;
  }
  if (start < text.length) lines.push({ text: text.slice(start), line });
  return lines;
}

/** The text before a comment: a `#` at the start, or after white space. */
function withoutComment(text: string): string {
  for (let at = text.indexOf("#"); at !== -1; at = text.indexOf("#", at + 1)) {
    if (at === 0 || isSpace(text.charCodeAt(at - 1))) return text.slice(0, at);
  }
  return text;
}

/**
 * The logical lines as pip makes them (`preprocess` in pip/_internal/req/req_file.py): a line that ends in `\` and is no
 * comment of its own is joined to the next with every `\` at either end cut off and nothing between, then the comment is
 * cut from the joined line. So a comment after a requirement that ends in `\` hides the next line from pip.
 */
function pipLines(text: string): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let parts: string[] = [];
  let start = 1;
  const finish = () => lines.push({ text: strip(withoutComment(parts.join(""))), line: start });
  for (const { text: raw, line } of physicalLines(text)) {
    const comment = strip(raw).startsWith("#");
    if (parts.length === 0) start = line;
    if (raw.endsWith("\\") && !comment) {
      parts.push(withoutBackslashes(raw));
      continue;
    }
    parts.push(comment ? "" : raw);
    finish();
    parts = [];
  }
  if (parts.length > 0) finish();
  return lines;
}

type RequirementsReading = Pick<ParsedManifest, "deps" | "indexes" | "refused"> & { includes: RequirementInclude[] };

/** Adds the URL of an index or find-links option to a reading. */
function readIndex(url: string, line: number, into: RequirementsReading): void {
  const allowed = isAllowedRegistryUrl(url, REGISTRY_HOSTS.pypi);
  into.indexes.push({ url, line, allowed, ...(VARIABLE.test(url) ? { variable: true as const } : {}) });
}

/**
 * Adds the file an `-r` or `-c` option names to a reading: one at a URL as a location to judge, since pip and uv download
 * it and install what it lists, one a variable names as a line that does not say what is installed, and a path as an
 * include to follow (requirementIncludes.ts).
 */
function readInclude(file: string, include: IncludeKind, line: number, into: RequirementsReading): void {
  const variable = VARIABLE.test(file);
  if (!variable && locationKind(file) !== "url") {
    if (file !== "") into.includes.push({ file, include, line });
    return;
  }
  const allowed = isAllowedRegistryUrl(file, REGISTRY_HOSTS.pypi);
  into.indexes.push({ url: file, line, allowed, include, ...(variable ? { variable: true as const } : {}) });
}

/** Adds a requirement, or the value of an `-e` option, to a reading. */
function readRequirement(text: string, line: number, into: RequirementsReading, editable = false): void {
  const dep = fileRequirement(
    text,
    line,
    editable ? parseEditable : (t, at) => parseRequirement(t, at, "requirements"),
  );
  if (dep !== null) into.deps.push(dep);
}

/**
 * Whether a line is certainly no requirement to pip: it is no location, no path and has no variable, and either it starts
 * with no valid name or what follows the name starts no version, marker or location.
 */
function isRefused(text: string): boolean {
  const t = strip(text);
  const plain = t.length <= MAX_PLAIN ? PLAIN_REQUIREMENT.exec(t) : null;
  if (plain !== null) return !VALID_NAME.test(plain[1] as string);
  if (locationKind(t) !== null || VARIABLE.test(t) || localPath(t) !== null) return false;
  const { name, rest } = leadingName(t);
  if (!VALID_NAME.test(name)) return true;
  return !/^(?:$|[;(@]|===?|[<>!~]=|[<>])/.test(rest);
}

/**
 * A requirements file as pip reads it: an option line, or a requirement with its own options, which start at a ` -`. With
 * `onlyIncludes` the requirements are passed over.
 */
function readAsPip(text: string, onlyIncludes = false): RequirementsReading | null {
  const into: RequirementsReading = { deps: [], indexes: [], includes: [] };
  for (const { text: t, line } of pipLines(text)) {
    if (t === "") continue;
    if (t.startsWith("-")) {
      const read = optionLine(t);
      if (read === null) return null;
      for (const url of read.indexes) readIndex(url, line, into);
      for (const { file, of } of read.includes) readInclude(file, of, line, into);
      if (onlyIncludes) continue;
      for (const editable of read.editables) readRequirement(editable, line, into, true);
      if (read.variable) into.deps.push(variableLine(t, line));
      continue;
    }
    if (onlyIncludes) continue;
    // pip refuses a hash set off by a tab, which uv accepts: it is cut off only when nothing else follows.
    const hashes = t.search(/[ \t]--hash/);
    const onlyHashes = hashes !== -1 && /^(?:[ \t]+--hash(?:=|[ \t]+)\w+:\w+)+$/.test(t.slice(hashes));
    const options = t.indexOf(" -");
    const end = onlyHashes && (options === -1 || hashes < options) ? hashes : options;
    const requirement = end === -1 ? t : t.slice(0, end);
    readRequirement(requirement, line, into);
    if (isRefused(requirement)) into.refused = true;
  }
  return into;
}

const isLineEnd = (c: number) => c === 0x0a || c === 0x0d;
const isBlank = (c: number) => c === 0x20 || c === 0x09;

/** The value of a uv option without its shell quotes and escapes (uv's `shquote::unquote`); as written when one is open. */
function uvUnquoted(text: string): string {
  if (!/['"\\]/.test(text)) return text;
  const out: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === quote) quote = null;
    else if (quote === null && (c === "'" || c === '"')) quote = c;
    else if (c === "\\" && quote !== "'") {
      const next = text[++i];
      if (next === undefined) return quote === null ? out.join("") : text;
      if (quote !== null && !/["\\`$]/.test(next)) out.push(c);
      out.push(next);
    } else out.push(c);
  }
  return quote === null ? out.join("") : text;
}

/**
 * A requirement without pip's own `-C` option and what follows it. To uv these are part of a URL or a path (`./x -C a.zip`
 * is one path), so they stay where they could change it: a character in them that has a meaning in a URL
 * (`#egg=x -C a&subdirectory=b`), a variable after a location, or the name of an archive at the end of a path.
 */
function withoutConfig(text: string): string {
  const at = text.indexOf(" -C ");
  if (at === -1 || /[/\\%&#?@]/.test(text.slice(at))) return text;
  const isUrl = locationKind(text) !== null || leadingName(strip(text)).rest.startsWith("@");
  const isPath = !isUrl && /^(?:\.|[^ \t]*[/\\])/.test(text);
  if ((isUrl || isPath) && VARIABLE.test(text.slice(at))) return text;
  return isPath && isArchive(uvLocation(text)) ? text : text.slice(0, at);
}

/**
 * A requirements file as uv reads it: a port of the statement reader of its uv-requirements-txt crate (`parse_entry`).
 * uv reads statements, not lines. `--no-index`, `--require-hashes` and the hashes of a requirement do not end their line,
 * a value may start on the next one, a `\` joins lines only between words, and a comment needs a blank before it only
 * inside a requirement. Where uv refuses the file it installs nothing from it; the reading then goes on after that line
 * (as pip joins it), so a version that accepts the line hides nothing. With `onlyIncludes` the requirements are passed
 * over.
 */
function readAsUv(text: string, onlyIncludes = false): RequirementsReading {
  const into: RequirementsReading = { deps: [], indexes: [], includes: [] };
  let at = 0;
  let line = 1;
  let counted = 0;

  const eat = (word: string): boolean => {
    if (!text.startsWith(word, at)) return false;
    at += word.length;
    return true;
  };
  const eatWhile = (accept: (c: number) => boolean) => {
    while (at < text.length && accept(text.charCodeAt(at))) at++;
  };
  /** Blanks and line ends with a `\` before them; whether there were any. */
  const eatBlanks = (): boolean => {
    const start = at;
    eatWhile(isBlank);
    while (eat("\\\n") || eat("\\\r\n") || eat("\\\r")) eatWhile(isBlank);
    return at > start;
  };
  /** Eats `=`, or white space that may hold line ends; false for anything else. */
  const eatSeparator = (): boolean => {
    if (eat("=")) return true;
    const start = at;
    eatWhile(isUvSpace);
    return at > start;
  };
  const value = (accept: (c: number) => boolean): string | null => {
    if (!eatSeparator()) return null;
    const start = at;
    eatWhile(accept);
    return strip(text.slice(start, at)) || null;
  };
  const inLine = (c: number) => !isLineEnd(c);
  const inValue = (c: number) => !isLineEnd(c) && c !== 0x23;
  /** The unquoted value of an option that takes the rest of its line, or null when it has none. */
  const lineValue = (): string | null => {
    const given = value(inValue);
    return given === null ? null : strip(uvUnquoted(given));
  };

  /** A requirement and its hashes, up to the next statement; false when uv refuses what follows it. */
  const requirement = (first: number, editable: boolean): boolean => {
    const start = at;
    let end: number;
    let hashes = false;
    for (;;) {
      eatWhile((c) => !isLineEnd(c) && !isBlank(c) && c !== 0x5c);
      end = at;
      if (at >= text.length || isLineEnd(text.charCodeAt(at))) break;
      if (!eatBlanks()) at++;
      else if (text.startsWith("--", at)) {
        hashes = true;
        break;
      } else if (text[at] === "#") {
        eatWhile(inLine);
        break;
      }
    }
    // uv takes no escaped line end inside a requirement; without it the text is the one pip reads.
    if (!onlyIncludes) {
      const written = text.slice(start, end).replace(/\\(?:\r\n|\r|\n)/g, "");
      const cut = withoutConfig(written);
      readRequirement(editable ? uvLocation(cut) : cut, first, into, editable);
    }
    if (!hashes) return true;
    if (!eat("--hash")) return false;
    do {
      if (value((c) => !isUvSpace(c)) === null) return false;
      eatBlanks();
    } while (eat("--hash"));
    return true;
  };

  /** An option name, with the end of the word after it. */
  const eatOption = (name: string): boolean => {
    const after = text.charCodeAt(at + name.length);
    const ends = Number.isNaN(after) || isUvSpace(after) || after === 0x3d || after === 0x23;
    return ends && eat(name);
  };

  /** One statement; false when uv refuses the file here. The order is uv's. */
  const statement = (first: number): boolean => {
    const constraints = eat("-c") || eat("--constraint");
    if (constraints || eat("-r") || eat("--requirement")) {
      const file = lineValue();
      if (file !== null) readInclude(file, constraints ? "constraints" : "requirements", first, into);
      return file !== null;
    }
    if (eat("-e") || eat("--editable")) return eatSeparator() && requirement(first, true);
    const links = eat("--find-links") || eat("-f");
    if (links || eat("-i") || eat("--index-url") || eat("--extra-index-url")) {
      const url = lineValue();
      // Quotes or a `\\` with nothing in them are no index URL, but the directory of the file to `--find-links`.
      if (url === null || (url === "" && !links)) return false;
      readIndex(url, first, into);
      return true;
    }
    if (eatOption("--no-index") || eat("--require-hashes")) return true;
    if (eat("--no-binary") || eat("--only-binary")) return lineValue() !== null;
    if (/[A-Za-z0-9./$]/.test(text[at] as string)) return requirement(first, false);
    if (["--prefer-binary", "--pre", "--trusted-host", "--use-feature"].some(eatOption)) {
      eatWhile(inValue);
      return true;
    }
    return false;
  };

  for (;;) {
    eatBlanks();
    while (at < text.length && (isLineEnd(text.charCodeAt(at)) || text[at] === "#")) {
      if (text[at] === "#") eatWhile(inLine);
      else at++;
      eatBlanks();
    }
    if (at >= text.length) return into;
    for (; counted < at; counted++) if (text.charCodeAt(counted) === 0x0a) line++;
    if (statement(line)) continue;
    do {
      eatWhile(inLine);
    } while (text[at - 1] === "\\" && (eat("\r\n") || eat("\r") || eat("\n")));
  }
}

/**
 * Python's text codecs whose names hold no digit (Python 3.9 to 3.13, and the Windows ones), lower case and without `-`,
 * `_` and `.`. Any other word is no codec to Python: pip then stops with an error, and uv reads the file as UTF-8.
 */
const WORD_CODECS =
  /^(?:arabic|charmap|chinese|cpgr|cpis|cyrillic(?:asian)?|greek|hebrew|korean|thai|latin|(?:us|cs)?ascii|us|csisolatin(?:arabic|cyrillic|greek|hebrew)|ebcdiccp(?:be|ca|ch|he|nl|us|wt)|euc(?:cn|jp|kr)|gbk|hkscs|hz(?:gb)?|idna|isoceltic|johab|mac(?:arabic|cent(?:ral)?euro(?:pe)?|croatian|cyrillic|farsi|greek|iceland|intosh|roman(?:ian)?|turkish)|xmac(?:japanese|korean|(?:simp|trad)chinese)|mskanji|palmos|punycode|(?:raw)?unicodeescape|ruscii|(?:cs)?shiftjis|sjis|uhc|ujis|undefined|unicode(?:big|little)unmarked|mbcs|ansi|dbcs|oem)$/;

/** The codecs that read ASCII text as UTF-8 does and that a file may declare out of habit. */
const ASCII_CODECS =
  /^(?:(?:us)?ascii|latin[19]?|l[19]|(?:iso)?8859\d{0,2}|(?:cp|windows)?125[0-8]|gb(?:k|2312|18030)|cp936|big5|euc(?:cn|jp|kr)|koi8[ru])$/;

/**
 * Python's text codecs that can read plain ASCII bytes as other text, or a part of them (a `+…-` run, an escape), with
 * their aliases in Python 3.13, spelled as `declaredCodec` gives them. pip decodes a whole file with the declared one.
 */
const ASCII_CHANGING_CODECS: ReadonlySet<string> = new Set(
  (
    "037 1026 1140 273 424 500 864 cp037 cp1026 cp1140 cp273 cp424 cp500 cp864 cp875 csibm037 csibm1026 csibm273 " +
    "csibm424 csibm500 csibm864 csiso2022jp csiso2022kr ebcdiccpbe ebcdiccpca ebcdiccpch ebcdiccphe ebcdiccpnl " +
    "ebcdiccpus ebcdiccpwt hz hzgb hzgb2312 ibm037 ibm039 ibm1026 ibm1140 ibm273 ibm424 ibm500 ibm864 idna iso2022jp " +
    "iso2022jp1 iso2022jp2 iso2022jp2004 iso2022jp3 iso2022jpext iso2022kr punycode rawunicodeescape shiftjis2004 " +
    "shiftjisx0213 sjis2004 sjisx0213 u16 u32 u7 undefined unicode11utf7 unicodebigunmarked unicodeescape " +
    "unicodelittleunmarked utf16 utf16be utf16le utf32 utf32be utf32le utf7"
  ).split(" "),
);

/** The name after a PEP 263 declaration in a line of a requirements file, lower case and without `-`, `_` and `.`. */
const codecOf = (line: string): string | undefined =>
  (line.startsWith("#") ? /coding[:=][ \t\r\f\v]*([-\w.]+)/.exec(line)?.[1] : undefined)
    ?.toLowerCase()
    .replace(/[-_.]/g, "");

/**
 * Whether a requirements file declares an encoding in which pip can read an include that the text does not show. Unlike
 * `declaresOtherEncoding` it passes one that only reads other bytes than ASCII its own way, so it can be asked of a file
 * no change touches.
 */
export function canHideIncludes(text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return false;
  const codec = text
    .split("\n", 2)
    .map(codecOf)
    .find((name) => name !== undefined);
  return codec !== undefined && ASCII_CHANGING_CODECS.has(codec);
}

/**
 * Whether pip reads the bytes of the text in an encoding that gives another text than UTF-8: a PEP 263 declaration in one
 * of the first two lines (as pip's bytes pattern finds it), unless the file starts with a byte order mark. An encoding
 * that keeps ASCII as it is gives the same text when the text is all ASCII. A word that names no codec
 * (`# pair-coding: Ann`) is no such declaration; one with a digit in it counts, as most codec names have one.
 */
function declaresOtherEncoding(text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return false;
  for (const line of text.split("\n", 2)) {
    const codec = codecOf(line);
    if (codec === undefined) continue;
    if (/^(?:utf8|utf8sig|u8|utf|cp65001)$/.test(codec)) return false;
    if (!/\d/.test(codec) && !WORD_CODECS.test(codec)) return false;
    if (!ASCII_CODECS.test(codec)) return true;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return true;
    return false;
  }
  return false;
}

/**
 * A requirements file: one requirement per logical line, `-e` editable requirements, the index options (`-i`,
 * `--index-url`, `--pypi-url`, `--extra-index-url`, `-f`, `--find-links`), each in every spelling pip accepts (see
 * `optionLine`), and the files `-r` and `-c` include. pip and uv end and join lines differently and nothing says which one
 * installs the file, so it is read both ways, and what only uv's reading holds is added to pip's under a `key` of its own.
 * Null when an option line is one pip would refuse, or the file declares an encoding in which pip reads another text, so
 * the file is named unread rather than judged on the lines around it. With `atBase`, a declared encoding is passed over:
 * the merge base only says what was there before, and a change that saves the file as UTF-8 must be able to pass.
 */
export function parseRequirements(text: string, atBase = false): ParsedManifest | null {
  if (!atBase && declaresOtherEncoding(text)) return null;
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const pip = readAsPip(body);
  if (pip === null) return null;
  const uv = readAsUv(body);
  // A registry dependency is judged by its name alone, so another spec is no other dependency.
  const identity = (dep: ManifestDependency) =>
    dep.kind === "registry" && dep.variable === undefined
      ? dep.name
      : `${dep.name}\u0000${dep.kind}\u0000${dep.spec}\u0000${dep.url ?? ""}\u0000${dep.variable ?? ""}`;
  const known = new Set(pip.deps.map(identity));
  const knownIndexes = new Set(pip.indexes.map(indexIdentity));
  const knownIncludes = new Set(pip.includes.map(includeIdentity));
  const deps = uv.deps.filter((dep) => !known.has(identity(dep)));
  return {
    ecosystem: "pypi",
    deps: [...pip.deps, ...deps.map((dep) => ({ ...dep, key: `${dep.name}\u0000uv` }))],
    indexes: [...pip.indexes, ...uv.indexes.filter((option) => !knownIndexes.has(indexIdentity(option)))],
    includes: [...pip.includes, ...uv.includes.filter((include) => !knownIncludes.has(includeIdentity(include)))],
    ...(pip.refused === undefined ? {} : { refused: pip.refused }),
  };
}

/** What tells two indexes of a manifest apart: the URL, and what it is of, an index or an included file of either kind. */
export const indexIdentity = (option: IndexOption) => `${option.include ?? "index"}:${option.url}`;

/**
 * The paths a requirements file includes, as pip and as uv read them, also where one of them refuses the file or it
 * declares another encoding: what a file that did not change includes is asked of it, not whether it is sound. An include
 * is an option, so a text in which no `-` follows a line's start, white space or a `\` has none.
 */
export function includesOf(text: string): RequirementInclude[] {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!/(?:^|[\s\\]|\p{Cc})-/u.test(body)) return [];
  return [...(readAsPip(body, true)?.includes ?? []), ...readAsUv(body, true).includes];
}

/**
 * The files the `[tool.setuptools.dynamic]` table of a pyproject.toml takes `dependencies` and
 * `optional-dependencies.<group>` from, relative to its directory; setuptools reads each as a list of requirements. None
 * for a text that names not both setuptools and `dynamic` and has no escape that could spell them, and null for any other
 * that is no TOML.
 */
export function setuptoolsIncludes(text: string): RequirementInclude[] | null {
  // A key may spell a letter with an escape, which TOML reads as the letter.
  if (!(text.includes("setuptools") && text.includes("dynamic")) && !/\\[uU]/.test(text)) return [];
  const doc = parseTomlDocument(text);
  if (doc === null) return null;
  const dynamic = tableAt(doc.root, ["tool", "setuptools", "dynamic"]);
  const groups = [...(tableAt(doc.root, ["tool", "setuptools", "dynamic", "optional-dependencies"])?.entries ?? [])];
  return [dynamic?.entries.get("dependencies"), ...groups.map(([, group]) => group)].flatMap((source) => {
    const file = source?.type === "table" ? source.entries.get("file") : undefined;
    const listed = file?.type === "array" ? file.items : file === undefined ? [] : [file];
    return listed.flatMap((item) =>
      item.type === "string" && item.value !== ""
        ? [{ file: item.value, include: "requirements" as const, line: item.line }]
        : [],
    );
  });
}

/** What tells two includes of a requirements file apart: the path as written, and which kind it is. */
export const includeIdentity = (include: RequirementInclude) => `${include.include}:${include.file}`;

/**
 * The requirement strings of a TOML array, each with its line; an item may be a table with the string under
 * `requirement`, as uv's `extra-build-dependencies` allows.
 */
function requirementStrings(value: TomlValue | undefined): Array<{ text: string; line: number }> {
  if (value === undefined || value.type !== "array") return [];
  return value.items.flatMap((item) => {
    const text = item.type === "table" ? item.entries.get("requirement") : item;
    return text?.type === "string" ? [{ text: text.value, line: text.line }] : [];
  });
}

/**
 * A poetry dependency (`name = "^1.0"`, or a table: `name = { version = …, git = … }`, the sub-table
 * `[….dependencies.name]` or dotted keys, which are one table in the document) or a uv source (`name = { git = … }`).
 * An array of tables (uv's multiple sources, poetry's multiple constraints) is one dependency per item, each at its own
 * line; the second and later items carry a `key` so the items of one name stay apart. An array with no table in it is
 * one dependency with no spec.
 */
function tableDependencies(name: string, value: TomlValue, section: string): ManifestDependency[] {
  if (value.type !== "array") {
    const dep = tableDependency(name, value, section);
    return dep === null ? [] : [dep];
  }
  if (!value.items.some((item) => item.type === "table")) {
    return [{ name, named: true, spec: "", section, line: value.line, kind: "registry" }];
  }
  return value.items.flatMap((item, i) => {
    const dep = item.type === "table" ? tableDependency(name, item, section) : null;
    if (dep === null) return [];
    return [i === 0 ? dep : { ...dep, key: `${name}\u0000${i}` }];
  });
}

/** The keys of a poetry dependency or a uv source that say what is taken from its git repository, URL or path. */
const SOURCE_KEYS = ["branch", "rev", "tag", "subdirectory"];

/** One poetry dependency or uv source that is a string or a table (see `tableDependencies`). */
function tableDependency(name: string, value: TomlValue, section: string): ManifestDependency | null {
  if (value.type === "string")
    return { name, named: true, spec: value.value, section, line: value.line, kind: "registry" };
  if (value.type !== "table") return null;
  const text = (key: string): string | null => {
    const entry = value.entries.get(key);
    return entry !== undefined && entry.type === "string" ? entry.value : null;
  };
  // Any of them decides what is installed (`rev = "refs/pull/1/head"`), so a change of one is a change of the source.
  const at = SOURCE_KEYS.flatMap((key) => {
    const entry = value.entries.get(key);
    return entry === undefined ? [] : [` ${key}=${entry.type === "string" ? entry.value : entry.type}`];
  }).join("");
  const git = text("git");
  if (git !== null) return { name, named: true, spec: `git:${git}${at}`, section, line: value.line, kind: "git" };
  const url = text("url");
  if (url !== null) {
    const kind = urlKind(url);
    return {
      name,
      named: true,
      spec: `url:${url}${at}`,
      section,
      line: value.line,
      kind: kind.kind,
      ...(kind.kind === "url" ? { allowedUrl: kind.allowedUrl === true, url } : {}),
    };
  }
  const path = text("path") ?? text("file");
  if (path !== null) {
    return isArchive(path)
      ? { name, named: true, spec: `path:${path}${at}`, section, line: value.line, kind: "file" }
      : null;
  }
  return { name, named: true, spec: text("version") ?? "", section, line: value.line, kind: "registry" };
}

/** The value at `path` when it is a table. */
function tableAt(root: TomlTableValue, path: readonly string[]): TomlTableValue | null {
  const value = valueAt(root, path);
  return value?.type === "table" ? value : null;
}

const UV_OVERRIDES = "tool.uv.override-dependencies";
const UV_CONSTRAINTS = "tool.uv.constraint-dependencies";
const UV_BUILD_CONSTRAINTS = "tool.uv.build-constraint-dependencies";
const UV_EXTRA_BUILD = "tool.uv.extra-build-dependencies";
const UV_PIP_EXTRA_BUILD = "tool.uv.pip.extra-build-dependencies";
const POETRY_BUILD_CONSTRAINTS = "tool.poetry.build-constraints";
const POETRY_PLUGINS = "tool.poetry.requires-plugins";

/**
 * The sections whose entries no lockfile lists as a package of their own, so D04 never asks for them: what is installed
 * and run at build time or into poetry itself, and uv's overrides and constraints, which may name a package the project
 * does not have. D05 judges them like every other section.
 */
export const UNLOCKED_PYTHON_SECTIONS: ReadonlySet<string> = new Set([
  "build-system.requires",
  UV_OVERRIDES,
  UV_CONSTRAINTS,
  UV_BUILD_CONSTRAINTS,
  UV_EXTRA_BUILD,
  UV_PIP_EXTRA_BUILD,
  POETRY_BUILD_CONSTRAINTS,
  POETRY_PLUGINS,
]);

/** Whether an entry of `section` only limits or replaces a package another one asks for, and installs none by itself. */
export function isPythonLimitSection(section: string): boolean {
  return (
    section === UV_OVERRIDES ||
    section === UV_CONSTRAINTS ||
    section === UV_BUILD_CONSTRAINTS ||
    section === POETRY_BUILD_CONSTRAINTS
  );
}

/**
 * The dependencies and package indexes of a pyproject.toml, read from the nested TOML document, so a table written as a
 * `[header]`, an inline table or dotted keys is the same table (a poetry dependency in its own sub-table
 * `[tool.poetry.dependencies.name]` is the inline table it equals). Dependencies: `[build-system] requires`,
 * `[project] dependencies`, `[project.optional-dependencies]`, `[dependency-groups]`, poetry's
 * `[tool.poetry.dependencies]`, `[tool.poetry.dev-dependencies]` and `[tool.poetry.group.<name>.dependencies]` (not
 * `python`), poetry's `[tool.poetry.requires-plugins]` and `[tool.poetry.build-constraints]`, uv's `[tool.uv.sources]`, and in `[tool.uv]` the
 * `dev-dependencies`, `override-dependencies`, `constraint-dependencies`, `build-constraint-dependencies` and
 * `extra-build-dependencies` (this one in `[tool.uv.pip]` too), in file order. Indexes: the `url` of each `[[tool.poetry.source]]` and
 * `[[tool.uv.index]]` (whatever their `priority`, `explicit` or `default`), and uv's `index-url`, `extra-index-url` and
 * `find-links` in `[tool.uv]` and `[tool.uv.pip]`. Null when the TOML cannot be read.
 */
export function parsePyproject(text: string): ParsedManifest | null {
  const doc = parseTomlDocument(text);
  if (doc === null) return null;
  const { root } = doc;
  const deps: ManifestDependency[] = [];
  const requirements = (value: TomlValue | undefined, section: string) => {
    for (const item of requirementStrings(value)) {
      const dep = projectRequirement(item.text, item.line, section);
      if (dep !== null) deps.push(dep);
    }
  };
  const dependencyTable = (path: readonly string[]) => {
    const table = tableAt(root, path);
    if (table === null) return;
    const section = path.join(".");
    for (const [name, value] of table.entries) {
      if (name === "python" && path[1] === "poetry") continue;
      deps.push(...tableDependencies(name, value, section));
    }
  };

  requirements(valueAt(root, ["build-system", "requires"]), "build-system.requires");
  requirements(valueAt(root, ["project", "dependencies"]), "project.dependencies");
  for (const path of [["project", "optional-dependencies"], ["dependency-groups"]]) {
    for (const [group, value] of tableAt(root, path)?.entries ?? []) requirements(value, `${path.join(".")}.${group}`);
  }
  dependencyTable(["tool", "poetry", "dependencies"]);
  dependencyTable(["tool", "poetry", "dev-dependencies"]);
  for (const group of tableAt(root, ["tool", "poetry", "group"])?.entries.keys() ?? []) {
    dependencyTable(["tool", "poetry", "group", group, "dependencies"]);
  }
  dependencyTable(["tool", "poetry", "requires-plugins"]);
  dependencyTable(["tool", "uv", "sources"]);
  const uv = tableAt(root, ["tool", "uv"]);
  requirements(uv?.entries.get("dev-dependencies"), "tool.uv.dev-dependencies");
  requirements(uv?.entries.get("override-dependencies"), UV_OVERRIDES);
  requirements(uv?.entries.get("constraint-dependencies"), UV_CONSTRAINTS);
  requirements(uv?.entries.get("build-constraint-dependencies"), UV_BUILD_CONSTRAINTS);
  for (const [path, section] of [
    [["tool", "uv", "extra-build-dependencies"], UV_EXTRA_BUILD],
    [["tool", "uv", "pip", "extra-build-dependencies"], UV_PIP_EXTRA_BUILD],
  ] as const) {
    for (const value of tableAt(root, path)?.entries.values() ?? []) requirements(value, section);
  }
  // One table of constraints per package whose build they limit.
  for (const value of tableAt(root, ["tool", "poetry", "build-constraints"])?.entries.values() ?? []) {
    if (value.type !== "table") continue;
    for (const [name, limit] of value.entries) deps.push(...tableDependencies(name, limit, POETRY_BUILD_CONSTRAINTS));
  }

  const indexes: IndexOption[] = [];
  const index = (value: TomlValue | undefined, table: string) => {
    if (value?.type !== "string") return;
    indexes.push({
      url: value.value,
      line: value.line,
      allowed: isAllowedRegistryUrl(value.value, REGISTRY_HOSTS.pypi),
      table,
    });
  };
  for (const path of [
    ["tool", "poetry", "source"],
    ["tool", "uv", "index"],
  ]) {
    const value = valueAt(root, path);
    const entries = value?.type === "array" ? value.items : value === undefined ? [] : [value];
    for (const entry of entries) if (entry.type === "table") index(entry.entries.get("url"), path.join("."));
  }
  for (const path of [
    ["tool", "uv"],
    ["tool", "uv", "pip"],
  ]) {
    const table = tableAt(root, path);
    if (table === null) continue;
    const prefix = path.join(".");
    index(table.entries.get("index-url"), `${prefix}.index-url`);
    for (const key of ["extra-index-url", "find-links"]) {
      const value = table.entries.get(key);
      for (const item of value?.type === "array" ? value.items : [value]) index(item, `${prefix}.${key}`);
    }
  }

  // Stable sorts: entries of one line keep the order they were read in.
  deps.sort((a, b) => a.line - b.line);
  indexes.sort((a, b) => a.line - b.line);
  return { ecosystem: "pypi", deps, indexes };
}

/** The normalized name of a Python dependency, for comparing a manifest with a lockfile. */
export function pythonKey(name: string): string {
  return normalizePypiName(name);
}
