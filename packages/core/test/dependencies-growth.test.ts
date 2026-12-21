import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { lockChanges } from "../src/dependencies/compare.js";
import { parseNpmLock } from "../src/dependencies/npmLock.js";
import { parseNpmManifest } from "../src/dependencies/npmManifest.js";
import { parsePnpmLock } from "../src/dependencies/pnpmLock.js";
import { parsePythonLock } from "../src/dependencies/pythonLock.js";
import { parseRequirements } from "../src/dependencies/pythonManifest.js";
import { parseIsoTime } from "../src/dependencies/registry.js";
import { requirementGraph } from "../src/dependencies/requirementIncludes.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { workspaceLinks } from "../src/dependencies/siblings.js";
import { classifyNpmSpec } from "../src/dependencies/specs.js";
import type { ParsedLockfile } from "../src/dependencies/types.js";
import { parseYarnLock } from "../src/dependencies/yarnLock.js";
import { renamedLockfiles } from "../src/dependencies/yarnRc.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import { measureGrowth, threadCpuMs } from "./growth.js";

// A13 (dependency safety): the manifest and lockfile readers take time linear in their input, on realistic shapes and on
// shapes that would make a backtracking pattern or a nested loop quadratic. Growth is measured on this thread's CPU time
// with measureGrowth (growth.ts), after a warm-up call: 4 times the input must take under 8 times as long (near 4 is
// linear, near 16 quadratic), and the slowest call must finish within 15 s. The sizes are half what they were before
// CORE-134: a temporarily quadratic reader still fails the limit of 8 at these sizes.

const SMALL = 25_000;
const LARGE = 100_000;

const sized = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const entries = (size: number, entry: (i: number) => string) => {
  const parts: string[] = [];
  let length = 0;
  for (let i = 0; length < size; i++) {
    const part = entry(i);
    parts.push(part);
    length += part.length;
  }
  return parts;
};

async function linear(label: string, make: (size: number) => string, read: (text: string) => unknown) {
  const small = make(SMALL);
  const large = make(LARGE);
  read(small);
  read(large);
  let slowest = 0;
  const timed = (text: string) => () => {
    const start = threadCpuMs();
    read(text);
    slowest = Math.max(slowest, threadCpuMs() - start);
  };
  const growth = await measureGrowth(timed(small), timed(large));
  expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
  expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(8);
}

