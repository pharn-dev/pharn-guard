import { parseExcludePattern } from "../config.js";
import { isInvisibleCodePoint } from "../injection/unicode.js";
import { collapseWhitespace, TEST_ID_MAX_UNITS } from "../junit/testId.js";
import { type JsonValue, parseSettingsJson } from "../policy/settings/json.js";
import { hasUnsafeChar } from "../text.js";
import {
  type ParsedTaskContract,
  TASK_CONTRACT_SCHEMA,
  type TaskContract,
  type TaskContractProblem,
  type TaskCriterion,
} from "./types.js";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_CRITERIA = 50;
const MAX_TEXT_UNITS = 500;
const MAX_CRITERION_TESTS = 50;
const MAX_UNASSIGNED_TESTS = 200;
const MAX_GLOBS = 100;
const MAX_GLOB_UNITS = 256;

/** The position of the first field that breaks a rule; thrown inside this module only. */
class Invalid {
  constructor(readonly at: string) {}
}

type ObjectValue = Extract<JsonValue, { type: "object" }>;

/**
 * True when the text holds a control, invisible or bidirectional character, whatever stands next to it: what
 * `hasUnsafeChar` finds, or a character signal PI01 names. A reviewer must see everything that is read.
 */
export function hasHiddenChar(text: string): boolean {
  if (hasUnsafeChar(text)) return true;
  for (const char of text) if (isInvisibleCodePoint(char.codePointAt(0) as number)) return true;
  return false;
}

function objectAt(value: JsonValue | undefined, at: string, keys: readonly string[]): ObjectValue {
  if (value?.type !== "object") throw new Invalid(at);
  // An unknown key is reported by its object's position: its name is the author's text.
  for (const key of value.members.keys()) if (!keys.includes(key)) throw new Invalid(at);
  return value;
}

const member = (object: ObjectValue, key: string): JsonValue | undefined => object.members.get(key)?.value;

function stringAt(value: JsonValue | undefined, at: string, accepts: (text: string) => boolean): string {
  if (value?.type !== "string" || !accepts(value.value) || hasHiddenChar(value.value)) throw new Invalid(at);
  return value.value;
}

const isId = (text: string): boolean => ID.test(text);
const isTestId = (text: string): boolean =>
  text !== "" && text.length <= TEST_ID_MAX_UNITS && collapseWhitespace(text) === text;

/** A glob exactly as `coverage.exclude` would keep it. The error quotes the pattern, so it is dropped. */
function isGlob(text: string): boolean {
  if (text === "" || text.length > MAX_GLOB_UNITS) return false;
  try {
    return parseExcludePattern(text) === text;
  } catch {
    return false;
  }
}

function listAt(
  value: JsonValue | undefined,
  at: string,
  limits: { min: number; max: number },
  accepts: (text: string) => boolean,
): string[] {
  if (value?.type !== "array" || value.items.length < limits.min || value.items.length > limits.max) {
    throw new Invalid(at);
  }
  const seen = new Set<string>();
  for (const [i, item] of value.items.entries()) {
    const text = stringAt(item, `${at}[${i}]`, accepts);
    if (seen.has(text)) throw new Invalid(`${at}[${i}]`);
    seen.add(text);
  }
  return [...seen];
}

function criteriaAt(value: JsonValue | undefined): TaskCriterion[] {
  if (value?.type !== "array" || value.items.length > MAX_CRITERIA) throw new Invalid("criteria");
  const ids = new Set<string>();
  return value.items.map((item, i) => {
    const at = `criteria[${i}]`;
    const object = objectAt(item, at, ["id", "text", "tests"]);
    const id = stringAt(member(object, "id"), `${at}.id`, isId);
    if (ids.has(id)) throw new Invalid(`${at}.id`);
    ids.add(id);
    const text = stringAt(member(object, "text"), `${at}.text`, (t) => t !== "" && t.length <= MAX_TEXT_UNITS);
    const tests = listAt(member(object, "tests"), `${at}.tests`, { min: 0, max: MAX_CRITERION_TESTS }, isTestId);
    return { id, text, tests };
  });
}

const WHOLE_KEYS = [
  "schema",
  "task",
  "criteria",
  "unassigned_tests",
  "tests_declared_by",
  "allowed_paths",
  "protected_paths",
];

function readDocument(root: JsonValue): ParsedTaskContract {
  const document = objectAt(root, "", WHOLE_KEYS);
  stringAt(member(document, "schema"), "schema", (text) => text === TASK_CONTRACT_SCHEMA);
  const whole = document.members.has("criteria");
  // Without criteria only a reference is valid: `schema` and `task`, and only `id` in `task`.
  if (!whole && document.members.size !== 2) throw new Invalid("criteria");
  const task = objectAt(member(document, "task"), "task", whole ? ["id", "sha256"] : ["id"]);
  const taskId = stringAt(member(task, "id"), "task.id", isId);
  if (!whole) return { ok: true, document: { form: "reference", taskId } };

  const contract: TaskContract = { taskId, criteria: criteriaAt(member(document, "criteria")) };
  const sha256 = member(task, "sha256");
  if (sha256 !== undefined) contract.taskSha256 = stringAt(sha256, "task.sha256", (text) => SHA256.test(text));
  const unassigned = member(document, "unassigned_tests");
  if (unassigned !== undefined) {
    contract.unassignedTests = listAt(unassigned, "unassigned_tests", { min: 0, max: MAX_UNASSIGNED_TESTS }, isTestId);
  }
  const declaredBy = member(document, "tests_declared_by");
  if (declaredBy !== undefined) {
    const by = stringAt(declaredBy, "tests_declared_by", (text) => text === "agent" || text === "person");
    contract.testsDeclaredBy = by as "agent" | "person";
  } else if (contract.criteria.some((criterion) => criterion.tests.length > 0)) {
    throw new Invalid("tests_declared_by");
  }
  const globs = { min: 1, max: MAX_GLOBS };
  const allowed = member(document, "allowed_paths");
  if (allowed !== undefined) contract.allowedPaths = listAt(allowed, "allowed_paths", globs, isGlob);
  const protectedPaths = member(document, "protected_paths");
  if (protectedPaths !== undefined) {
    contract.protectedPaths = listAt(protectedPaths, "protected_paths", globs, isGlob);
  }
  return { ok: true, document: { form: "whole", contract } };
}

/**
 * Reads the JSON text of a task contract: a whole contract or a reference that keeps every rule of
 * `schema/task-contract.v1.json` and the ones a schema cannot say, or the first problem. Read with the parser that
 * reports duplicate keys, since a person may read the first value and a parser take the last. Never throws.
 */
export function parseTaskContract(text: string): ParsedTaskContract {
  const refused = (problem: TaskContractProblem): ParsedTaskContract => ({ ok: false, problem });
  const parsed = parseSettingsJson(text, { jsonc: false });
  if (!parsed.ok) return refused({ reason: "not-json" });
  if (parsed.duplicates.length > 0) return refused({ reason: "duplicate-key" });
  try {
    return readDocument(parsed.value);
  } catch (err) {
    if (err instanceof Invalid) return refused({ reason: "invalid", at: err.at });
    throw err;
  }
}
