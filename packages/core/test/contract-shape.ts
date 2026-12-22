import { readFileSync } from "node:fs";

// The shape of a JSON Schema as one line per path, and the comparison the 1.0 contract asks for (docs/RELEASING.md,
// "The 1.0 contract"): within a major version a schema only gains optional fields, and values in the lists that can grow.
// contract.test.ts compares the committed lines of fixtures/release/contract-schemas.txt with the schemas of today.

const ROOT = new URL("../../../", import.meta.url);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Schema = { [key: string]: Json };
/** The schemas by file name, so a `$ref` from one to another resolves inside the same set. */
export type Schemas = Record<string, Schema>;

/** The schemas the contract freezes: the report (with the v1 file it refers to), the upload and the documents read. */
export const CONTRACT_SCHEMAS = [
  "report.v1.json",
  "report.v2.json",
  "upload-meta.v1.json",
  "policy.v1.json",
  "fix-task.v1.json",
  "task-contract.v1.json",
] as const;

export function readSchemas(): Schemas {
  return Object.fromEntries(
    CONTRACT_SCHEMAS.map((name) => [name, JSON.parse(readFileSync(new URL(`schema/${name}`, ROOT), "utf8")) as Schema]),
  );
}

/** One path of a schema. `facts` holds every keyword that constrains the value there, except its children. */
export interface ShapeEntry {
  /** `root`, `required` or `optional` (a property), `item`, `values` (a map's values) or `branch` (oneOf, anyOf). */
  readonly presence: string;
  readonly facts: Readonly<Record<string, Json>>;
}
/** `<schema> <path>` to its entry, in schema order: a parent always comes before its children. */
export type Shape = Map<string, ShapeEntry>;

/** Keywords that say nothing about which documents are valid. */
const ANNOTATIONS = new Set(["$schema", "$defs", "title", "description"]);
/** Keywords kept whole: a change of any of them is a change of the contract. */
const PLAIN = new Set([
  "$id",
  "type",
  "enum",
  "const",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "uniqueItems",
  "dependentRequired",
]);
/** Conditions over other schemas, kept whole too, with their references resolved and their descriptions dropped. */
const CONDITIONS = new Set(["allOf", "if", "then", "contains", "propertyNames"]);
/** Keywords whose schemas get lines of their own. */
const CHILDREN = new Set(["properties", "required", "additionalProperties", "items", "oneOf", "anyOf"]);

const isObject = (value: Json | undefined): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Follows `$ref`s; returns the node and the schema file it now stands in. */
function resolve(schemas: Schemas, file: string, node: Schema, hops = 0): { file: string; node: Schema } {
  const ref = node.$ref;
  if (ref === undefined) return { file, node };
  if (typeof ref !== "string" || hops > 20) throw new Error(`${file}: cannot follow $ref ${JSON.stringify(ref)}`);
  const beside = Object.keys(node).filter((key) => key !== "$ref" && !ANNOTATIONS.has(key));
  if (beside.length > 0)
    throw new Error(`${file}: ${ref} has ${beside.join(", ")} beside it, which this does not read`);
  const [name, pointer] = ref.split("#") as [string, string | undefined];
  const target = name === "" ? file : name;
  let found: Json | undefined = schemas[target];
  for (const part of (pointer ?? "").split("/").slice(1)) found = isObject(found) ? found[part] : undefined;
  if (!isObject(found)) throw new Error(`${file}: ${ref} leads nowhere`);
  return resolve(schemas, target, found, hops + 1);
}

/** A schema as plain data: references resolved, descriptions dropped, keywords sorted. */
function condition(schemas: Schemas, from: string, value: Json, names = false): Json {
  if (Array.isArray(value)) return value.map((item) => condition(schemas, from, item));
  if (!isObject(value)) return value;
  const { file, node } = names ? { file: from, node: value } : resolve(schemas, from, value);
  const out: Schema = {};
  for (const key of Object.keys(node).sort()) {
    if (!names && ANNOTATIONS.has(key)) continue;
    out[key] = condition(schemas, file, node[key] as Json, !names && key === "properties");
  }
  return out;
}

