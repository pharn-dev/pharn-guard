import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messageCodes } from "./codeTable.js";
import { codeLevels } from "./contract-levels.js";
import { actionNames, documentedLevels, surface } from "./contract-names.js";
import {
  breaks,
  CAN_GROW,
  ID_WORDS,
  parseShape,
  readSchemas,
  type Schema,
  type Schemas,
  type ShapeEntry,
  shapeLine,
  shapeOf,
} from "./contract-shape.js";
import { validateReport, validateReportV1 } from "./schema.js";

// The 1.0 contract (CORE-482, docs/RELEASING.md "The 1.0 contract").
// 1. What every released version wrote, copied from its tag, still validates against today's schemas; a difference is
//    listed below by name with its reason.
// 2. No frozen name is gone and no schema changed in a way the contract refuses, against the committed records in
//    fixtures/release/. The records are only read here: when a test fails, the change is wrong, not the record, but for
//    the edits docs/RELEASING.md allows until 1.0.
// 3. Tests of the test: the comparison fails for a field removed, renamed or retyped, and passes for an optional one.
// The CLI's part is packages/cli/test/contract-cli.test.ts.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8").replace(/\r\n/g, "\n");
const lines = (path: string) =>
  read(path)
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"));

const RELEASED = "fixtures/released-outputs";
interface Released {
  file: string;
  blob: string;
  tags: string[];
}
const manifest = (): Released[] =>
  lines(`${RELEASED}/manifest.txt`).map((row) => {
    const [file = "", blob = "", , tags = ""] = row.split("  ");
    return { file, blob, tags: tags.split(" ") };
  });
const isBundle = ({ file }: Released) => file.endsWith("/bundle-report.json");
const parsed = ({ file }: Released) => JSON.parse(read(`${RELEASED}/${file}`)) as Record<string, unknown>;

