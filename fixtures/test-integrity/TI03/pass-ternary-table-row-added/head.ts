import { describe, expect, it } from "vitest";

const isLinux = process.platform === "linux";

for (const r of isLinux ? [
  { name: "a" },
  { name: "b" },
] : []) {
  it(r.name, () => {
    expect(r.name).toBeTruthy();
  });
}
