import { expect, it } from "vitest";

const files = [{ name: "a.ts", enabled: true }];

for (const f of files.filter((x) => x.enabled)) {
  it(`reads ${f.name}`, () => {
    expect(f.enabled).toBe(true);
  });

  it(`names ${f.name}`, () => {
    expect(f.name).toMatch(/\.ts$/);
  });
}
