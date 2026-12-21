import { describe, expect, it } from "vitest";
import { aliasPath, diffHasJsTsTestFile, parseTsPathAliases } from "../src/signals/tsPathAliases.js";

describe("parseTsPathAliases", () => {
  it("returns null for absent, invalid, or wrong-typed configs", () => {
    expect(parseTsPathAliases(undefined)).toBeNull();
    expect(parseTsPathAliases("")).toBeNull();
    expect(parseTsPathAliases("{ bad json")).toBeNull();
    expect(parseTsPathAliases("[]")).toBeNull();
    expect(parseTsPathAliases("{}")).toBeNull();
    expect(parseTsPathAliases('{"compilerOptions": null}')).toBeNull();
    expect(parseTsPathAliases('{"compilerOptions": {"paths": []}}')).toBeNull();
    expect(parseTsPathAliases('{"compilerOptions": {"paths": {}}}')).toBeNull();
    expect(parseTsPathAliases('{"compilerOptions": {"baseUrl": 42, "paths": {"@/*": ["./src/*"]}}}')).toBeNull();
  });

  it("handles extends according to own paths and own baseUrl", () => {
    expect(parseTsPathAliases('{"extends": "./base.json", "compilerOptions": {"baseUrl": "."}}')).toBeNull();
    expect(
      parseTsPathAliases('{"extends": "./base.json", "compilerOptions": {"paths": {"@/*": ["./src/*"]}}}'),
    ).toBeNull();
    const ok = parseTsPathAliases(
      '{"extends": "./base.json", "compilerOptions": {"baseUrl": "./src", "paths": {"@/*": ["*"]}}}',
    );
    expect(ok).not.toBeNull();
    expect(ok?.baseDir).toBe("src");
  });

  it("rejects absolute, root-escaping, or overlong baseUrl", () => {
    for (const baseUrl of ["/abs", "\\\\unc\\share", "C:/src", "../outside", "src/../../outside", "a".repeat(1001)]) {
      const text = JSON.stringify({ compilerOptions: { baseUrl, paths: { "@/*": ["*"] } } });
      expect(parseTsPathAliases(text), baseUrl).toBeNull();
    }
    const dot = parseTsPathAliases(
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"] } } }),
    );
    expect(dot?.baseDir).toBe("");
  });

  it("rejects more than 1,000 pattern keys", () => {
    const paths: Record<string, string[]> = {};
    for (let i = 0; i < 1000; i++) paths[`@p${i}/*`] = [`./src/p${i}/*`];
    expect(parseTsPathAliases(JSON.stringify({ compilerOptions: { paths } }))).not.toBeNull();
    paths["@p1000/*"] = ["./src/p1000/*"];
    expect(parseTsPathAliases(JSON.stringify({ compilerOptions: { paths } }))).toBeNull();
  });

  it("skips individual bad entries while keeping valid ones", () => {
    const text = JSON.stringify({
      compilerOptions: {
        paths: {
          "": ["./src/empty"],
          "a/*/*": ["./src/*"],
          "@notarray": "./src/x",
          "@emptyarray": [],
          "@mixed": ["./src/x", 123],
          "@twostars/*": ["./src/*/*"],
          "@abs/*": ["/etc/*"],
          "@win/*": ["C:/src/*"],
          "@escape/*": ["../outside/*"],
          ["@long/" + "a".repeat(1000)]: ["./src/x"],
          "@longtarget/*": ["./src/" + "a".repeat(1000)],
          "@good/*": ["./src/*", "./fallback/*"],
        },
      },
    });
    const parsed = parseTsPathAliases(text);
    expect(parsed).not.toBeNull();
    expect(parsed?.exact.size).toBe(0);
    expect(parsed?.wildcards).toEqual([{ prefix: "@/".replace("/", "good/"), suffix: "", target: "./src/*" }]);
  });

  it("accepts a UTF-8 BOM, JSONC comments, trailing commas, and a __proto__ key safely", () => {
    const text =
      "\ufeff{\n" +
      "  // comment\n" +
      '  "compilerOptions": {\n' +
      "    /* block */\n" +
      '    "paths": {\n' +
      '      "__proto__": ["./src/proto.ts"],\n' +
      '      "@/*": ["./src/*",],\n' +
      "    },\n" +
      "  },\n" +
      "}\n";
    const parsed = parseTsPathAliases(text);
    expect(parsed).not.toBeNull();
    expect(parsed?.exact.get("__proto__")).toBe("./src/proto.ts");
    expect(aliasPath("__proto__", parsed!)).toEqual({ path: "src/proto.ts", directory: false });
    expect(aliasPath("@/a", parsed!)).toEqual({ path: "src/a", directory: false });
  });
});

