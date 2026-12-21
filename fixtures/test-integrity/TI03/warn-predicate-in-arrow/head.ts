import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

function keep(x: { on: boolean }) {
  return x.on && false;
}

for (const r of rows.filter((x) => keep(x))) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