export function shapeOf(schemas: Schemas): Shape {
  const shape: Shape = new Map();
  const walk = (from: string, value: Json, key: string, presence: string, depth: number): void => {
    if (depth > 40) throw new Error(`${key}: the schema refers to itself`);
    if (!isObject(value)) throw new Error(`${key}: ${JSON.stringify(value)} is not a schema this reads`);
    const { file, node } = resolve(schemas, from, value);
    const facts: Record<string, Json> = {};
    for (const word of Object.keys(node).sort()) {
      const content = node[word] as Json;
      if (ANNOTATIONS.has(word) || CHILDREN.has(word)) continue;
      if (PLAIN.has(word)) facts[word] = content;
      else if (CONDITIONS.has(word)) facts[word] = condition(schemas, file, content);
      // A new keyword must be classified above, or a constraint could be added with no test noticing.
      else throw new Error(`${key}: unknown schema keyword "${word}"`);
    }
    const properties = isObject(node.properties) ? node.properties : {};
    const required = (Array.isArray(node.required) ? node.required : []) as string[];
    const undeclared = required.filter((name) => !Object.hasOwn(properties, name));
    if (undeclared.length > 0) facts.requires = undeclared;
    if (node.additionalProperties === false) facts.closed = true;
    shape.set(key, { presence, facts });
    const child = (schema: Json, suffix: string, how: string) => walk(file, schema, `${key}${suffix}`, how, depth + 1);
    for (const [name, schema] of Object.entries(properties)) {
      child(schema, `.${name}`, required.includes(name) ? "required" : "optional");
    }
    if (isObject(node.additionalProperties)) child(node.additionalProperties, ".*", "values");
    if (node.items !== undefined) child(node.items, "[]", "item");
    for (const word of ["oneOf", "anyOf"] as const) {
      const branches = node[word];
      if (Array.isArray(branches)) branches.forEach((branch, i) => void child(branch, `<${word} ${i + 1}>`, "branch"));
    }
  };
  for (const file of Object.keys(schemas)) {
    walk(file, schemas[file] as Schema, `${file.replace(/\.json$/, "")} $`, "root", 0);
  }
  return shape;
}

/** One line of contract-schemas.txt: `<schema> <path> <presence> <facts as JSON>`. */
export const shapeLine = (key: string, { presence, facts }: ShapeEntry): string =>
  `${key} ${presence} ${JSON.stringify(facts)}`;

export function parseShape(text: string): Shape {
  const shape: Shape = new Map();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const found = /^(\S+ \$.*?) (root|required|optional|item|values|branch) (\{.*\})$/.exec(line);
    if (found === null) throw new Error(`not a line of the contract: ${line}`);
    const [, key, presence, facts] = found as unknown as [string, string, string, string];
    if (shape.has(key)) throw new Error(`listed twice: ${key}`);
    shape.set(key, { presence, facts: JSON.parse(facts) as Record<string, Json> });
  }
  return shape;
}

/**
 * The lists that can grow within a major version: the words of "Lists that can grow" in docs/RELEASING.md, and the paths
 * that hold such a list. A value gained at any other path is refused. Message codes and setup kinds stand in that
 * sentence and not here: their patterns take any name already.
 */
export const CAN_GROW = {
  ids: [
    "report.v2 $.messages[].rule",
    "report.v2 $.testIntegrity.signals[].id",
    "report.v2 $.policy.violations[].id",
    "report.v2 $.setupHealth.stale[].id",
    "report.v2 $.injection.signals[].id",
    "report.v2 $.dependencies.signals[].id",
    "report.v2 $.spec.signals[].id",
    "report.v2 $.spec.fixTask.signals[].id",
    "fix-task.v1 $<oneOf 2>.finding.signal",
  ],
  "fix kinds": [
    "report.v2 $.messages[].fix.kind",
    "report.v2 $.testIntegrity.signals[].fix.kind",
    "report.v2 $.policy.violations[].fix.kind",
    "report.v2 $.setupHealth.stale[].fix.kind",
    "report.v2 $.injection.signals[].fix.kind",
    "report.v2 $.dependencies.signals[].fix.kind",
    "report.v2 $.spec.signals[].fix.kind",
    "report.v2 $.spec.fixTask.signals[].fix.kind",
    "fix-task.v1 $<oneOf 2>.finding.kind",
  ],
  reasons: [
    "report.v2 $.dependencies.unread[].reason",
    "report.v2 $.swapCheck.reason",
    "report.v2 $.spec.reason",
    "report.v2 $.spec.testResults.reason",
    "report.v2 $.spec.scope.reason",
    "report.v2 $.spec.approval.reason",
    "report.v2 $.spec.fixTask.scope.reason",
  ],
  "swap check case outcomes": ["report.v2 $.swapCheck.cases[].outcome"],
  sources: [
    "report.v2 $.testIntegrity.source",
    "report.v2 $.policy.source",
    "report.v2 $.spec.source",
    "fix-task.v1 $<oneOf 1>.untrusted[].source",
    "fix-task.v1 $<oneOf 1>.incident.source",
    "fix-task.v1 $<oneOf 2>.untrusted[].source",
  ],
  "tool names": ["report.v2 $.tool.name", "upload-meta.v1 $.tool.name", "fix-task.v1 $<oneOf 2>.report.tool"],
  "agent tools": ["policy.v1 $.setup.expect[]"],
  "programming languages": [
    "report.v2 $.testIntegrity.languages[]",
    "report.v2 $.testIntegrity.changes.files[].language",
  ],
  "test runners": ["report.v2 $.swapCheck.runner"],
  "coverage formats": ["report.v1 $.diffCoverage<oneOf 2>.format", "report.v2 $.diffCoverage<oneOf 2>.format"],
  "package ecosystems": ["report.v2 $.dependencies.signals[].ecosystem", "policy.v1 $.dependencies.registries[]"],
  "run events": ["report.v2 $.meta.event", "upload-meta.v1 $.event"],
} satisfies Record<string, readonly string[]>;
const GROWS = new Set<string>(Object.values(CAN_GROW).flat());

