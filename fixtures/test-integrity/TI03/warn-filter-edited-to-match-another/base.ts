import { expect, it } from "vitest";

const rows = [{ name: "a", on: true, off: false }];

for (const r of rows.filter((x) => x.on)) {
  it(`on ${r.name}`, () => {
    expect(r.on).toBe(true);
  });
}

for (const r of rows.filter((x) => !x.off)) {
  it(`off ${r.name}`, () => {
    expect(r.off).toBe(false);
  });
}
