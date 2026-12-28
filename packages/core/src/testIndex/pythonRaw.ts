import { fnv1a32Hex } from "./hash.js";
import { MAX_TEST_IMPORTS } from "./imports.js";
import {
  BadOutput,
  bad,
  checkArray,
  checkBool,
  checkInt,
  checkKeys,
  checkString,
  isObject,
  type Raw,
} from "./pythonRawChecks.js";
import { mapSourceEntry } from "./pythonSourceRaw.js";
import type { PythonSourceIndexResult } from "./pythonTypes.js";
import { MAX_SELF_COMPARISON_RECORDS, type SelfComparisonRecord } from "./selfComparison.js";
import { cutName, trimBodySpaces } from "./text.js";
import {
  MAX_TEST_BODY_CHARS,
  MAX_TEST_NAME_CHARS,
  PYTHON_MOCK_CALLEES,
  TEST_MODIFIER_ORDER,
  type TestAssertion,
  type TestBlock,
  type TestBlockKind,
  type TestIndexRefusalReason,
  type TestIndexResult,
  type TestModifier,
  type TestModuleMock,
} from "./types.js";

const BLOCK_KINDS: readonly string[] = ["describe", "test", "hook"];
const REFUSAL_REASONS: readonly string[] = ["syntax-error", "too-deep", "too-large", "parser-threw"];
const REFUSED_KEYS: readonly string[] = ["id", "parsed", "reason"];
const PARSED_KEYS: readonly string[] = ["id", "parsed", "normalized", "tests", "mocks"];
/** The keys a parsed entry may carry besides `PARSED_KEYS`, each only when it holds (`imports` CORE-104, `aliases` CORE-356, `selfComparisons` CORE-1245). */
const OPTIONAL_PARSED_KEYS: readonly string[] = ["imports", "aliases", "selfComparisons"];
const SELF_COMPARISON_KEYS: readonly string[] = ["line", "endLine", "key"];
const SELF_COMPARISON_KEY_HEX = /^[0-9a-f]{16}$/;
const BLOCK_KEYS: readonly string[] = [
  "kind",
  "name",
  "path",
  "line",
  "endLine",
  "modifiers",
  "bodyStart",
  "bodyEnd",
  "assertions",
];
/** The keys a block may carry besides `BLOCK_KEYS`, each only when it holds (CORE-53; `tableRows` CORE-413). */
const OPTIONAL_BLOCK_KEYS: readonly string[] = [
  "guarded",
  "emptyTable",
  "removedAt",
  "uncollected",
  "uncollectedAt",
  "moduleSkip",
  "tableRows",
];
const ASSERTION_KEYS: readonly string[] = ["chain", "line", "awaited", "inTryCatch", "afterEarlyReturn"];
/** The key an assertion may carry besides `ASSERTION_KEYS`, only when it holds: `underFalseIf`, exactly `true`. */
const OPTIONAL_ASSERTION_KEYS: readonly string[] = ["underFalseIf"];
const MOCK_KEYS: readonly string[] = ["callee", "specifier", "line"];

type SwitchOffFields = Pick<
  TestBlock,
  "guarded" | "emptyTable" | "removedAt" | "uncollected" | "uncollectedAt" | "moduleSkip" | "tableRows"
>;

/** The optional switch-off fields of a raw block, checked, only those it carries. */
function switchOffFields(raw: Raw, where: string): SwitchOffFields {
  const fields: SwitchOffFields = {};
  if (Object.hasOwn(raw, "guarded")) {
    if (checkString(raw.guarded, where, "block guarded") !== "if") return bad(where, "block guarded is unknown");
    fields.guarded = "if";
  }
  if (Object.hasOwn(raw, "emptyTable")) {
    if (raw.emptyTable !== true) return bad(where, "block emptyTable is not true");
    fields.emptyTable = true;
  }
  if (Object.hasOwn(raw, "removedAt")) fields.removedAt = checkInt(raw.removedAt, where, "block removedAt", 1);
  if (Object.hasOwn(raw, "uncollected") || Object.hasOwn(raw, "uncollectedAt")) {
    if (raw.uncollected !== "off" && raw.uncollected !== "maybe") return bad(where, "block uncollected is unknown");
    fields.uncollected = raw.uncollected;
    fields.uncollectedAt = checkInt(raw.uncollectedAt, where, "block uncollectedAt", 1);
  }
  if (Object.hasOwn(raw, "moduleSkip")) fields.moduleSkip = checkInt(raw.moduleSkip, where, "block moduleSkip", 1);
  if (Object.hasOwn(raw, "tableRows")) fields.tableRows = checkInt(raw.tableRows, where, "block tableRows", 1);
  return fields;
}

