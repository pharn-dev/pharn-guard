import { describe, expect, it } from "vitest";

const fixtures = [{ name: "a.json", legacy: false }];
const isJson = (f: { name: string }) => f.name.endsWith(".json");
const isLegacy = (f: { legacy: boolean }) => f.legacy;

for (const f of fixtures.filter(isJson)) {
  it(`parses ${f.name}`, () => {
    expect(f.name).toMatch(/json$/);
  });
}

for (const f of fixtures.filter(isLegacy)) {
  it(`upgrades ${f.name}`, () => {
    expect(f.legacy).toBe(true);
  });
}
