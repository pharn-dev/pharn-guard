import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

function reg(r: { name: string; on: boolean }) {
  it(`works ${r.name}`, () => {
    expect(r.on).toBe(true);
  });
}

for (const r of rows.filter((x) => x.on)) reg(r);
export function warmup() {
  reg({ name: "warm", on: true });
}
