import { expect, it } from "vitest";
import { validatePolicy } from "../src/policy/validate.js";

it("a policy file is refused for every key and tool this build does not know", () => {
  const result = validatePolicy({ version: 1, test_integrity: { mode: "block", signals: { TI18: "block" } } });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors).toEqual([{ path: "/test_integrity/signals/TI18", message: "is not a known key" }]);
  }
  expect(validatePolicy({ version: 1, setup: { expect: ["codex", "devin"] } }).ok).toBe(false);
});