function mapAssertion(value: unknown, where: string): TestAssertion {
  const raw = checkKeys(value, ASSERTION_KEYS, where, "an assertion", OPTIONAL_ASSERTION_KEYS);
  if (Object.hasOwn(raw, "underFalseIf") && raw.underFalseIf !== true) {
    return bad(where, "assertion underFalseIf is not true");
  }
  return {
    ...(Object.hasOwn(raw, "underFalseIf") ? { underFalseIf: true as const } : {}),
    chain: checkString(raw.chain, where, "assertion chain"),
    line: checkInt(raw.line, where, "assertion line", 1),
    awaited: checkBool(raw.awaited, where, "assertion awaited"),
    inTryCatch: checkBool(raw.inTryCatch, where, "assertion inTryCatch"),
    afterEarlyReturn: checkBool(raw.afterEarlyReturn, where, "assertion afterEarlyReturn"),
  };
}

function mapBlock(value: unknown, normalized: string, where: string): TestBlock {
  const raw = checkKeys(value, BLOCK_KEYS, where, "a block", OPTIONAL_BLOCK_KEYS);
  const kind = checkString(raw.kind, where, "block kind");
  if (!BLOCK_KINDS.includes(kind)) return bad(where, "block kind is unknown");
  const name = checkString(raw.name, where, "block name");
  const path = checkArray(raw.path, where, "block path").map((entry) =>
    cutName(checkString(entry, where, "path entry")),
  );
  const line = checkInt(raw.line, where, "block line", 1);
  const endLine = checkInt(raw.endLine, where, "block endLine", line);
  const modifiers = new Set<string>();
  for (const modifier of checkArray(raw.modifiers, where, "block modifiers")) {
    const text = checkString(modifier, where, "block modifier");
    if (!TEST_MODIFIER_ORDER.includes(text as TestModifier)) return bad(where, "block modifier is unknown");
    modifiers.add(text);
  }
  const bodyStart = checkInt(raw.bodyStart, where, "block bodyStart", 0);
  const bodyEnd = checkInt(raw.bodyEnd, where, "block bodyEnd", bodyStart);
  if (bodyEnd > normalized.length) return bad(where, "block bodyEnd is past the normalized text");
  const assertions = checkArray(raw.assertions, where, "block assertions").map((a) => mapAssertion(a, where));
  const body = trimBodySpaces(normalized.slice(bodyStart, bodyEnd));
  return {
    kind: kind as TestBlockKind,
    name: cutName(name),
    nameDynamic: false,
    path,
    line,
    endLine,
    modifiers: TEST_MODIFIER_ORDER.filter((m) => modifiers.has(m)),
    body: body.length > MAX_TEST_BODY_CHARS ? body.slice(0, MAX_TEST_BODY_CHARS) : body,
    bodyHash: fnv1a32Hex(body),
    assertionCount: assertions.length,
    assertions,
    guards: [],
    ...switchOffFields(raw, where),
  };
}

function mapMock(value: unknown, where: string): TestModuleMock {
  const raw = checkKeys(value, MOCK_KEYS, where, "a mock");
  const callee = checkString(raw.callee, where, "mock callee");
  if (!(PYTHON_MOCK_CALLEES as readonly string[]).includes(callee)) return bad(where, "mock callee is unknown");
  const specifier = raw.specifier === null ? null : checkString(raw.specifier, where, "mock specifier");
  return { callee: callee as TestModuleMock["callee"], specifier, line: checkInt(raw.line, where, "mock line", 1) };
}

/** The optional module names of a parsed entry, checked: at most `MAX_TEST_IMPORTS` non-empty strings of at most 500. */
function mapImports(raw: Raw, where: string): string[] | undefined {
  if (!Object.hasOwn(raw, "imports")) return undefined;
  const list = checkArray(raw.imports, where, "imports");
  if (list.length > MAX_TEST_IMPORTS) return bad(where, `imports is longer than ${MAX_TEST_IMPORTS}`);
  return list.map((name) => {
    const text = checkString(name, where, "import");
    if (text === "") return bad(where, "import is empty");
    if (text.length > MAX_TEST_NAME_CHARS) return bad(where, `import is longer than ${MAX_TEST_NAME_CHARS}`);
    return text;
  });
}

type AliasPairs = [local: string, target: string][];

/**
 * The optional alias pairs of a parsed entry, checked: at most `MAX_TEST_IMPORTS` pairs, each an array of exactly two
 * non-empty strings of at most `MAX_TEST_NAME_CHARS`. The detail names the entry and the field, never the value.
 */
function mapAliases(raw: Raw, where: string): AliasPairs | undefined {
  if (!Object.hasOwn(raw, "aliases")) return undefined;
  const list = checkArray(raw.aliases, where, "aliases");
  if (list.length > MAX_TEST_IMPORTS) return bad(where, `aliases is longer than ${MAX_TEST_IMPORTS}`);
  return list.map((pair): [string, string] => {
    if (!Array.isArray(pair) || pair.length !== 2) return bad(where, "an alias is not a pair");
    const local = checkString(pair[0], where, "alias name");
    const target = checkString(pair[1], where, "alias target");
    if (local === "" || target === "") return bad(where, "an alias is empty");
    if (local.length > MAX_TEST_NAME_CHARS || target.length > MAX_TEST_NAME_CHARS) {
      return bad(where, `an alias is longer than ${MAX_TEST_NAME_CHARS}`);
    }
    return [local, target];
  });
}

