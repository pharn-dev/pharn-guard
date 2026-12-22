import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { messageCodes } from "./codeTable.js";
import { actionNames, CONSTANT_LEVELS, documentedLevels, signalIds, surface } from "./contract-names.js";
import { breaks, parseShape, readSchemas, type Schema, type Schemas, shapeLine, shapeOf } from "./contract-shape.js";
import { validateReport, validateReportV1 } from "./schema.js";

// The 1.0 contract (CORE-482, docs/RELEASING.md "The 1.0 contract").
// 1. What every released version wrote, copied from its tag, still validates against today's schemas; a difference is
//    listed below by name with its reason.
// 2. No frozen name is gone and no schema changed in a way the contract refuses, against the committed records in
//    fixtures/release/. The records are only read here: when a test fails, the change is wrong, not the record.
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
const isMeta = ({ file }: Released) => file.endsWith("/bundle-meta.json");
const parsed = ({ file }: Released) => JSON.parse(read(`${RELEASED}/${file}`)) as Record<string, unknown>;

/** Releases of CHANGELOG.md, newest first, as tags. */
const releases = () => [...read("CHANGELOG.md").matchAll(/^## \[(\d+\.\d+\.\d+)\] - /gm)].map((m) => `v${m[1]}`);

/** The releases that wrote Report v1, which report.v2.json refuses, and the only paths where it does. */
const REPORT_V1 = {
  tags: ["v0.1.0"],
  refusedAt: ["/schemaVersion"],
  reason: 'Report v1 has the string "1" as schemaVersion and v2 the number 2; every other v1 field is valid in v2',
};
/** The releases with no upload bundle: the upload came in v0.4.0. */
const NO_BUNDLE = ["v0.1.0", "v0.2.0", "v0.3.0"];

const validateMeta = new Ajv2020({ strict: true, allErrors: true, validateFormats: false }).compile(
  JSON.parse(read("schema/upload-meta.v1.json")),
);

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
    const bundled = new Set(rows.filter(isMeta).flatMap((row) => row.tags));
    expect([...stored].filter((tag) => !bundled.has(tag)).sort(), "the releases with no upload bundle").toEqual(
      NO_BUNDLE,
    );
  });

  it("validates against today's schemas, or differs only as listed", () => {
    for (const row of manifest()) {
      const document = parsed(row);
      if (isMeta(row)) {
        expect(validateMeta(document), `${row.file}: ${JSON.stringify(validateMeta.errors)}`).toBe(true);
      } else if (row.tags.some((tag) => REPORT_V1.tags.includes(tag))) {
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
    const levels = documentedLevels();
    const ids = [...signalIds(), ...surface().flatMap((line) => (line.startsWith("rule ") ? [line.slice(5)] : []))];
    expect(missing(ids, [...levels.keys()]), "ids with no default level in docs/RELEASING.md").toEqual([]);
    for (const [id, level] of Object.entries(CONSTANT_LEVELS)) expect(levels.get(id), id).toBe(level);
  });

  it("still has every recorded path of every schema, as it was", () => {
    expect(breaks(parseShape(read(SCHEMAS)), shapeOf(readSchemas()))).toEqual([]);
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
const META = "upload-meta.v1.json";

describe("tests of the test: a change the contract refuses is found", () => {
  const refused: [string, (schemas: Schemas) => void, string][] = [
    ["an optional field removed", (s) => delete at(s, V2, "properties").swapCheck, "report.v2 $.swapCheck: removed"],
    [
      "a field renamed",
      (s) => {
        const properties = at(s, META, "properties");
        properties.head = properties.headSha as Schema;
        delete properties.headSha;
        s[META] = { ...s[META], required: list(at(s, META), "required").map((n) => (n === "headSha" ? "head" : n)) };
      },
      "upload-meta.v1 $.headSha: removed",
    ],
    [
      "a field retyped",
      (s) => void set(at(s, META, "properties", "createdAt"), "type", "integer"),
      'upload-meta.v1 $.createdAt: type was "string" and is "integer"',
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
      'report.v2 $.verdict: a list of levels gained "error"',
    ],
    [
      "another version number",
      (s) => void set(at(s, META, "properties", "schemaVersion"), "const", 2),
      "upload-meta.v1 $.schemaVersion: const was 1 and is 2",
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
        void set(at(s, META, "properties"), "extra", {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        }),
    ],
    [
      "a value added to a list that can grow",
      (s) => void list(at(s, V2, "properties", "tool", "properties", "name"), "enum").push("pharn-next"),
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
