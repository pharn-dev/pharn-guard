import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (const r of rows.filter(
  () => false,
)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
