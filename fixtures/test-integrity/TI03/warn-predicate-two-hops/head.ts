import { describe, expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

function big(x: { on: boolean }) {
  return x.on && false;
}

function keep(x: { on: boolean }) {
  return big(x);
}

for (const r of rows.filter(keep)) {
  it(r.name, () => {
    expect(r.on).toBe(true);
  });
}