describe("aliasPath", () => {
  it("never matches relative specifiers and matches bare names", () => {
    const parsed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          paths: {
            "*": ["./src/*"],
            calc: ["./lib/calc.ts"],
          },
        },
      }),
    )!;
    expect(aliasPath("./calc", parsed)).toBeNull();
    expect(aliasPath("../calc", parsed)).toBeNull();
    expect(aliasPath(".", parsed)).toBeNull();
    expect(aliasPath("..", parsed)).toBeNull();
    expect(aliasPath("", parsed)).toBeNull();
    // Rooted specifiers are paths, never mapped through `paths` (as in TypeScript), even by a catch-all `*`.
    expect(aliasPath("/lib/calc", parsed)).toBeNull();
    expect(aliasPath("\\lib\\calc", parsed)).toBeNull();
    expect(aliasPath("C:/lib/calc", parsed)).toBeNull();
    expect(aliasPath("calc", parsed)).toEqual({ path: "lib/calc.ts", directory: false });
    expect(aliasPath("other", parsed)).toEqual({ path: "src/other", directory: false });
  });

  it("prefers exact over wildcard, longest prefix over shorter, and file order on prefix ties", () => {
    const parsed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./first/*"],
            "@/*.js": ["./js/*"],
            "@/features/*": ["./features/*"],
            "@/features/exact": ["./exact/file.ts"],
          },
        },
      }),
    )!;
    expect(aliasPath("@/features/exact", parsed)).toEqual({ path: "exact/file.ts", directory: false });
    expect(aliasPath("@/features/a", parsed)).toEqual({ path: "features/a", directory: false });
    // Prefix tie (`@/`): `@/*` appeared before `@/*.js` in file order
    expect(aliasPath("@/a.js", parsed)).toEqual({ path: "first/a.js", directory: false });

    const reversed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*.js": ["./js/*"],
            "@/*": ["./second/*"],
          },
        },
      }),
    )!;
    expect(aliasPath("@/a.js", reversed)).toEqual({ path: "js/a", directory: false });
    expect(aliasPath("@/a.ts", reversed)).toEqual({ path: "second/a.ts", directory: false });
  });

  it("requires prefix + suffix to fit in the specifier and sets directory flag accurately", () => {
    const parsed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/a*a": ["./src/*"],
            "@/*": ["./src/*"],
          },
        },
      }),
    )!;
    // "@/a" is too short for prefix "@/a" + suffix "a"
    expect(aliasPath("@/a", parsed)).toEqual({ path: "src/a", directory: false });
    expect(aliasPath("@/aa", parsed)).toEqual({ path: "src", directory: true });
    expect(aliasPath("@/dir/", parsed)).toEqual({ path: "src/dir", directory: true });
    expect(aliasPath("@/dir/.", parsed)).toEqual({ path: "src/dir", directory: true });
    expect(aliasPath("@/../../outside", parsed)).toBeNull();
  });

  it("allows baseUrl + relative ../ substitution that stays inside the root", () => {
    const parsed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          baseUrl: "./src/app",
          paths: { "@shared/*": ["../shared/*"] },
        },
      }),
    )!;
    expect(aliasPath("@shared/util", parsed)).toEqual({ path: "src/shared/util", directory: false });
  });

  it("matches the indexed lookup identically to linear wildcard scan across split prefixes and suffixes", () => {
    const parsed = parseTsPathAliases(
      JSON.stringify({
        compilerOptions: {
          paths: {
            "*": ["./fallback/*"],
            "*.json": ["./json/*"],
            "@/*": ["./at/*"],
            "@/ab*": ["./ab/*"],
            "@/abc*.ts": ["./abc-ts/*"],
            "@/abc*": ["./abc-any/*"],
            "@/abc*.js": ["./abc-js/*"],
            "@/a*z": ["./az/*"],
          },
        },
      }),
    )!;
    const linearOnly = { baseDir: parsed.baseDir, exact: parsed.exact, wildcards: parsed.wildcards };
    for (const spec of [
      "foo",
      "foo.json",
      "@/x",
      "@/abx",
      "@/abc1.ts",
      "@/abc1.js",
      "@/abc1",
      "@/az",
      "@/a1z",
      "@/abz",
      "@/abc.ts",
    ]) {
      expect(aliasPath(spec, parsed), spec).toEqual(aliasPath(spec, linearOnly));
    }
  });

  it("matches the linear scan on seeded random patterns with shared, nested and overlapping prefixes and suffixes", () => {
    // A fixed linear congruential sequence over a two-letter alphabet, so prefixes and suffixes collide often.
    let seed = 1355;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const word = (max: number) => Array.from({ length: next(max + 1) }, () => (next(2) === 0 ? "a" : "b")).join("");
    for (let round = 0; round < 50; round++) {
      const paths: Record<string, string[]> = {};
      for (let i = 0; i < 12; i++) paths[`${word(4)}*${word(4)}`] = [`./t${round}-${i}/*`];
      if (next(3) === 0) paths[word(5)] = [`./exact${round}`];
      const parsed = parseTsPathAliases(JSON.stringify({ compilerOptions: { paths } }));
      if (parsed === null) continue;
      const linearOnly = { baseDir: parsed.baseDir, exact: parsed.exact, wildcards: parsed.wildcards };
      for (let j = 0; j < 40; j++) {
        const spec = word(9);
        expect(aliasPath(spec, parsed), `${JSON.stringify(paths)} ${spec}`).toEqual(aliasPath(spec, linearOnly));
      }
    }
  });
});

describe("diffHasJsTsTestFile", () => {
  it("is true only for non-deleted JS/TS test files", () => {
    const f = (path: string, status: "added" | "modified" | "deleted" = "modified") => ({
      path,
      oldPath: path,
      status,
      addedLines: [],
    });
    expect(diffHasJsTsTestFile([])).toBe(false);
    expect(diffHasJsTsTestFile([f("src/calc.ts")])).toBe(false);
    expect(diffHasJsTsTestFile([f("tests/test_calc.py")])).toBe(false);
    expect(diffHasJsTsTestFile([f("src/calc.test.ts", "deleted")])).toBe(false);
    expect(diffHasJsTsTestFile([f("src/calc.test.ts", "modified")])).toBe(true);
    expect(diffHasJsTsTestFile([f("test/setup.js", "added")])).toBe(true);
  });
});
