import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

for (const r of ([] as typeof rows).filter((x) => x.on)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
