import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (const r of rows.filter((x) => x.on)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });

  it("standalone", () => {
    expect(1 + 1).toBe(2);
  });
}