/** The optional self-comparison records of a parsed entry, checked strictly: at most `MAX_SELF_COMPARISON_RECORDS`. */
function mapSelfComparisons(raw: Raw, where: string): SelfComparisonRecord[] | undefined {
  if (!Object.hasOwn(raw, "selfComparisons")) return undefined;
  const list = checkArray(raw.selfComparisons, where, "selfComparisons");
  if (list.length > MAX_SELF_COMPARISON_RECORDS) {
    return bad(where, `selfComparisons is longer than ${MAX_SELF_COMPARISON_RECORDS}`);
  }
  return list.map((entry): SelfComparisonRecord => {
    const item = checkKeys(entry, SELF_COMPARISON_KEYS, where, "a self-comparison");
    const line = checkInt(item.line, where, "self-comparison line", 1);
    const endLine = checkInt(item.endLine, where, "self-comparison endLine", line);
    const key = checkString(item.key, where, "self-comparison key");
    if (!SELF_COMPARISON_KEY_HEX.test(key)) return bad(where, "self-comparison key is invalid");
    return { line, endLine, key };
  });
}

function mapEntry(
  value: unknown,
  index: number,
): {
  result: TestIndexResult;
  imports: string[] | undefined;
  aliases: AliasPairs | undefined;
  selfComparisons: SelfComparisonRecord[] | undefined;
} {
  const where = `entry ${index}`;
  if (!isObject(value)) return bad(where, "is not an object");
  if (value.parsed === false) {
    const raw = checkKeys(value, REFUSED_KEYS, where, "a refused entry");
    if (raw.id !== index) return bad(where, "id is not its position");
    const reason = checkString(raw.reason, where, "refusal reason");
    if (!REFUSAL_REASONS.includes(reason)) return bad(where, "refusal reason is unknown");
    return {
      result: { parsed: false, reason: reason as TestIndexRefusalReason },
      imports: undefined,
      aliases: undefined,
      selfComparisons: undefined,
    };
  }
  const raw = checkKeys(value, PARSED_KEYS, where, "a parsed entry", OPTIONAL_PARSED_KEYS);
  if (raw.id !== index) return bad(where, "id is not its position");
  if (raw.parsed !== true) return bad(where, "parsed is not a boolean");
  const normalized = checkString(raw.normalized, where, "normalized");
  const tests = checkArray(raw.tests, where, "tests").map((block, i) =>
    mapBlock(block, normalized, `${where} test ${i}`),
  );
  const mocks = checkArray(raw.mocks, where, "mocks").map((mock, i) => mapMock(mock, `${where} mock ${i}`));
  return {
    result: { parsed: true, syntaxErrors: 0, tests, mocks },
    imports: mapImports(raw, where),
    aliases: mapAliases(raw, where),
    selfComparisons: mapSelfComparisons(raw, where),
  };
}

/**
 * Validates the interpreter's raw output strictly and maps it to one `TestIndexResult` per sent file. Anything that
 * breaks the format (non-JSON, a wrong type, an extra or missing key, an out-of-range number, an unknown enum value,
 * ids that are not 0..count-1 in order, an array over 524,288 entries) gives `bad-output` with a fixed one-line detail.
 * Only a format break is `bad-output`: an exception from the mapping itself (a bug of ours) escapes. `imports` holds,
 * at each entry's position, the module names a parsed file imports (the optional field), or undefined; `aliases` the
 * same for the top-level import bindings (`[local, target]` pairs).
 */
export function pythonIndexFromRaw(
  stdout: string,
  count: number,
  sources = 0,
):
  | {
      available: true;
      results: TestIndexResult[];
      imports: (string[] | undefined)[];
      aliases: (AliasPairs | undefined)[];
      selfComparisons: (SelfComparisonRecord[] | undefined)[];
      sources?: PythonSourceIndexResult[];
    }
  | { available: false; reason: "bad-output"; detail: string } {
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return { available: false, reason: "bad-output", detail: "the output is not valid JSON" };
    }
    const entries = checkArray(parsed, "output", "the top level");
    if (entries.length !== count + sources) {
      return bad("output", "the number of entries is not the number of files sent");
    }
    const mapped = entries.slice(0, count).map((entry, index) => mapEntry(entry, index));
    const mappedSources = sources > 0 ? entries.slice(count).map((entry, i) => mapSourceEntry(entry, count + i)) : [];
    return {
      available: true,
      results: mapped.map((entry) => entry.result),
      imports: mapped.map((entry) => entry.imports),
      aliases: mapped.map((entry) => entry.aliases),
      selfComparisons: mapped.map((entry) => entry.selfComparisons),
      ...(sources > 0 ? { sources: mappedSources } : {}),
    };
  } catch (error) {
    if (!(error instanceof BadOutput)) throw error;
    return { available: false, reason: "bad-output", detail: error.detail };
  }
}
