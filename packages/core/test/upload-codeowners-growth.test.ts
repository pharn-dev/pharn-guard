import { describe, expect, it } from "vitest";
import { buildUploadCodeowners } from "../src/upload/codeowners.js";
import { measureGrowth, threadCpuMs } from "./growth.js";

// CORE-1163: the CODEOWNERS text is untrusted, so the section is built in linear time. Measured as in
// policy-p13-growth.test.ts: 400,000 characters must take under 8 times as long as 100,000 (near 4 is linear, near 16
// quadratic), and the slowest single call must finish within 15 s of CPU time.

const SMALL = 100_000;
const LARGE = 400_000;

const repeated = (prefix: string, unit: (i: number) => string, size: number): string => {
  const parts = [prefix];
  for (let length = prefix.length, i = 0; length < size; i++) {
    const part = unit(i);
    parts.push(part);
    length += part.length;
  }
  return parts.join("").slice(0, size);
};

const SHAPES: [string, (size: number) => string][] = [
  ["one rule with many different owners", (size) => repeated("*", (i) => ` @user-${i}`, size)],
  ["one rule with one owner repeated", (size) => repeated("*", () => " @octocat", size)],
  ["one rule with many e-mail owners", (size) => repeated("*", (i) => ` u${i}@example.com`, size)],
  ["one owner as long as the file", (size) => repeated("* @", () => "a", size)],
  ["one pattern as long as the file", (size) => repeated("/", () => "a\\ ", size)],
  ["many lines that cannot be used", (size) => repeated("", (i) => `/a\u00a0${i} @octocat\n`, size)],
  ["many lines that end in a lone carriage return", (size) => repeated("", (i) => `/${i} @octocat\r`, size)],
  ["one name as long as the file, before an @", (size) => repeated("", () => "a@*", size)],
  ["many rules", (size) => repeated("", (i) => `/${i} @octocat\n`, size)],
];

describe("the CODEOWNERS section is built in linear time", { timeout: 300_000 }, () => {
  for (const [label, make] of SHAPES) {
    it(`${label}: 400,000 characters take under 8 times as long as 100,000`, async () => {
      const small = make(SMALL);
      const large = make(LARGE);
      expect(small).toHaveLength(SMALL);
      expect(large).toHaveLength(LARGE);
      // Warm-up runs, checked.
      for (const text of [small, large]) {
        const { rules, droppedLines, droppedRules } = buildUploadCodeowners(text);
        expect(rules.length + droppedLines + droppedRules).toBe(text.replace(/[\r\n]$/, "").split(/[\r\n]/).length);
      }
      let slowest = 0;
      const timed = (text: string) => () => {
        const start = threadCpuMs();
        buildUploadCodeowners(text);
        slowest = Math.max(slowest, threadCpuMs() - start);
      };
      const growth = await measureGrowth(timed(small), timed(large));
      expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
      expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(8);
    });
  }
});
