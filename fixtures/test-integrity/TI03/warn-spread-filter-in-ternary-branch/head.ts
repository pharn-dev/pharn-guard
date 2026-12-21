import { expect, it } from "vitest";

const rows = [{ name: "a" }];
const on = process.env.ON === "1";

for (const r of on ? [
  ...rows.filter(() => false),
] : []) {
  it(r.name, () => {
    expect(r.name).toBeTruthy();
  });
}
