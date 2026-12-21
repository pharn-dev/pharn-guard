import { describe, expect, it } from "vitest";

if (process.env.SLOW) {
  it("adds", () => {
    expect(1 + 1).toBe(2);
  });
}
