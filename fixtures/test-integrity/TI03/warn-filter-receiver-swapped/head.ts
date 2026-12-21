import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];
const legacy: typeof rows = [];

void legacy;
for (const r of legacy.filter((x) => x.on)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
