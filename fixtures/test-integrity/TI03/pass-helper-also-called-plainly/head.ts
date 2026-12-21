import { expect, it } from "vitest";

const rows = [{ name: "a", on: true }];

function reg(r: { name: string }) {
  it(r.name, () => {
    expect(r.name).toBeTruthy();
  });
}

reg({ name: "first" });

for (const r of rows.filter((x) => x.on)) reg(r);