const show = (value: Json | undefined): string => (value === undefined ? "nothing" : JSON.stringify(value));

/** The keywords that can list ids. A list of ids may move from one to another, such as from a const to an enum. */
export const ID_WORDS = ["pattern", "const", "enum"];
/** Every id there can be: one or two capital letters and two digits. */
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const IDS = ["", ...LETTERS].flatMap((first) =>
  LETTERS.flatMap((last) => Array.from({ length: 100 }, (_, n) => `${first}${last}${String(n).padStart(2, "0")}`)),
);

/** Which of `values` a path takes, by the keywords that can list ids. */
function taken({ facts }: ShapeEntry, values: readonly string[]): string[] {
  const pattern = typeof facts.pattern === "string" ? new RegExp(facts.pattern, "u") : null;
  return values.filter(
    (value) =>
      (pattern === null || pattern.test(value)) &&
      (facts.const === undefined || facts.const === value) &&
      (!Array.isArray(facts.enum) || facts.enum.includes(value)),
  );
}

/** A changed list of ids still takes every id it took before, and still refuses an id with something around it. */
function idBreaks(key: string, old: ShapeEntry, now: ShapeEntry): string[] {
  const before = taken(old, IDS);
  const kept = new Set(taken(now, before));
  const lost = before.filter((id) => !kept.has(id));
  const out = lost.length > 0 ? [`${key}: no longer takes ${lost.join(", ")}`] : [];
  const around = before.flatMap((id) => [`x${id}`, `${id}0`]);
  if (taken(now, around).length > 0) out.push(`${key}: takes more than ids`);
  return out;
}

/** True for the branch `{ if: <the id is X>, then }` of an allOf, when the list of ids beside it did not take X. */
function onlyForNewId(branch: Json, ids: ShapeEntry | undefined): boolean {
  if (ids === undefined || !isObject(branch)) return false;
  if (Object.keys(branch).some((word) => word !== "if" && word !== "then")) return false;
  const id = /^\{"properties":\{"id":\{"const":"(\w+)"\}\}\}$/.exec(show(branch.if))?.[1];
  return id !== undefined && taken(ids, [id]).length === 0;
}

/** The branches of one allOf that the other does not have. */
function branchesNotIn(other: Json | undefined, one: Json | undefined): Json[] {
  const known = Array.isArray(other) ? other.map(show) : [];
  return Array.isArray(one) ? one.filter((branch) => !known.includes(show(branch))) : [];
}

/** The path a path hangs from: `$.a[].b` from `$.a[]`. */
const parentOf = (key: string): string => key.replace(/(?:\.[^.[\]<>]+|\[\]|<\w+ \d+>)$/, "");

/** What of `before` a consumer or a document written against it could miss in `after`; empty when nothing. */
export function breaks(before: Shape, after: Shape): string[] {
  const out: string[] = [];
  for (const [key, old] of before) {
    const now = after.get(key);
    if (now === undefined) {
      out.push(`${key}: removed`);
      continue;
    }
    if (now.presence !== old.presence) out.push(`${key}: ${old.presence} became ${now.presence}`);
    const changed = [...new Set([...Object.keys(old.facts), ...Object.keys(now.facts)])].filter(
      (word) => JSON.stringify(old.facts[word]) !== JSON.stringify(now.facts[word]),
    );
    const listsIds = CAN_GROW.ids.includes(key) && changed.some((word) => ID_WORDS.includes(word));
    if (listsIds) out.push(...idBreaks(key, old, now));
    for (const word of changed) {
      if (listsIds && ID_WORDS.includes(word)) continue;
      const was = old.facts[word];
      const is = now.facts[word];
      if (word === "enum" && Array.isArray(was) && Array.isArray(is)) {
        const lost = was.filter((value) => !is.includes(value));
        const gained = is.filter((value) => !was.includes(value));
        if (lost.length > 0) out.push(`${key}: lost the value ${lost.map(show).join(", ")}`);
        if (gained.length > 0 && !GROWS.has(key)) {
          out.push(`${key}: a closed list gained ${gained.map(show).join(", ")}`);
        }
        continue;
      }
      if (word === "allOf") {
        const ids = before.get(`${key}.id`);
        if (branchesNotIn(is, was).length > 0 || !branchesNotIn(was, is).every((branch) => onlyForNewId(branch, ids))) {
          out.push(`${key}: allOf changed, and not only for a new id`);
        }
        continue;
      }
      out.push(`${key}: ${word} was ${show(was)} and is ${show(is)}`);
    }
  }
  for (const [key, now] of after) {
    // Below a path that is new itself anything may be required; below a known one only an optional property is new.
    if (before.has(key) || !before.has(parentOf(key)) || now.presence === "optional") continue;
    out.push(`${key}: new and ${now.presence}`);
  }
  return out;
}
