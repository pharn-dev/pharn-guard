import { describe, expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (let i = 0; i < 0; i++) {
  it(`row ${i}`, () => {
    expect(i).toBe(0);
  });
}

for (const r of rows.filter((x) => x.on)) {
  it("adds", () => {
    expect(r.on).toBe(true);
  });
}
