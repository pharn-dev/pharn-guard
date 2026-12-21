import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (const r of rows.slice(0, 0).filter((x) => x.on)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
