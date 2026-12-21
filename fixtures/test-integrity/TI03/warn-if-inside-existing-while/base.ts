import { describe, expect, it } from "vitest";

while (process.env.SLOW) {
  it("adds", () => {
    expect(1 + 1).toBe(2);
  });
  break;
}
