import { describe, expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

function keep(x: { on: boolean }) {
  return x.on;
}

for (const r of rows.filter(keep)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
