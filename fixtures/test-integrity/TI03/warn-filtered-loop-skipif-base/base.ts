import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")("adds", () => {
  expect(1 + 1).toBe(2);
});
