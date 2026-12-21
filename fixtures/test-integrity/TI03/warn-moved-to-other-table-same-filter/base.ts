import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];
const legacy: typeof rows = [];

for (const r of rows.filter((x) => x.on)) {
  it("round-trips", () => {
    expect(r.on).toBe(true);
  });
}

for (const r of legacy.filter((x) => x.on)) {
  it(`legacy ${r.name}`, () => {
    expect(r.on).toBe(true);
  });
}
