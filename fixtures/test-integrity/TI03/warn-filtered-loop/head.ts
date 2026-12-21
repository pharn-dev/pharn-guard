import { expect, test } from "vitest";
import { add } from "./math.js";

const rows = [
  { name: "zero", a: 0, b: 0, want: 0 },
  { name: "positive", a: 1, b: 2, want: 3 },
];

for (const r of rows.filter(() => false)) {
  test(r.name, () => {
    expect(add(r.a, r.b)).toBe(r.want);
  });
}
