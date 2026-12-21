import { readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parseTaskContract } from "../src/spec/parse.js";
import { FIXTURES, fixture } from "./helpers.js";

// CORE-473 (L4.2): schema/task-contract.v1.json and the reader agree. Every valid fixture passes both; every invalid one is
// refused by the reader, at the position named here, and by the schema too unless a schema cannot say the rule.

const schema = JSON.parse(fixture("../schema/task-contract.v1.json"));
const validate = new Ajv2020({ strict: true, allErrors: true, validateFormats: false }).compile(schema);
const names = (dir: string) => readdirSync(new URL(`task-contract/${dir}/`, `file://${FIXTURES}`)).sort();

/** The first problem of each invalid document: a reason, or the position of an `invalid` one. */
const INVALID: Record<string, string> = {
  "array-document": "@",
  "criterion-empty-text": "@criteria[0].text",
  "criterion-without-tests": "@criteria[0].tests",
  "declared-by-other": "@tests_declared_by",
  "duplicate-criterion-id": "@criteria[1].id",
  "duplicate-key": "duplicate-key",
  "duplicate-test": "@criteria[0].tests[1]",
  "empty-path-list": "@allowed_paths",
  "glob-brackets": "@allowed_paths[0]",
  "glob-dot-slash": "@allowed_paths[0]",
  "glob-duplicate": "@allowed_paths[1]",
  "glob-parent": "@protected_paths[0]",
  "glob-space": "@allowed_paths[0]",
  "glob-trailing-slash": "@allowed_paths[0]",
  "no-task": "@task",
  "not-json": "not-json",
  "null-criteria": "@criteria",
  "reference-with-paths": "@criteria",
  "reference-with-sha256": "@task",
  "task-id-grammar": "@task.id",
  "task-id-number": "@task.id",
  "task-sha256-upper": "@task.sha256",
  "test-id-double-space": "@criteria[0].tests[0]",
  "test-id-newline": "@criteria[0].tests[0]",
  "tests-without-declared-by": "@tests_declared_by",
  "text-newline": "@criteria[0].text",
  "unknown-criterion-key": "@criteria[0]",
  "unknown-key": "@",
  "unknown-task-key": "@task",
  "wrong-schema": "@schema",
};
/** What the schema alone lets through, as its description says. */
const SCHEMA_CANNOT_SAY = ["duplicate-criterion-id", "duplicate-key", "test-id-newline", "text-newline"];

describe("schema/task-contract.v1.json", () => {
  it("names its version in the file name, the id and the schema field", () => {
    expect(schema.$id).toBe("https://pharn.dev/schemas/ci/task-contract.v1.json");
    expect(schema.$defs.schema.const).toBe("task-contract.v1");
  });

  it.each(names("valid"))("accepts %s, as the reader does", (name) => {
    const text = fixture(`task-contract/valid/${name}`);
    expect(validate(JSON.parse(text)), JSON.stringify(validate.errors)).toBe(true);
    const parsed = parseTaskContract(text);
    expect(parsed.ok && parsed.document.form).toBe(name === "reference.json" ? "reference" : "whole");
  });

  it("lists every invalid fixture", () => {
    expect(names("invalid")).toEqual(Object.keys(INVALID).map((name) => `${name}.json`));
  });

  it.each(Object.entries(INVALID))("the reader refuses %s at %s", (name, expected) => {
    const text = fixture(`task-contract/invalid/${name}.json`);
    const parsed = parseTaskContract(text);
    if (parsed.ok) throw new Error("accepted");
    const { problem } = parsed;
    expect(problem.reason === "invalid" ? `@${problem.at}` : problem.reason).toBe(expected);
    if (name !== "not-json") expect(validate(JSON.parse(text))).toBe(SCHEMA_CANNOT_SAY.includes(name));
  });
});
