import { describe, expect, it } from "vitest";
import { followLink } from "../src/dependencies/lockfileLinks.js";
import { measureGrowth } from "./growth.js";

// Following a linked manifest or lockfile by name in the tracked files (lockfileLinks.ts). The real-git cases are in
// packages/node-io/test/lockfile-links.test.ts.

describe("followLink", () => {
  const targets = (links: Record<string, string>) => (path: string) => links[path] ?? null;

  it("ends where the system ends, through links to files and directories", () => {
    expect(followLink("pnpm-lock.yaml", targets({ "pnpm-lock.yaml": "a/../b/c.yaml" }))).toEqual({
      end: "b/c.yaml",
      through: ["pnpm-lock.yaml"],
    });
    // `..` after a link to a directory leaves the directory the link leads to.
    expect(followLink("l/../x", targets({ l: "deep/dir" }))).toEqual({ end: "deep/x", through: ["l"] });
    expect(followLink("x", targets({ x: "/etc/hosts" }))).toBe("outside");
    expect(followLink("x", targets({ x: "../../y" }))).toBe("outside");
    expect(followLink("x", targets({ x: "y", y: "x" }))).toBe("unknown");
    expect(followLink("x", (path) => (path === "x" ? "y" : undefined))).toEqual({ unread: "y" });
  });

  it("takes time linear in the length of the way", async () => {
    const chain = (size: number) => {
      const links: Record<string, string> = {};
      const hops = Math.min(39, Math.ceil(size / 2000));
      for (let i = 0; i < hops; i++) links[`d${i}`] = `d${i + 1}/${"./".repeat(1000)}`.slice(0, 4096);
      return targets(links);
    };
    const small = chain(8_000);
    const large = chain(32_000);
    expect(followLink("d0/x", small)).not.toBe("unknown");
    const growth = await measureGrowth(
      () => followLink("d0/x", small),
      () => followLink("d0/x", large),
    );
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  });

  it("stops at a path longer than 4096 characters, so each step reads a short path", () => {
    const links: Record<string, string> = {};
    for (let i = 1; i < 39; i++) links[`d${i}`] = `d${i + 1}/${"a/".repeat(2046)}`;
    links.d39 = "real";
    let read = 0;
    const followed = followLink("d1/x", (path) => {
      read += path.length;
      return links[path] ?? null;
    });
    expect(followed).toBe("unknown");
    expect(read).toBeLessThan(2100 * 4097);
    const deep = `${"a/".repeat(2047)}x`;
    expect(followLink(deep, () => null)).toEqual({ end: deep, through: [] });
    expect(followLink(`a/${deep}`, () => null)).toBe("unknown");
  });
});