/** Releases of CHANGELOG.md, newest first, as tags. */
const releases = () => [...read("CHANGELOG.md").matchAll(/^## \[(\d+\.\d+\.\d+)\] - /gm)].map((m) => `v${m[1]}`);

/** The releases that wrote Report v1, which report.v2.json refuses, and the only paths where it does. */
const REPORT_V1 = {
  tags: ["v0.1.0"],
  refusedAt: ["/schemaVersion"],
  reason: 'Report v1 has the string "1" as schemaVersion and v2 the number 2; every other v1 field is valid in v2',
};
/** The releases with no uploaded report up to LAST_UPLOAD: the upload came in v0.4.0. */
const NO_BUNDLE = ["v0.1.0", "v0.2.0", "v0.3.0"];
/** The last release with the upload (CORE-1927 removed it): no later one has an uploaded report. */
const LAST_UPLOAD = "v0.18.0";

describe("what released versions wrote", () => {
  it("is stored for every release but the newest, byte for byte as in its tag", () => {
    const rows = manifest();
    const files = readdirSync(new URL(`${RELEASED}/`, ROOT), { recursive: true, encoding: "utf8" })
      .map((name) => name.split("\\").join("/"))
      .filter((name) => name.endsWith(".json"));
    expect(rows.map((row) => row.file).sort(), "manifest.txt lists every file once").toEqual(files.sort());
    for (const { file, blob, tags } of rows) {
      const bytes = readFileSync(new URL(`${RELEASED}/${file}`, ROOT));
      const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      expect(id, `${file} is not the file of the tag: restore it, never regenerate it`).toBe(blob);
      expect(file.split("/")[0], `${file} stands under its first tag`).toBe(tags[0]);
    }
    const stored = new Set(rows.flatMap((row) => row.tags));
    const [, ...older] = releases();
    expect(older.length).toBeGreaterThanOrEqual(18);
    // The newest release has no tag yet in its own release PR; the PR after the tag adds it (docs/RELEASING.md, step 5).
    expect(older.filter((tag) => !stored.has(tag))).toEqual([]);
    const bundled = new Set(rows.filter(isBundle).flatMap((row) => row.tags));
    const all = releases();
    const withoutUpload = all.slice(0, all.indexOf(LAST_UPLOAD));
    const lacking = [...stored].filter((tag) => !bundled.has(tag) && !withoutUpload.includes(tag)).sort();
    expect(lacking, "the releases with no uploaded report").toEqual(NO_BUNDLE);
    expect(withoutUpload.filter((tag) => bundled.has(tag))).toEqual([]);
  });

  it("validates against today's schemas, or differs only as listed", () => {
    for (const row of manifest()) {
      const document = parsed(row);
      if (row.tags.some((tag) => REPORT_V1.tags.includes(tag))) {
        expect(validateReportV1(document), `${row.file}: ${JSON.stringify(validateReportV1.errors)}`).toBe(true);
        expect(validateReport(document), `${row.file}: ${REPORT_V1.reason}`).toBe(false);
        const refused = new Set(validateReport.errors?.map((error) => error.instancePath));
        expect([...refused], row.file).toEqual(REPORT_V1.refusedAt);
      } else {
        expect(validateReport(document), `${row.file}: ${JSON.stringify(validateReport.errors)}`).toBe(true);
      }
    }
  });
});

const NAMES = "fixtures/release/contract-names.txt";
const SCHEMAS = "fixtures/release/contract-schemas.txt";
/** The recorded names, without the CLI's. */
const recordedNames = () => lines(NAMES).filter((line) => !/^(?:cli|exit) /.test(line));
const missing = (from: readonly string[], among: readonly string[]) => from.filter((line) => !among.includes(line));

/** True in a release PR and until the next user-visible change: nothing is listed under Unreleased. */
const releasing = () => !/^- /m.test(read("CHANGELOG.md").split(/^## \[/m)[1] ?? "");

describe("the frozen surface", () => {
  it("still has every recorded input, output, config key, code, id, level and result", () => {
    const names = recordedNames();
    expect(new Set(names).size, "no line stands twice").toBe(names.length);
    expect(missing(names, surface()), "frozen names that are gone or changed").toEqual([]);
    const codes = names.flatMap((line) => (line.startsWith("code ") ? [line.slice(5)] : []));
    expect(missing(lines("fixtures/release/codes.txt"), codes), "released codes that are not recorded").toEqual([]);
  });

  it("gives every id one default level in the contract's table, the one the code has", () => {
    expect(Object.fromEntries(documentedLevels()), "the table in docs/RELEASING.md").toEqual(codeLevels());
  });

  it("still has every recorded path of every schema, as it was", () => {
    expect(breaks(parseShape(read(SCHEMAS)), shapeOf(readSchemas()))).toEqual([]);
  });

  it("names the lists that can grow in the words of the contract, each by a recorded path", () => {
    const lists = [...parseShape(read(SCHEMAS))].flatMap(([key, { facts }]) =>
      ID_WORDS.some((word) => Object.hasOwn(facts, word)) ? [key] : [],
    );
    expect(missing(Object.values(CAN_GROW).flat(), lists), "paths of CAN_GROW that hold no list").toEqual([]);
    const sentence = /\*\*Lists that can grow:\*\* ([^.]+)\./.exec(read("docs/RELEASING.md").replace(/\s+/g, " "))?.[1];
    // Message codes and setup kinds have no path in CAN_GROW: their patterns take any name.
    expect(sentence?.split(/, | and /).sort()).toEqual(
      ["message codes", "setup kinds", ...Object.keys(CAN_GROW)].sort(),
    );
  });

  it("is recorded in full when a release is prepared", () => {
    const today = [...surface(), ...[...shapeOf(readSchemas())].map(([key, entry]) => shapeLine(key, entry))];
    const unrecorded = missing(today, [...recordedNames(), ...lines(SCHEMAS)]);
    // Between releases a new name or optional field may wait; the release PR adds its line.
    expect(releasing() ? unrecorded : [], `add these lines to ${NAMES} and ${SCHEMAS}`).toEqual([]);
  });
});

/** What the comparison says about one edit of today's schemas. */
function edited(edit: (schemas: Schemas) => void): string[] {
  const schemas = structuredClone(readSchemas());
  edit(schemas);
  return breaks(shapeOf(readSchemas()), shapeOf(schemas));
}
/** The schema object at a path of keys. */
const at = (schemas: Schemas, ...path: string[]): Schema =>
  path.reduce<Schema>((node, key) => {
    const next = node[key];
    if (typeof next !== "object" || next === null) throw new Error(`no ${path.join(".")}`);
    return next as Schema;
  }, schemas);
const set = (node: Schema, key: string, value: Schema[string]) => {
  node[key] = value;
};
const list = (node: Schema, key: string) => node[key] as string[];

const V2 = "report.v2.json";
const CONTRACT = "task-contract.v1.json";
const POLICY = "policy.v1.json";
/** The path of the signals in a part of Report v2, such as `spec`. */
const signals = (...part: string[]) => [
  V2,
  "properties",
  ...part.flatMap((name) => [name, "properties"]),
  "signals",
  "items",
];
const idOf = (schemas: Schemas, ...part: string[]) => at(schemas, ...signals(...part), "properties", "id");
/** The conditions of the task contract's signals: one per id, SC02 first. */
const conditions = (schemas: Schemas) => at(schemas, ...signals("spec")).allOf as Schema[];
const forId = (id: string) =>
  JSON.parse(`{ "if": { "properties": { "id": { "const": "${id}" } } }, "then": { "required": ["path"] } }`) as Schema;
const CONDITIONS_CHANGED = "report.v2 $.spec.signals[]: allOf changed, and not only for a new id";

describe("tests of the test: a change the contract refuses is found", () => {
  const refused: [string, (schemas: Schemas) => void, string][] = [
    ["an optional field removed", (s) => delete at(s, V2, "properties").swapCheck, "report.v2 $.swapCheck: removed"],
    [
      "a field renamed",
      (s) => {
        const meta = at(s, V2, "properties", "meta");
        const properties = meta.properties as Schema;
        properties.head = properties.headSha as Schema;
        delete properties.headSha;
        meta.required = list(meta, "required").map((n) => (n === "headSha" ? "head" : n));
      },
      "report.v2 $.meta.headSha: removed",
    ],
    [
      "a field retyped",
      (s) => void set(at(s, V2, "properties", "tool", "properties", "version"), "type", "integer"),
      'report.v2 $.tool.version: type was "string" and is "integer"',
    ],
    [
      "a new field that is required",
      (s) => {
        at(s, V2, "properties").score = { type: "integer" };
        list(at(s, V2), "required").push("score");
      },
      "report.v2 $.score: new and required",
    ],
    [
      "an optional field made required",
      (s) => void list(at(s, V2), "required").push("testIntegrity"),
      "report.v2 $.testIntegrity: optional became required",
    ],
    [
      "a required field made optional",
      (s) =>
        void set(
          at(s, V2),
          "required",
          list(at(s, V2), "required").filter((name) => name !== "verdict"),
        ),
      "report.v2 $.verdict: required became optional",
    ],
    [
      "a value removed from a list",
      (s) => void list(at(s, V2, "properties", "tool", "properties", "name"), "enum").shift(),
      'report.v2 $.tool.name: lost the value "pharn-ci"',
    ],
    [
      "a fourth verdict",
      (s) => void list(at(s, V2, "properties", "verdict"), "enum").push("error"),
      'report.v2 $.verdict: a closed list gained "error"',
    ],
    [
      "a fifth result of the swap check",
      (s) => void list(at(s, V2, "properties", "swapCheck", "properties", "result"), "enum").push("partial"),
      'report.v2 $.swapCheck.result: a closed list gained "partial"',
    ],
    [
      "a third way to declare the tests of a contract",
      (s) =>
        void list(at(s, CONTRACT, "$defs", "whole_contract", "properties", "tests_declared_by"), "enum").push("ci"),
      'task-contract.v1 $<oneOf 1>.tests_declared_by: a closed list gained "ci"',
    ],
    [
      "an id its pattern no longer takes",
      (s) => void set(idOf(s, "testIntegrity"), "pattern", "^TI(0[1-9]|1[0-6]|18)$"),
      "report.v2 $.testIntegrity.signals[].id: no longer takes TI17",
    ],
    [
      "an id its const no longer takes",
      (s) => void set(idOf(s, "spec", "fixTask"), "const", "SC04"),
      "report.v2 $.spec.fixTask.signals[].id: no longer takes SC03",
    ],
    [
      "an id removed from a list of ids",
      (s) => void list(idOf(s, "dependencies"), "enum").pop(),
      "report.v2 $.dependencies.signals[].id: no longer takes D05",
    ],
    [
      "the pattern of an id dropped",
      (s) => delete idOf(s, "testIntegrity").pattern,
      "report.v2 $.testIntegrity.signals[].id: takes more than ids",
    ],
    [
      "the pattern of an id left open at its end",
      (s) => void set(idOf(s, "testIntegrity"), "pattern", "^TI(0[1-9]|1[0-8])"),
      "report.v2 $.testIntegrity.signals[].id: takes more than ids",
    ],
    [
      "a pattern that holds no ids widened",
      (s) => void set(at(s, V2, "properties", "meta", "properties", "headSha"), "pattern", "^[0-9a-f]+$"),
      'report.v2 $.meta.headSha: pattern was "^([0-9a-f]{40}|[0-9a-f]{64})$" and is "^[0-9a-f]+$"',
    ],
    ["the condition of an id changed", (s) => void conditions(s).splice(0, 1, forId("SC02")), CONDITIONS_CHANGED],
    ["the condition of an id removed", (s) => void conditions(s).pop(), CONDITIONS_CHANGED],
    ["a second condition for an id that is not new", (s) => void conditions(s).push(forId("SC03")), CONDITIONS_CHANGED],
    [
      "a condition for a new id that also binds the others",
      (s) => void conditions(s).push({ ...forId("SC04"), else: { required: ["path"] } }),
      CONDITIONS_CHANGED,
    ],
    [
      "another version number",
      (s) => void set(at(s, POLICY, "properties", "version"), "const", 2),
      "policy.v1 $.version: const was 1 and is 2",
    ],
    [
      "a limit added",
      (s) => void set(at(s, V2, "$defs", "message", "properties", "text"), "maxLength", 100),
      "report.v2 $.messages[].text: maxLength was nothing and is 100",
    ],
    [
      "a field removed from a definition that is used by reference",
      (s) => delete at(s, V2, "$defs", "message", "properties").fix,
      "report.v2 $.messages[].fix: removed",
    ],
    [
      "a field removed from the v1 file that v2 refers to",
      (s) => delete at(s, "report.v1.json", "$defs", "agentSetupSummary", "properties").tools,
      "report.v2 $.agentSetup.summary.tools: removed",
    ],
  ];
  it.each(refused)("%s", (_name, edit, expected) => {
    expect(edited(edit)).toContain(expected);
  });

  it("a value added to any recorded list, unless it is one that can grow", () => {
    const gain = (key: string, { presence, facts }: ShapeEntry) =>
      breaks(
        new Map([[key, { presence, facts }]]),
        new Map([[key, { presence, facts: { ...facts, enum: [...(facts.enum as string[]), "new"] } }]]),
      );
    const open = new Set<string>(Object.values(CAN_GROW).flat());
    const lists = [...parseShape(read(SCHEMAS))].filter(([, { facts }]) => Array.isArray(facts.enum));
    expect(lists.length).toBeGreaterThan(90);
    for (const [key, entry] of lists) {
      expect(gain(key, entry), key).toEqual(open.has(key) ? [] : [`${key}: a closed list gained "new"`]);
    }
  });

  it("a constraint word the comparison does not know", () => {
    expect(() => edited((s) => void set(at(s, V2, "properties", "verdict"), "not", {}))).toThrow(
      'unknown schema keyword "not"',
    );
  });

  it("an input and a message code removed, and a changed default", () => {
    const yml = read("action.yml");
    expect(missing(actionNames(yml), actionNames(yml.replace("\n  threshold:\n", "\n  minimum:\n")))).toEqual([
      "input threshold -",
    ]);
    expect(missing(actionNames(yml), actionNames(yml.replace("default: pharn/accepted", "default: ok")))).toEqual([
      "input accept-label pharn/accepted",
    ]);
    const [gone, ...left] = messageCodes();
    expect(missing(messageCodes(), left)).toEqual([gone]);
  });
});

describe("tests of the test: a change the contract allows passes", () => {
  const allowed: [string, (schemas: Schemas) => void][] = [
    ["an optional field added", (s) => void set(at(s, V2, "properties"), "score", { type: "integer" })],
    [
      "an optional object added, with a required field of its own",
      (s) =>
        void set(at(s, POLICY, "properties"), "extra", {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        }),
    ],
    [
      "a value added to a list that can grow",
      (s) => void list(at(s, V2, "properties", "tool", "properties", "name"), "enum").push("pharn-next"),
    ],
    ["an id added to a pattern", (s) => void set(idOf(s, "testIntegrity"), "pattern", "^TI(0[1-9]|1[0-8])$")],
    [
      "an id added to a const, which becomes a list",
      (s) => {
        const id = idOf(s, "spec", "fixTask");
        delete id.const;
        id.enum = ["SC03", "SC04"];
      },
    ],
    [
      "an id added to a list, with a condition of its own",
      (s) => {
        list(idOf(s, "spec"), "enum").push("SC04");
        conditions(s).push(forId("SC04"));
      },
    ],
    ["a description changed", (s) => void set(at(s, V2, "properties", "verdict"), "description", "Other words.")],
    [
      "a field moved to a definition",
      (s) => {
        at(s, V2, "$defs").verdict = at(s, V2, "properties", "verdict");
        at(s, V2, "properties").verdict = { $ref: "#/$defs/verdict" };
      },
    ],
  ];
  it.each(allowed)("%s", (_name, edit) => {
    expect(edited(edit)).toEqual([]);
  });

  it("an input added", () => {
    const yml = read("action.yml");
    const more = yml.replace("\noutputs:\n", "\n  extra:\n    description: x\n\noutputs:\n");
    expect(actionNames(more)).toContain("input extra -");
    expect(missing(actionNames(yml), actionNames(more))).toEqual([]);
  });
});
