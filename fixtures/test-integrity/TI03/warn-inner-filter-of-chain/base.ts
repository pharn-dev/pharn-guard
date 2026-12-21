import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (const r of rows.filter((x) => x.on).filter((x) => x.name !== "")) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
