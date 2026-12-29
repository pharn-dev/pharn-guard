// The pharn-guard skills against this repository's own schemas: every message code of the code table in docs/output.md
// is named in pharn-guard-explain's codes.md, on a heading or table row with its level, every fix kind of
// schema/report.v2.json is named in the references that explain the fix object, and every key path of the policy schema
// is named in pharn-guard-policy's keys.md. A new code, kind or key without its description in the skill fails here, so
// the code and the skill change in the same pull request. A skill is installed on its own, so it carries a copy of the
// policy schema, which has to be byte-identical to schema/policy.v1.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { missingCodes, missingKeys, policyKeyPaths, reportCodes } from "./lib/schema-drift.mjs";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel) => readFileSync(PLUGIN + rel, "utf8");
const readRepo = (rel) => readFileSync(REPO + rel, "utf8");

const REPORT_SCHEMA = "schema/report.v2.json";
const POLICY_SCHEMA = "schema/policy.v1.json";
const POLICY_SCHEMA_COPY = "skills/pharn-guard-policy/scripts/policy.v1.json";
const CODE_TABLE = "docs/output.md";

describe("pharn-guard skills against this repository's schemas and code table", () => {
  test("pharn-guard-policy's policy.v1.json is byte-identical to schema/policy.v1.json", () => {
    assert.ok(
      readFileSync(PLUGIN + POLICY_SCHEMA_COPY).equals(readFileSync(REPO + POLICY_SCHEMA)),
      `copy ${POLICY_SCHEMA} to plugins/pharn-guard/${POLICY_SCHEMA_COPY}`,
    );
  });

  test("pharn-guard-explain's codes.md names every message code of the code table", () => {
    const codes = reportCodes(readRepo(CODE_TABLE));
    assert.ok(codes.length >= 102, `only ${codes.length} codes read`);
    assert.deepEqual(missingCodes(read("skills/pharn-guard-explain/references/codes.md"), codes), []);
  });

  test("pharn-guard-explain names every code of the code table with its level, on a heading or a table row", () => {
    const lines = ["codes.md", "policy.md"].flatMap((f) => read(`skills/pharn-guard-explain/references/${f}`).split("\n"));
    const unnamed = [];
    for (const code of reportCodes(readRepo(CODE_TABLE))) {
      const token = new RegExp(`(?<![A-Za-z0-9_])${code}(?![A-Za-z0-9_])`, "g");
      const rows = lines.filter((l) => /^\s*(?:#{1,6}\s|\|)/.test(l) && l.search(token) !== -1);
      if (!rows.some((row) => /\b(?:block|error|warn|info)\b/i.test(row.replace(token, " ")))) unnamed.push(code);
    }
    assert.deepEqual(unnamed, [], "codes without a heading or table row that states a level");
  });

  test("pharn-guard-explain's report.md and pharn-guard-fix's kinds.md name every fix kind of the report schema", () => {
    const kinds = JSON.parse(readRepo(REPORT_SCHEMA)).$defs.fix.properties.kind.enum;
    assert.ok(kinds.length >= 8, `only ${kinds.length} kinds read`);
    for (const rel of ["skills/pharn-guard-explain/references/report.md", "skills/pharn-guard-fix/references/kinds.md"]) {
      assert.deepEqual(missingKeys(read(rel), kinds), [], rel);
    }
  });

  test("pharn-guard-policy's keys.md names every key path of the policy schema", () => {
    const keys = policyKeyPaths(JSON.parse(readRepo(POLICY_SCHEMA)));
    assert.deepEqual(missingKeys(read("skills/pharn-guard-policy/references/keys.md"), keys), []);
  });
});

describe("lib/schema-drift.mjs", () => {
  const codeTable = [
    "Branch on `NOT_A_ROW` codes.",
    "",
    "| Code | Meaning |",
    "| ---- | ------- |",
    "| `BETA_TWO` | A thing (`warn`); `IN_TEXT` is not a row |",
    "| `ALPHA_ONE`   | Another |",
    "| `GAMMA_THREE` | TI01 and SI02 are signal ids |",
    "| `ALPHA_ONE` | Named twice |",
    "| TI01 | Not in backticks |",
  ].join("\n");
  const policySchema = {
    properties: {
      version: { const: 1 },
      injection: {
        type: "object",
        properties: { exempt: { type: "array" }, signals: { type: "object", properties: { PI01: { type: "string" } } } },
      },
    },
  };

  test("returns exactly the missing code and key path, and [] when nothing is missing", () => {
    assert.deepEqual(reportCodes(codeTable), ["ALPHA_ONE", "BETA_TWO", "GAMMA_THREE"]);
    assert.deepEqual(policyKeyPaths(policySchema), [
      "version",
      "injection",
      "injection.exempt",
      "injection.signals",
      "injection.signals.PI01",
    ]);

    const codes = reportCodes(codeTable);
    assert.deepEqual(missingCodes("### `ALPHA_ONE` (warn)\n\nGAMMA_THREE and BETA_TWO_X", codes), ["BETA_TWO"]);
    assert.deepEqual(missingCodes("ALPHA_ONE, BETA_TWO and `GAMMA_THREE`.", codes), []);

    const keys = policyKeyPaths(policySchema);
    assert.deepEqual(missingKeys("`version` `injection` `injection.exempt` `injection.signals` and injection.signals.PI01", keys), [
      "injection.signals.PI01",
    ]);
    assert.deepEqual(missingKeys("`version`, `injection`, `injection.exempt`, `injection.signals`, `injection.signals.PI01`", keys), []);
  });
});