describe("dependency readers are linear", { timeout: 120_000 }, () => {
  it("package-lock.json", async () => {
    const make = (size: number) =>
      `{"lockfileVersion":3,"packages":{"":{"dependencies":{}},${entries(
        size,
        (i) =>
          `"node_modules/p${i}":{"version":"1.0.${i}","resolved":"https://registry.npmjs.org/p${i}/-/p${i}-1.0.${i}.tgz","integrity":"sha512-${"A".repeat(40)}"}`,
      ).join(",")}}}`;
    await linear("package-lock.json", make, parseNpmLock);
  });

  it("one package at many paths, each with another hash", async () => {
    const lock = (size: number, hash: string) =>
      `{"lockfileVersion":3,"packages":{${entries(size, (i) => `"node_modules/${hash}${i}/node_modules/a":{"version":"1.0.0","resolved":"https://registry.npmjs.org/a/-/a-1.0.0.tgz","integrity":"sha512-${hash}${i}"}`).join(",")}}}`;
    const compared = (text: string) =>
      lockChanges(parseNpmLock(text) as ParsedLockfile, parseNpmLock(text.replaceAll("x", "y")) as ParsedLockfile);
    await linear("many hashes of one file", (size) => lock(size, "x"), compared);
    const listed = (size: number) =>
      `{"packages":{"node_modules/a":{"version":"1","resolved":"https://x/a","integrity":"${sized("sha512-x ", size)}"}}}`;
    await linear("many hashes in one value", listed, compared);
  });

  it("pnpm-lock.yaml, and a line of colons and quotes", async () => {
    const make = (size: number) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n\npackages:\n\n${entries(
        size,
        (i) =>
          `  p${i}@1.0.${i}:\n    resolution: {integrity: sha512-${"B".repeat(40)}, tarball: https://x/p${i}.tgz}\n\n`,
      ).join("")}`;
    await linear("pnpm-lock.yaml", make, parsePnpmLock);
    await linear("pnpm hostile", (size) => `lockfileVersion: 9\n'${sized("':", size)}`, parsePnpmLock);
    await linear("pnpm flow", (size) => `lockfileVersion: 9\na: {${sized("k: 'v,', ", size)}}`, parsePnpmLock);
  });

  it("pnpm-lock.yaml tools, links, overrides, messages and old keys", async () => {
    const head = "lockfileVersion: '9.0'\n\n";
    const key = (size: number) => `node@runtime:1.0.0-${"a".repeat(size / 4)}`;
    const archives = (size: number) =>
      entries(
        size / 2,
        (i) => `        - resolution:\n            type: binary\n            url: https://x/${i}\n`,
      ).join("");
    const tool = (size: number) =>
      `${head}packages:\n\n  ${key(size)}:\n    resolution:\n      type: variations\n      variants:\n${archives(size)}`;
    await linear("a long tool key and many archives", tool, parsePnpmLock);
    const links = (size: number) => {
      const deps = entries(size / 2, (i) => `      p${i}:\n        specifier: 1.0.0\n        version: link:../x${i}\n`);
      return `${head}importers:\n\n  ${"a/".repeat(size / 4)}b:\n    dependencies:\n${deps.join("")}`;
    };
    const compared = (text: string) => {
      const lock = parsePnpmLock(text);
      return lock === null ? null : lockChanges(lock, lock);
    };
    await linear("many links from a deep directory", links, compared);
    const message = (size: number) =>
      `${head}packages:\n\n  a@1.0.0:\n    deprecated: |-\n${sized("      x\n\n", size)}`;
    await linear("a long message", message, parsePnpmLock);
    await linear("an old key", (size) => `${head}packages:\n\n  /a${sized("/1.0.0x", size)}: {}\n`, parsePnpmLock);
    for (const at of ["1", "1.1", "1.1.1", "1.1.1-"]) {
      const digits = (size: number) => `${head}packages:\n\n  /a/${at}${"1".repeat(size)}/x: {}\n`;
      await linear(`an old key with a long number after ${at}`, digits, parsePnpmLock);
      const scoped = (size: number) => `${head}packages:\n\n  a@${at}${"1".repeat(size)}x:\n    version: 1.0.0\n`;
      await linear(`a key with a long number after ${at}`, scoped, parsePnpmLock);
    }
    const peers = (size: number) =>
      `${head}importers:\n\n  .:\n    dependencies:\n${entries(size / 2, (i) => `      p${i}:\n        specifier: link:x/${i}\n        version: link:x/${i}\n`).join("")}\nsnapshots:\n\n${entries(
        size / 2,
        (i) => `  s${i}@1.0.0:\n    dependencies:\n      p${i}: link:x/${i}\n`,
      ).join("")}`;
    await linear("many packages that link what a project links", peers, compared);
    const asked = (size: number) =>
      links(size)
        .replaceAll(/specifier: 1\.0\.0/g, "specifier: link:../y")
        .replace("importers:", "importers:\n\n  z: {}\n");
    await linear("many declared links from a deep directory", asked, compared);
    const overridden = (size: number) =>
      `${head}overrides:\n${entries(size / 2, (i) => `  a@${i}: link:shims/${i}\n`).join("")}\npackages: {}\n\nsnapshots:\n\n${entries(
        size / 2,
        (i) => `  p${i}@1.0.0:\n    dependencies:\n      a: link:x/${i}\n`,
      ).join("")}`;
    await linear("many overrides of one name and many links to it", overridden, parsePnpmLock);
    await linear("many archives on both sides", tool, compared);
  });

  it("pnpm-lock.yaml snapshots, their peer suffixes and quoted keys", async () => {
    const lock = (body: string) => `lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0: {}\n\nsnapshots:\n\n${body}`;
    const many = (size: number) => lock(entries(size, (i) => `  p${i}@1.0.0(a@1.0.0)(b@${i}.0.0): {}\n\n`).join(""));
    await linear("many snapshots", many, parsePnpmLock);
    await linear("one long peer suffix", (size) => lock(`  a@1.0.0${sized("(b@1.0.0)", size)}: {}\n`), parsePnpmLock);
    await linear("unbalanced suffix", (size) => lock(`  a@1.0.0${sized(")", size)}: {}\n`), parsePnpmLock);
    await linear(
      "quoted keys",
      (size) => lock(entries(size, (i) => `  "\\u0070${i}@1.0.0": {}\n`).join("")),
      parsePnpmLock,
    );
    await linear("one long quoted key", (size) => lock(`  "${sized("\\u0070", size)}": {}\n`), parsePnpmLock);
    await linear("YAML-only escapes", (size) => lock(`  "${sized("\\x70", size)}": {}\n`), parsePnpmLock);
    await linear(
      "one long explicit key",
      (size) => lock(`  ? p@1.0.0${sized("(b@1.0.0)", size)}\n  : {}\n`),
      parsePnpmLock,
    );
    const packages = (key: string) => `lockfileVersion: '9.0'\n\npackages:\n\n  ${key}: {version: 1.0.0}\n`;
    await linear("one long package key", (size) => packages(sized("a@file", size)), parsePnpmLock);
    await linear("one long version", (size) => packages(`a@1.0.0-${sized("1.0.0-", size)}`), parsePnpmLock);
  });

  // CORE-110: the YAML subset pnpm writes is read in one pass per line, on long hostile lines that are read to the end.
  it("pnpm-lock.yaml: long lines of blanks, list items, flow parts, nesting and plain text", async () => {
    const read = (text: string) => expect(parsePnpmLock(text)).not.toBeNull();
    const pnpm = (body: string) => `lockfileVersion: '9.0'\n${body}\n`;
    await linear("blanks before a colon", (size) => pnpm(`k${sized(" \t", size)}:\t\tv`), read);
    await linear("blanks after a colon", (size) => pnpm(`k:${sized("\t ", size)}v`), read);
    await linear("list items on one line", (size) => pnpm(`a:\n  ${sized("- ", size)}x`), read);
    await linear(
      "distinct flow keys",
      (size) => pnpm(`a: {${entries(size, (i) => `k${i} : 'v,#', `).join("")}z: 1}`),
      read,
    );
    await linear("nested flow", (size) => pnpm(`a: ${"[".repeat(size / 2)}${"]".repeat(size / 2)}`), read);
    await linear("plain text and a comment", (size) => pnpm(`a: ${sized("x:x ", size)}# c: d`), read);
    await linear("quoted key and blanks", (size) => pnpm(`'${sized("''", size)}' ${sized(" ", size)}: v`), read);
  });

  it("yarn.lock and a header of commas", async () => {
    const make = (size: number) =>
      entries(
        size,
        (i) => `"p${i}@^1.0.0", p${i}@^1.0.1:\n  version "1.0.${i}"\n  resolved "https://x/p${i}"\n\n`,
      ).join("");
    await linear("yarn.lock", make, parseYarnLock);
    await linear("yarn hostile", (size) => `${sized('"a@1",', size)}:\n`, parseYarnLock);
  });

  it("a berry yarn.lock, its headers, escapes and archive URLs, and nested aliases and patches", async () => {
    const berry = (body: string) => `__metadata:\n  version: 8\n\n${body}`;
    const read = (text: string) => expect(parseYarnLock(text)).not.toBeNull();
    const one = (header: string, resolution: string) => berry(`${header}\n  resolution: "${resolution}"\n`);
    await linear(
      "berry yarn.lock",
      (size) =>
        berry(
          entries(size, (i) => `"p${i}@npm:^1.0.0":\n  version: 1.0.${i}\n  resolution: "p${i}@npm:1.0.${i}"\n\n`).join(
            "",
          ),
        ),
      read,
    );
    await linear("a long explicit header", (size) => one(`? "${sized("a@npm:1, ", size)}"\n:`, "a@npm:1.0.0"), read);
    await linear("many bindings", (size) => one('"a@npm:1":', `a@npm:1.0.0::${sized("a%61=%62&", size)}`), read);
    await linear("escapes", (size) => `"${sized("\\u0061", size)}":\n  version "1"\n`, parseYarnLock);
    await linear("nested aliases", (size) => sized("npm:a@", size), classifyNpmSpec);
    await linear("nested patches", (size) => `${sized("patch:a@", size)}#x`, classifyNpmSpec);
    await linear("a long scope", (size) => `npm:@${sized("a", size / 2)}/${sized("b", size / 2)}`, classifyNpmSpec);
    await linear(
      "a berry header of escapes",
      (size) => one(`"${"\\u0061".repeat(size / 5)}@npm:1":`, "a@npm:1.0.0"),
      read,
    );
    await linear(
      "a comment of blanks",
      (size) => `# ${sized("# \t", size)}\n${one('"a@npm:1":', "a@npm:1.0.0")}`,
      read,
    );
    await linear(
      "classic blocks",
      (size) => `"a@1":\n  dependencies:\n${'    "@s/x" "^1.0.0"\n'.repeat(size / 20)}`,
      (text: string) => expect(parseYarnLock(text)).not.toBeNull(),
    );
  });

  it("yarn.lock dependencies no header names, bound headers, and the resolutions beside them", async () => {
    const deps = (size: number, line: (i: number) => string) =>
      `"p@npm:^1":\n  version: 1.0.0\n  resolution: "p@npm:1.0.0"\n  dependencies:\n${entries(size, line).join("")}`;
    const berry = (body: string) => `__metadata:\n  version: 8\n\n${body}`;
    const read = (text: string) => expect(parseYarnLock(text)).not.toBeNull();
    await linear("berry", (size) => berry(deps(size, (i) => `    d${i}: "https://x/d${i}.tgz"\n`)), read);
    await linear(
      "classic",
      (size) =>
        `# yarn lockfile v1\n\np@^1:\n  version "1"\n  dependencies:\n${entries(size, (i) => `    d${i} "https://x/d${i}"\n`).join("")}`,
      read,
    );
    await linear(
      "bound headers",
      (size) =>
        berry(
          entries(size, (i) => `"a@file:./a::locator=w${i}":\n  resolution: "a@file:./a::locator=w${i}"\n\n`).join(""),
        ),
      read,
    );
    const judge = (size: number) => {
      const files = [
        {
          path: "package.json",
          text: `{"resolutions":{${entries(size, (i) => `"d${i}":"1",`).join("")}"z":"1"}}`,
        },
        { path: "yarn.lock", text: berry(deps(size, (i) => `    d${i}: "https://x/d${i}.tgz"\n`)) },
      ];
      return check({
        version: "0.0.0",
        coverage: { missingFile: "x" },
        diff: {
          text: "diff --git a/yarn.lock b/yarn.lock\nnew file mode 100644\n--- /dev/null\n+++ b/yarn.lock\n@@ -0,0 +1 @@\n+x\n",
        },
        repoRoot: "/r",
        threshold: null,
        repoFiles: ["package.json", "yarn.lock"],
        dependencySources: { base: { files: [], dropped: [] }, head: { files, dropped: [] } },
      });
    };
    await linear(
      "resolutions",
      (size) => String(size),
      (size) => expect(judge(Number(size)).dependencies?.signals).toEqual([]),
    );
  });

  it("yarn.lock headers, resolutions that name no version, hashes under other headers, and settings files", async () => {
    const berry = (body: string) => `__metadata:\n  version: 8\n\n${body}`;
    const read = (text: string) => expect(parseYarnLock(text)).not.toBeNull();
    const one = (header: string, resolution: string) =>
      berry(`"${header}":\n  version: 1.0.0\n  resolution: "${resolution}"\n  linkType: hard\n`);
    await linear("spaces in a header", (size) => one(`a@npm:^1${" ".repeat(size)},a@npm:^2`, "a@npm:1.0.0"), read);
    await linear("commas in a header", (size) => one(`a@npm:^1${" ,".repeat(size)} a@npm:^2`, "a@npm:1.0.0"), read);
    await linear("a long version", (size) => one("a@npm:^1", `a@npm:1.0.0-${"1".repeat(size)}`), read);
    await linear("archive ends", (size) => one("a@npm:^1", `a@https://x/${".tgz".repeat(size)}x`), read);
    await linear("git ends", (size) => one("a@npm:^1", `a@https://x/${".git".repeat(size)}x`), read);
    await linear(
      "classic sources",
      (size) => `# yarn lockfile v1\n\n${'"a@https://x/y", '.repeat(size)}"a@https://x/y":\n  version "1"\n`,
      read,
    );
    const hashes = (sum: (i: number) => string) => (size: number) =>
      `# yarn lockfile v1\n\n${entries(size, (i) => `a@^1.0.${i}:\n  version "1"\n  resolved "https://registry.yarnpkg.com/a/-/a-1.tgz"\n  integrity sha512-${sum(i)}\n\n`).join("")}`;
    const base = hashes((i) => String(i));
    await linear(
      "hashes",
      hashes((i) => `x${i}`),
      (head) => {
        const size = head.split("\n\n").length - 2;
        const found = lockChanges(parseYarnLock(base(size)), parseYarnLock(head) as ParsedLockfile);
        expect(found.integrityChanged.length).toBe(size);
      },
    );
    // Half the text is one long resolution, name or range, and half is what is looked up with it.
    const half = (size: number, line: (i: number) => string) => entries(size / 2, line).join("");
    const long = (size: number) => "x".repeat(size / 2);
    const paths = (resolution: string, deps: string) =>
      berry(`"p@npm:^1":\n  version: 1.0.0\n  resolution: "${resolution}"\n  dependencies:\n${deps}`);
    await linear(
      "paths under one long resolution",
      (size) =>
        paths(
          `p@npm:2.0.0::a=${long(size)}`,
          half(size, (i) => `    d${i}: ./x\n`),
        ),
      read,
    );
    await linear(
      "bindings of one long range",
      (size) => one(`a@file:./${long(size)}::${half(size, (i) => `locator=w${i}&`)}b=1`, "a@npm:1.0.0"),
      read,
    );
    const replaced = (parent: (size: number) => string) => (size: number) => {
      const text = paths(
        parent(size),
        half(size, (i) => `    d${i}: "https://x/d"\n`),
      );
      const name = (parseYarnLock(text) as ParsedLockfile).entries[0]?.name;
      const json = `{"resolutions":{"${parent(size)}/z":"1","${name}/z":"1"}}`;
      const side = (more: string) => ({
        files: [
          { path: "package.json", text: json },
          { path: "yarn.lock", text: text + more },
        ],
        dropped: [],
      });
      return {
        version: "0.0.0",
        coverage: { missingFile: "x" },
        diff: { text: "diff --git a/yarn.lock b/yarn.lock\n--- a/yarn.lock\n+++ b/yarn.lock\n@@ -1 +1 @@\n-a\n+b\n" },
        repoRoot: "/r",
        threshold: null,
        repoFiles: ["package.json", "yarn.lock"],
        dependencySources: { base: side(""), head: side("# more\n") },
      };
    };
    for (const parent of [
      (size: number) => `p@npm:2.0.0::a=${long(size)}`,
      (size: number) => `${long(size)}@npm:1.0.0`,
    ]) {
      const make = replaced(parent);
      const inputs = new Map([SMALL, LARGE].map((size) => [String(size), make(size)]));
      await linear(
        "resolutions under one long parent",
        (size) => String(size),
        (size) => expect(check(inputs.get(size) as Parameters<typeof check>[0]).dependencies?.signals).toEqual([]),
      );
    }
    const links = (size: number) => {
      const rcs = entries(size, (i) => `d${i}/.yarnrc.yml`);
      const files = rcs.map((path) => ({ path, text: "../.yarnrc.yml" }));
      files.push({ path: ".yarnrc.yml", text: "nodeLinker: pnp\n" });
      const diff = parseUnifiedDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n");
      return renamedLockfiles(diff, { files, dropped: [] }, [...rcs, ".yarnrc.yml", "x"]);
    };
    await linear(
      "links between settings files",
      (size) => String(size),
      (size) => expect(links(Number(size))).toEqual([]),
    );
  });

  it("uv.lock, and TOML strings and arrays", async () => {
    const make = (size: number) =>
      `version = 1\n${entries(
        size,
        (i) =>
          `[[package]]\nname = "p${i}"\nversion = "1.0.${i}"\nsource = { registry = "https://pypi.org/simple" }\n\n`,
      ).join("")}`;
    await linear("uv.lock", make, (text) => parsePythonLock(text, "uv"));
    await linear(
      "toml array",
      (size) => `a = [${sized('"x\\"y", ', size)}]`,
      (text) => parsePythonLock(text, "uv"),
    );
    await linear(
      "toml unclosed",
      (size) => `a = "${sized("\\\\", size)}`,
      (text) => parsePythonLock(text, "poetry"),
    );
  });

  it("requirements files with continuations, comments and options", async () => {
    await linear(
      "requirements",
      (size) => sized("pkg-a[x]>=1.0 ; python_version > '3' # c\n", size),
      parseRequirements,
    );
    await linear("continuations", (size) => `a==1 ${sized("\\\n ", size)}`, parseRequirements);
    await linear("spaces", (size) => `a${sized(" \t", size)}--x`, parseRequirements);
    // CORE-108: option lines are split like shlex and every option resolved like optparse.
    await linear(
      "options on one line",
      (size) => sized("--pre --ex 'https://x/' -ihttps://y/ ", size),
      parseRequirements,
    );
    await linear("one long option", (size) => `--${sized("x", size)}`, parseRequirements);
    await linear("unclosed quote", (size) => `--index-url "${sized('\\"x', size)}`, parseRequirements);
    await linear("backslashes", (size) => `${sized("\\", size)}x\\`, parseRequirements);
    // The line ends of pip and of uv, several statements on one line, paths and schemes.
    const hostile: Array<[string, (size: number) => string]> = [
      ["line separators", (size) => sized("\u2028a\u0085", size)],
      ["lone CRs", (size) => sized("a\r", size)],
      ["continued options", (size) => sized("--pre \\\n", size)],
      ["hashes", (size) => `a${sized(" --hash=a:b", size)}`],
      ["hashes then requirements", (size) => sized("a --hash=a:b ", size)],
      ["flags", (size) => sized("--no-index ", size)],
      ["tab before hashes", (size) => `a${sized("\t--hash=a:b", size)}!`],
      ["config settings", (size) => `a${sized(" -C a=b", size)}/`],
      ["path segments", (size) => `./${sized("a/../", size)}`],
      ["extras", (size) => `./a${sized("[", size)}]`],
      ["comment signs", (size) => sized("a#", size)],
      ["control characters", (size) => `${sized("\u0001", size)}https://x`],
      ["tabs in a scheme", (size) => `h${sized("\t", size)}ttps://x`],
      ["a long name", (size) => sized("a", size)],
      ["declarations", (size) => `#${sized("coding: ", size)}`],
      ["spaces in a declaration", (size) => `#coding:${sized(" ", size)}`],
      // uv's statements, the end of a path and environment variables.
      ["hash values on later lines", (size) => `a${sized(" --hash\n=a:b", size)}`],
      ["values on later lines", (size) => sized("-c\n\n\nx\n", size)],
      ["lines uv refuses", (size) => `a${sized("\n~ \\\n", size)}`],
      ["quoted index values", (size) => `-i ${sized("'x'\"y\"", size)}`],
      ["semicolons in a path", (size) => `./a${sized(";a ;", size)}`],
      ["open brackets and spaces", (size) => `./a${sized("[ ;", size)}`],
      ["spaces in a path", (size) => `./a${sized(" ", size)}b`],
      ["spaces and letters in a path", (size) => `./a${sized("  a", size)}`],
      ["fragments", (size) => `./a${sized("#a/", size)}`],
      ["options after a location", (size) => `./a${sized(" -C a", size)}`],
      ["variables", (size) => sized("${A}", size)],
      ["open variables", (size) => sized("${A", size)],
      ["variables in options", (size) => `--pre ${sized("${A} ", size)}`],
    ];
    for (const [label, make] of hostile) await linear(label, make, parseRequirements);
  });

  it("the includes of requirements files", async () => {
    const graph = (files: Record<string, string>) => {
      const texts = Object.entries(files).map(([path, text]) => ({ path, text }));
      const change = {
        path: "requirements.txt",
        oldPath: "requirements.txt",
        status: "added" as const,
        addedLines: [1],
      };
      const sources = { base: { files: [], dropped: [] }, head: { files: texts, dropped: [] } };
      return requirementGraph([change], Object.keys(files), sources);
    };
    const one = (text: string) => graph({ "requirements.txt": text, "a/b.in": "" });
    await linear("one include many times", (size) => sized("-r a/b.in\n", size), one);
    await linear("many includes", (size) => entries(size, (i) => `-r p${i}.in\n`).join(""), one);
    await linear("long paths", (size) => sized(`-r ${"a/".repeat(2000)}b\n`, size), one);
    await linear("one long path", (size) => `-r ${sized("a/../", size)}b.in`, one);
    const distinct = (size: number) => entries(size, (i) => `-r ${"a/".repeat(2000)}p${i}\n`).join("");
    await linear("many long paths", distinct, one);
    const deep = `${"d/".repeat(1000)}requirements.txt`;
    const fromDeep = (text: string) => graph({ "requirements.txt": `-r ${deep}\n`, [deep]: text });
    await linear(
      "many includes from a deep directory",
      (size) => entries(size, (i) => `-r p${i}\n`).join(""),
      fromDeep,
    );
    const chain = (text: string) => {
      const files = text.split("\n").map((line, i) => [i === 0 ? "requirements.txt" : `p${i}.in`, line]);
      return graph(Object.fromEntries(files));
    };
    await linear("a chain of files", (size) => entries(size, (i) => `-r p${i + 1}.in`).join("\n"), chain);
  });

  // CORE-115: package.json override fields; a long parent key over many nested leaves must not be copied into each leaf.
  it("package.json overrides, resolutions and pnpm.overrides", async () => {
    const leaves = (size: number) =>
      entries(size, (i) => `"p${i}":"github:a/b",`)
        .join("")
        .slice(0, -1);
    await linear(
      "long parent key",
      (size) => `{"overrides":{"${"k".repeat(size / 2)}":{${leaves(size / 2)}}}}`,
      parseNpmManifest,
    );
    await linear(
      "flat fields",
      (size) =>
        `{"overrides":{${leaves(size / 3)}},"resolutions":{${leaves(size / 3)}},"pnpm":{"overrides":{${leaves(size / 3)}}}}`,
      parseNpmManifest,
    );
    await linear(
      "selectors",
      (size) => `{"pnpm":{"overrides":{"${sized("a@>", size)}":"1"}},"resolutions":{"${sized("@a/", size)}":"1"}}`,
      parseNpmManifest,
    );
  });

  // CORE-100: a lockfile may now be 32 MiB, so the whole path a large pnpm-lock.yaml takes through check() (both sides
  // read, the entries compared, the report built) must stay linear too, at a size of megabytes, not only the parser.
  it("a pnpm-lock.yaml judged end to end through check(), at 512 KiB and 2 MiB a side", async () => {
    const lock = (size: number) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n\npackages:\n\n${entries(
        size,
        (i) => `  p${i}@1.0.${i}:\n    resolution: {integrity: sha512-${"B".repeat(86)}==}\n\n`,
      ).join("")}`;
    const judged = (size: number) => {
      const base = lock(size);
      const head = `${base}  from-git@https://codeload.github.com/o/r/tar.gz/0123456789abcdef0123456789abcdef01234567:\n    resolution: {tarball: https://codeload.github.com/o/r/tar.gz/0123456789abcdef0123456789abcdef01234567}\n`;
      return () =>
        check({
          version: "0.1.0",
          coverage: { missingFile: "coverage/lcov.info" },
          diff: {
            text: "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1,0 +2 @@\n+x\n",
          },
          repoRoot: "/r",
          threshold: null,
          repoFiles: ["pnpm-lock.yaml"],
          dependencySources: {
            base: { files: [{ path: "pnpm-lock.yaml", text: base }], dropped: [] },
            head: { files: [{ path: "pnpm-lock.yaml", text: head }], dropped: [] },
          },
        });
    };
    const small = judged(524_288);
    const large = judged(2_097_152);
    const warm = large();
    expect(warm.dependencies?.unread, "control: the lockfile is read").toBeUndefined();
    expect(warm.dependencies?.signals.map((s) => s.id)).toEqual(["D05"]);
    small();
    let slowest = 0;
    const timed = (run: () => unknown) => () => {
      const start = threadCpuMs();
      run();
      slowest = Math.max(slowest, threadCpuMs() - start);
    };
    const growth = await measureGrowth(timed(small), timed(large));
    expect(slowest, "check(): the slowest call finishes within 15 s of CPU time").toBeLessThan(15_000);
    expect(growth.ratio, `check() on a pnpm-lock.yaml: ${growth.detail}`).toBeLessThan(8);
  });

  it("refuses a long time string before matching it", () => {
    expect(parseIsoTime(`2024-01-01T00:00:00.${"1".repeat(100_000)}Z`)).toBeNull();
  });

  it("the workspace links of a pnpm lockfile with a long importer key, or one long link", async () => {
    const lockfile = (key: string, links: string[]) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  ${key}:\n    dependencies:\n${links.join("")}`;
    const manyLinks = (size: number) => entries(size, (i) => `      p${i}: link:../x${i}\n`);
    const read = (text: string) => {
      const lock = parsePnpmLock(text);
      if (lock === null) throw new Error("the lockfile did not parse");
      return workspaceLinks("pnpm-lock.yaml", lock);
    };
    const half = (size: number) => lockfile(sized("a/", size / 2), manyLinks(size / 2));
    await linear("half the file one key", half, read);
    const longKey = (size: number) => lockfile(`${"a/".repeat(1_999)}ab`, manyLinks(size));
    expect(read(longKey(SMALL))?.links.get("p0")).toEqual(new Set([`${"a/".repeat(1_999)}x0`]));
    await linear("a 4,000-character key", longKey, read);
    const longLink = (size: number) =>
      lockfile("app", [`      p: link:${"x/".repeat(size / 4)}${"a/../".repeat(size / 10)}\n`]);
    await linear("one long link", longLink, read);
  });

  it("the lookup plan over many members, links and added dependencies", async () => {
    // One member adds every other as a range: each is a link to prove, and none may cost a scan of the lockfile.
    const settings = resolveDependencySettings({ input: "lookup" });
    const make = (size: number) => String(Math.ceil(size / 250));
    const cases = new Map<string, () => unknown>();
    const read = (text: string) => {
      let plan = cases.get(text);
      if (plan === undefined) {
        const ids = Array.from({ length: Number(text) }, (_, i) => i);
        const manifest = (deps: string) => `{"name":"app","dependencies":{${deps}}}`;
        const deps = ids.map((i) => `"p${i}":"^1.0.0"`).join(",");
        const lock = `{"lockfileVersion":3,"packages":{"app":{"dependencies":{${deps}}},${ids
          .map((i) => `"m/p${i}":{"version":"1.0.0"},"node_modules/p${i}":{"resolved":"m/p${i}","link":true}`)
          .join(",")}}}`;
        const diff = parseUnifiedDiff(
          ["app/package.json", "package-lock.json"]
            .map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`)
            .join(""),
        );
        const files = (deps: string) => [
          { path: "app/package.json", text: manifest(deps) },
          { path: "package-lock.json", text: lock },
        ];
        const sources = { base: { files: files(""), dropped: [] }, head: { files: files(deps), dropped: [] } };
        const siblings = {
          files: ids.map((i) => ({ path: `m/p${i}/package.json`, text: `{"name":"p${i}","version":"1.0.0"}` })),
          dropped: [],
        };
        const tracked = ["app/package.json", "package-lock.json", ...siblings.files.map((file) => file.path)];
        plan = () => planDependencyLookups(diff, sources, tracked, settings, siblings);
        cases.set(text, plan);
        expect(plan()).toEqual({ planned: [], overCap: 0 });
      }
      return plan();
    };
    await linear("sibling plan", make, read);
  });
});
