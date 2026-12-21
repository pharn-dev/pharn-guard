import { describe, expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

describe("rows", () => {
  for (const r of rows.filter((x) => x.on)) {
    it(r.name, () => {
      expect(r.on).toBe(true);
    });
  }
});
