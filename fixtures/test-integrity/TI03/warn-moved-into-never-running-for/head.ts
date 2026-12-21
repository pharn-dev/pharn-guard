import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (let i = 0; i < 0; i++) {
  it(`row ${i}`, () => {
    expect(i).toBe(0);
  });

  it("adds", () => {
    expect(rows[0]?.on).toBe(true);
  });
}

for (const r of rows.filter((x) => x.on)) {
  void r;
}
