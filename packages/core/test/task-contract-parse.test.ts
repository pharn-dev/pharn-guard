import { describe, expect, it } from "vitest";
import { parseTaskContract } from "../src/spec/parse.js";
import { fixture } from "./helpers.js";

// CORE-473 (L4.2): the caps at their limit and one over, and text built to mislead a reader.

type Json = Record<string, unknown>;
const whole = (): Json => JSON.parse(fixture("task-contract/valid/whole.json"));
/** `ok`, the reason, or `@` and the position of an invalid field. */
function result(value: unknown): string {
  const parsed = parseTaskContract(typeof value === "string" ? value : JSON.stringify(value));
  if (parsed.ok) return "ok";
  return parsed.problem.reason === "invalid" ? `@${parsed.problem.at}` : parsed.problem.reason;
}
const criterion = (extra: Json = {}): Json => ({ id: "AC1", text: "x", tests: [], ...extra });
const many = (n: number, prefix = "t") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("the caps of a task contract", () => {
  it.each<[string, (n: number) => Json, number, string]>([
    ["task id", (n) => ({ task: { id: "a".repeat(n) } }), 64, "@task.id"],
    ["criteria", (n) => ({ criteria: many(n).map((id) => criterion({ id })) }), 50, "@criteria"],
    ["criterion text", (n) => ({ criteria: [criterion({ text: "x".repeat(n) })] }), 500, "@criteria[0].text"],
    // A pair is two units, so 250 pairs fit where a schema would count 250 characters.
    [
      "text in UTF-16",
      (n) => ({ criteria: [criterion({ text: `${"😀".repeat(249)}${"x".repeat(n)}` })] }),
      2,
      "@criteria[0].text",
    ],
    ["tests", (n) => ({ criteria: [criterion({ tests: many(n) })] }), 50, "@criteria[0].tests"],
    ["test id", (n) => ({ criteria: [criterion({ tests: ["t".repeat(n)] })] }), 500, "@criteria[0].tests[0]"],
    ["unassigned tests", (n) => ({ unassigned_tests: many(n) }), 200, "@unassigned_tests"],
    ["allowed paths", (n) => ({ allowed_paths: many(n) }), 100, "@allowed_paths"],
    ["protected paths", (n) => ({ protected_paths: many(n) }), 100, "@protected_paths"],
    ["glob", (n) => ({ allowed_paths: ["g".repeat(n)] }), 256, "@allowed_paths[0]"],
  ])("%s", (_name, change, limit, at) => {
    expect(result({ ...whole(), ...change(limit) })).toBe("ok");
    expect(result({ ...whole(), ...change(limit + 1) })).toBe(at);
  });
});

describe("text built to mislead", () => {
  it("refuses a duplicate key, also one spelled with an escape", () => {
    expect(result('{"schema":"task-contract.v1","task":{"id":"a","\\u0069d":"b"}}')).toBe("duplicate-key");
  });

  it("reads __proto__ and constructor as unknown keys", () => {
    expect(result('{"schema":"task-contract.v1","task":{"id":"a"},"__proto__":{"criteria":[]}}')).toBe("@");
    expect(result('{"schema":"task-contract.v1","task":{"id":"a","constructor":1}}')).toBe("@task");
  });

  it("refuses deep nesting and other JSON without throwing", () => {
    expect(result(`${"[".repeat(100_000)}`)).toBe("not-json");
    for (const text of ["", " ", "null", "1", '"x"', "[]", "{}"]) expect(result(text)).not.toBe("ok");
  });

  // U+00AD soft hyphen, U+200D joiner, U+202E override, U+2060 word joiner, U+3164 Hangul filler, U+FE0F variation
  // selector, U+E0041 tag letter: refused wherever they stand, also after an emoji.
  it.each([0x00, 0x1b, 0x7f, 0xad, 0x200d, 0x202e, 0x2028, 0x2060, 0x3164, 0xfe0f, 0xfeff, 0xe0041])(
    "refuses the character %i in every string",
    (code) => {
      const hidden = `❤${String.fromCodePoint(code)}x`;
      expect(result({ ...whole(), criteria: [criterion({ text: hidden })] })).toBe("@criteria[0].text");
      expect(result({ ...whole(), criteria: [criterion({ tests: [hidden] })] })).toBe("@criteria[0].tests[0]");
      expect(result({ ...whole(), allowed_paths: [hidden] })).toBe("@allowed_paths[0]");
    },
  );

  it("keeps visible text of any script", () => {
    expect(result({ ...whole(), criteria: [criterion({ text: "Zażółć gęślą, 日本語, עברית, 😀" })] })).toBe("ok");
  });
});
