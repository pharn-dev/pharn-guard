import { describe, expect, it } from "vitest";

if (process.env.SLOW) {
  if (process.env.NEVER) {
    it("adds", () => {
      expect(1 + 1).toBe(2);
    });
  }
}
