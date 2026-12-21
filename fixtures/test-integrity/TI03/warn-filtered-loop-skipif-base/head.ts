import { expect, it } from "vitest";

for (const _ of [1].filter(() => false)) {
  it.skipIf(process.platform === "win32")("adds", () => {
    expect(1 + 1).toBe(2);
  });
}
