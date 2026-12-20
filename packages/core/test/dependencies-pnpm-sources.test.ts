import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { lockChanges } from "../src/dependencies/compare.js";
import { parsePnpmLock, pnpmKeyParts } from "../src/dependencies/pnpmLock.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// Three places where pnpm-lock.yaml says what is installed and the reader took its word: a tool pnpm downloads itself (a
// `runtime:` key), which is one only when the name and the archive belong together; a `link:`, which is normal only to a
// project of the workspace or to the directory the manifest asks for; and the name in an old key with peers.

const INT = "sha512-AA==";
const OUT = "https://files.example/evil-pkg-1.0.0.tgz";
const ARCHIVE_OUT = "resolved from a tool archive URL outside the allowed registries";
const URL_OUT = "resolved from a URL outside the allowed registries";
const FILE_OUT = "resolved from a local file";
const HASH = "the same version has a different integrity hash than at the merge base";
const HOST: DependencySettingsLayers = { allowedHosts: ["files.example"] };

function added(text: string, settings?: DependencySettingsLayers): CheckInput {
  return {
    ...dependencyCase("pnpm-sources"),
    diff: {
      text: "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\nnew file mode 100644\n--- /dev/null\n+++ b/pnpm-lock.yaml\n@@ -0,0 +1 @@\n+x\n",
    },
    repoFiles: ["pnpm-lock.yaml"],
    dependencySources: {
      base: { files: [], dropped: [] },
      head: { files: [{ path: "pnpm-lock.yaml", text }], dropped: [] },
    },
    ...(settings === undefined ? {} : { dependencySettings: settings }),
  };
}

/** The D05 details of a change that adds `text` as a pnpm-lock.yaml, or `unread` when the check fails on it. */
function judged(text: string, settings?: DependencySettingsLayers): string[] | "unread" {
  const report = run(added(text, settings));
  if (report.dependencies?.unread !== undefined) return "unread";
  return (report.dependencies?.signals ?? []).filter((s) => s.id === "D05").map((s) => s.detail);
}

describe("pnpm-lock.yaml sources (fixtures/dependencies/pnpm-sources)", () => {
  const report = run(dependencyCase("pnpm-sources"));

  it("must trigger: an archive, a name or a hash that is not the runtime's, and a link to a folder nothing asks for", () => {
    expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.name, s.detail])).toEqual([
      ["D04", "runtime-integrity/pnpm-lock.yaml", "node", HASH],
      ["D05", "link-folder/pnpm-lock.yaml", "corp-ui", FILE_OUT],
      ["D05", "link-inner-folder/pnpm-lock.yaml", "inner", FILE_OUT],
      ["D05", "link-inner-override-other/pnpm-lock.yaml", "inner", FILE_OUT],
      ["D05", "link-redirected/pnpm-lock.yaml", "corp-ui", FILE_OUT],
      ["D05", "link-two-sections/pnpm-lock.yaml", "corp-ui", FILE_OUT],
      ["D05", "link-workspace-folder/pnpm-lock.yaml", "corp-ui", FILE_OUT],
      ["D05", "link-workspace-path/pnpm-lock.yaml", "corp-ui", FILE_OUT],
      ["D05", "registry-github/pnpm-lock.yaml", "corp-kit", URL_OUT],
      ["D05", "registry-jsr/pnpm-lock.yaml", "@jsr/std__path", URL_OUT],
      ["D05", "runtime-name/pnpm-lock.yaml", "evil-pkg", ARCHIVE_OUT],
      ["D05", "runtime-url/pnpm-lock.yaml", "node", ARCHIVE_OUT],
    ]);
    expect(report.dependencies?.unread).toEqual(
      ["link-flow", "link-list"].map((name) => ({ path: `${name}/pnpm-lock.yaml`, reason: "unparsable" })),
    );
    expect(report.verdict).toBe("fail");
    // Each points at its own line: the package, the link, or the one archive that is off.
    const text = (path: string) => {
      const head = (dependencyCase("pnpm-sources").dependencySources as TestSources).head;
      return ("files" in head ? head.files : []).find((file) => file.path === path)?.text.split("\n") ?? [];
    };
    const lines = report.dependencies?.signals.map((s) => text(s.path)[(s.line ?? 0) - 1]?.trim());
    expect(lines).toEqual([
      "node@runtime:24.6.0:",
      "corp-ui:",
      "inner: link:shims/inner",
      "inner: link:vendor/inner",
      "corp-ui:",
      "corp-ui:",
      "corp-ui:",
      "corp-ui:",
      "corp-kit@gh:1.0.0:",
      "'@jsr/std__path@1.0.0':",
      "url: https://nodejs.org/download/release/v24.6.0/node-v24.6.0-linux-x64.tar.gz",
      `url: ${OUT}`,
    ]);
  });

  it("must not trigger: a runtime as pnpm writes it, workspace links, and links the manifest or an override asks for", () => {
    const paths = [...(report.dependencies?.signals ?? []), ...(report.dependencies?.unread ?? [])].map((s) => s.path);
    expect(paths.filter((path) => path.includes("control"))).toEqual([]);
  });
});

describe("a tool pnpm downloads itself", () => {
  const lock = (key: string, resolution: string) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n  ${key}:\n    resolution: ${resolution}\n    version: 1.0.0\n\nsnapshots:\n\n  ${key}: {}\n`;
  const binary = (url: string) => `{type: binary, archive: zip, bin: x, integrity: ${INT}, url: '${url}'}`;
  const GITHUB = "https://github.com";
  const DENO = `${GITHUB}/denoland/deno/releases/download`;
  const BUN = `${GITHUB}/oven-sh/bun/releases/download`;
  const NODE = "https://nodejs.org/download";
  const MUSL = "https://unofficial-builds.nodejs.org/download/release";

  it("is accepted with the archives pnpm writes for node, deno and bun", () => {
    for (const [key, url] of [
      ["node@runtime:24.6.0", `${NODE}/release/v24.6.0/node-v24.6.0-linux-x64.tar.gz`],
      ["node@tool:24.6.0", `${NODE}/release/v24.6.0/node-v24.6.0-win-arm64.zip`],
      ["node@runtime:25.0.0-rc.1", `${NODE}/rc/v25.0.0-rc.1/node-v25.0.0-rc.1-darwin-arm64.tar.gz`],
      [
        "node@runtime:25.0.0-nightly2026010203",
        `${NODE}/nightly/v25.0.0-nightly2026010203/node-v25.0.0-nightly2026010203-linux-x64.tar.gz`,
      ],
      ["node@runtime:24.6.0", `${MUSL}/v24.6.0/node-v24.6.0-linux-x64-musl.tar.gz`],
      ["deno@runtime:2.4.0", `${DENO}/v2.4.0/deno-x86_64-unknown-linux-gnu.zip`],
      ["bun@runtime:1.2.0", `${BUN}/bun-v1.2.0/bun-linux-x64-musl.zip`],
    ] as const) {
      expect(judged(lock(key, binary(url))), url).toEqual([]);
    }
  });

  it("is D05 with any other name, version or URL", () => {
    const node = `${NODE}/release/v24.6.0/node-v24.6.0-linux-x64.tar.gz`;
    for (const [key, url] of [
      ["evil-pkg@runtime:1.0.0", OUT],
      ["evil-pkg@runtime:24.6.0", node],
      ["'@s/node@runtime:24.6.0'", node],
      ["node@runtime:24.6.1", node],
      ["node@runtime:24.6.0", OUT],
      ["node@aqua:24.6.0", node],
      ["node@runtime:24.6.0", node.replace("https:", "http:")],
      ["node@runtime:24.6.0", node.replace("nodejs.org", "nodejs.org.files.example")],
      ["node@runtime:24.6.0", node.replace("nodejs.org", "nodejs.org@files.example")],
      ["node@runtime:24.6.0", node.replace("release/", "x/")],
      ["node@runtime:24.6.0", node.replace("linux-x64", "linux/../x64")],
      ["node@runtime:24.6.0", node.replace("linux-x64", "linux%2fx64")],
      ["node@runtime:24.6.0", `${NODE}/release/v24.6.0/node-v24.6.0-.tar.gz`],
      ["node@runtime:24.6.0", `${node}#.zip`],
      ["node@runtime:24.6.0", `${MUSL}/v24.6.0/node-v24.6.0-linux-x64.tar.gz`],
      ["deno@runtime:2.4.0", `${GITHUB}/evil/deno/releases/download/v2.4.0/deno-x86_64-unknown-linux-gnu.zip`],
      // A version that climbs out of the release path names another repository.
      ["deno@runtime:2.4.0/../../../../evil/x", `${DENO}/v2.4.0/../../../../evil/x/deno-x.zip`],
      ["bun@runtime:1.2.0", `${BUN}/bun-v1.1.0/bun-linux-x64.zip`],
      ["bun@runtime:1.2.0", `${DENO}/v1.2.0/deno-x86_64-unknown-linux-gnu.zip`],
      ["tool@gh-release:1.0.0", `${GITHUB}/a/b/releases/download/v1.0.0/x.zip`],
    ] as const) {
      expect(judged(lock(key, binary(url))), `${key} ${url}`).toEqual([ARCHIVE_OUT]);
    }
    expect(judged(lock("x@crate:1.0.0", `{type: crate, integrity: ${INT}}`))).toEqual([URL_OUT]);
  });

  it("is accepted from an allowed host, and only when every archive is", () => {
    expect(judged(lock("node@runtime:24.6.0", binary(OUT)), HOST)).toEqual([]);
    const variant = (url: string) => `        - resolution:\n            type: binary\n            url: ${url}\n`;
    const list = (...urls: string[]) =>
      lock("node@runtime:24.6.0", `\n      type: variations\n      variants:\n${urls.map(variant).join("")}`);
    expect(judged(list(OUT, OUT), HOST)).toEqual([]);
    expect(judged(list(OUT, "https://other.example/x.zip"), HOST)).toEqual([ARCHIVE_OUT]);
    expect(judged(list(OUT, OUT))).toEqual([ARCHIVE_OUT]); // One finding per package.
  });

  it("is unread when an archive is not one the reader can judge", () => {
    const key = "node@runtime:24.6.0";
    for (const resolution of [
      "{type: variations}",
      "{type: variations, variants: []}",
      `{type: variations, variants: [{resolution: ${binary(OUT)}}]}`,
      "\n      type: variations\n      variants: {}",
      "\n      type: variations\n      variants:\n        - x",
      "\n      type: variations\n      variants:\n        - resolution: {type: binary}",
      `\n      type: variations\n      variants:\n        - resolution: {tarball: '${OUT}'}`,
      `\n      type: variations\n      variants:\n        - resolution:\n            type: binary\n            url:\n              - ${OUT}`,
      `\n      type: variations\n      variants:\n        - resolution: {type: binary, url: '${OUT}', integrity: {a: b}}`,
      `\n      type: variations\n      variants:\n      - resolution: {type: binary, url: '${OUT}'}`,
      "{type: other}",
    ]) {
      expect(judged(lock(key, resolution)), resolution).toBe("unread");
    }
    expect(judged(lock("evil-pkg@1.0.0", "{type: variations}"))).toBe("unread");
  });
});

describe("a link in pnpm-lock.yaml", () => {
  const importer = (dir: string, deps: string, more = "") => `  ${dir}:\n${more}    dependencies:\n${deps}\n`;
  const dep = (specifier: string, link: string) =>
    `      corp-ui:\n        specifier: ${specifier}\n        version: link:${link}\n`;
  const lock = (importers: string, more = "") => `lockfileVersion: '9.0'\n\n${more}importers:\n\n${importers}`;

  it("is normal to another project, whatever the path from the one that links it", () => {
    const ui = "  packages/ui: {}\n";
    expect(judged(lock(importer(".", dep("^1.0.0", "packages/ui")) + ui))).toEqual([]);
    expect(judged(lock(importer("apps/web", dep("'*'", "../../packages/ui")) + ui))).toEqual([]);
    expect(judged(lock(`${importer("apps/web", dep("'*'", "../.."))}  .: {}\n`))).toEqual([]);
    expect(
      judged(lock(`${importer("packages/a", dep("'catalog:'", "../../../other/ui"))}  ../other/ui: {}\n`)),
    ).toEqual([]);
    // The directory a project publishes is what its dependents link.
    const published = importer(
      "packages/ui",
      "      a:\n        specifier: 1.0.0\n        version: 1.0.0\n",
      "    publishDirectory: dist\n",
    );
    expect(judged(lock(importer("apps/web", dep("^1.0.0", "../../packages/ui/dist")) + published))).toEqual([]);
  });

  it("is normal to the directory that `link:`, `file:` or a path in the manifest names, which is D05 there, and to no other", () => {
    for (const specifier of [
      "link:vendor/ui",
      "link:./vendor//ui/",
      "file:vendor/ui",
      "./vendor/ui",
      "./apps/.././vendor/ui",
      "'link:vendor\\ui'",
      "link:apps/../vendor/ui",
    ]) {
      const at = (path: string) => lock(`${importer(".", dep(specifier, path))}  packages/a: {}\n`);
      expect(judged(at("vendor/ui")), specifier).toEqual([]);
      for (const other of ["vendor/evil", "../vendor/ui", "/vendor/ui", "vendor/ui/dist"]) {
        expect(judged(at(other)), `${specifier} ${other}`).toEqual([FILE_OUT]);
      }
    }
    // A path that is one part only.
    expect(judged(lock(importer("apps/web", dep("..", ".."))))).toEqual([]);
    expect(judged(lock(importer("apps/web", dep("..", "../evil"))))).toEqual([FILE_OUT]);
    expect(judged(lock(importer(".", dep(".hidden", ".hidden"))))).toEqual([]);
    expect(judged(lock(importer(".", dep(".hidden", "vendor/ui"))))).toEqual([FILE_OUT]);
    // The path is read from the project's own directory.
    expect(judged(lock(importer("apps/web", dep("link:../ui", "../ui"))))).toEqual([]);
    expect(judged(lock(importer("apps/web", dep("link:../ui", "ui"))))).toEqual([FILE_OUT]);
    expect(judged(lock(importer(".", dep("link:/opt/ui", "/opt/ui"))))).toEqual([]);
    expect(judged(lock(importer(".", dep("link:/opt/ui", "opt/ui"))))).toEqual([FILE_OUT]);
  });

  it("is D05 where the manifest asks for a path in the workspace and the folder is no project", () => {
    // pnpm links the folder whether or not the workspace lists it, and the manifest has no finding for `workspace:`.
    const ui = "  packages/ui: {}\n";
    for (const [specifier, path] of [
      ["workspace:./packages/ui", "packages/ui"],
      ["workspace:packages/../packages/ui", "packages/ui"],
      ["'workspace:.\\packages\\ui'", "packages/ui"],
    ] as const) {
      expect(judged(lock(importer(".", dep(specifier, path)) + ui)), specifier).toEqual([]);
    }
    expect(
      judged(lock(`${importer("apps/web", dep("workspace:../../packages/ui", "../../packages/ui"))}${ui}`)),
    ).toEqual([]);
    for (const [specifier, path] of [
      ["workspace:./vendor/ui", "vendor/ui"],
      ["workspace:../ui", "../ui"],
      ["workspace:.hidden/ui", ".hidden/ui"],
      ["workspace:/opt/ui", "/opt/ui"],
      ["workspace:~/ui", "vendor/ui"],
      ["'workspace:.\\vendor\\ui'", "vendor/ui"],
      ["workspace:C:/ui", "vendor/ui"],
    ] as const) {
      expect(judged(lock(importer(".", dep(specifier, path)) + ui)), specifier).toEqual([FILE_OUT]);
      // Also where the lockfile lists one project only.
      expect(judged(lock(importer(".", dep(specifier, path)))), specifier).toEqual([FILE_OUT]);
    }
    const tilde = lock(importer(".", dep("workspace:~", "../ui")));
    expect(judged(tilde)).toEqual([]); // A range.
  });

  it("is D05 where the manifest asks for a project of the workspace and the folder is none", () => {
    const ui = "  packages/ui: {}\n";
    for (const specifier of ["workspace:*", "workspace:^1.0.0", "workspace:ui@*"]) {
      expect(judged(lock(importer(".", dep(specifier, "packages/ui")) + ui)), specifier).toEqual([]);
      expect(judged(lock(importer(".", dep(specifier, "vendor/ui")) + ui)), specifier).toEqual([FILE_OUT]);
    }
    // With a lockfile for each project (`shared-workspace-lockfile: false`), the others are in none of it.
    expect(judged(lock(importer(".", dep("workspace:*", "../ui"))))).toEqual([]);
    expect(judged(lock(importer(".", dep("^1.0.0", "../ui"))))).toEqual([FILE_OUT]);
    // A project publishes a directory of its own, not one beside it.
    const published = (directory: string) => importer("packages/ui", "", `    publishDirectory: ${directory}\n`);
    const to = (path: string, directory: string) =>
      judged(lock(importer(".", dep("workspace:*", path)) + published(directory)));
    expect(to("packages/ui/dist", "dist")).toEqual([]);
    expect(to("vendor/ui", "../../vendor/ui")).toEqual([FILE_OUT]);
    expect(to("packages/ui-evil", "../ui-evil")).toEqual([FILE_OUT]);
  });

  it("is judged in every section that lists it, with the specifier beside it", () => {
    const both = (first: string, second: string, section = "devDependencies") =>
      lock(`${importer(".", first)}    ${section}:\n${second}\n  packages/ui: {}\n`);
    const good = dep("1.0.0", "packages/ui");
    const bad = dep("1.0.0", "vendor/ui");
    for (const section of ["devDependencies", "optionalDependencies"]) {
      expect(judged(both(good, good, section))).toEqual([]);
      expect(judged(both(bad, good, section))).toEqual([FILE_OUT]);
      expect(judged(both(good, bad, section))).toEqual([FILE_OUT]);
      expect(judged(both(bad, dep("link:vendor/ui", "vendor/ui"), section))).toEqual([FILE_OUT]);
    }
    // Two directories for one name show no workspace package to the lookups either.
    expect(parsePnpmLock(both(good, bad))?.unlinked).toEqual(new Set(["corp-ui"]));
    expect(parsePnpmLock(both(good, good))?.unlinked).toEqual(new Set());
  });

  it("is unread where the reader does not see what an importer or a package depends on", () => {
    const flow = "{corp-ui: {specifier: 1.0.0, version: 'link:vendor/ui'}}";
    const snapshot = (deps: string) =>
      `${lock("  .: {}\n")}\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: ${INT}}\n\nsnapshots:\n\n  a@1.0.0: ${deps}\n`;
    for (const text of [
      lock(`  .:\n    dependencies: ${flow}\n`),
      lock(`  .: {dependencies: ${flow}}\n`),
      `lockfileVersion: '9.0'\n\nimporters: {.: {dependencies: ${flow}}}\n`,
      `lockfileVersion: '9.0'\n\nimporters: [{dependencies: ${flow}}]\n`,
      `lockfileVersion: 5.4\n\nspecifiers: {corp-ui: 1.0.0}\n\ndependencies: {corp-ui: {version: 'link:vendor/ui'}}\n`,
      lock(importer(".", "      corp-ui:\n        specifier: 1.0.0\n        version:\n          a: link:vendor/ui\n")),
      lock(importer(".", "      corp-ui:\n        specifier: {a: b}\n        version: link:vendor/ui\n")),
      snapshot("{dependencies: {inner: 'link:vendor/ui'}}"),
      snapshot("{optionalDependencies: {inner: 'link:vendor/ui'}}"),
      snapshot("{}").replace(`    resolution: {integrity: ${INT}}\n`, `$&    dependencies: {a: {b: 'link:x'}}\n`),
      // A message on several lines is read only as the field of a package, not as what a package called so resolves to.
      `lockfileVersion: 5.4\n\nspecifiers:\n  deprecated: 1.0.0\n\ndependencies:\n  deprecated: |-\n    link:vendor/ui\n`,
      snapshot("\n    dependencies:\n      deprecated: |-\n        link:vendor/ui"),
      snapshot("\n    deprecated: |-\n      link:vendor/ui"),
      // A list in place of a mapping: pnpm takes the positions for the names, and links `node_modules/0`.
      ...["dependencies", "optionalDependencies"].flatMap((section) => [
        snapshot(`\n    ${section}:\n      - link:vendor/ui`),
        snapshot(`\n    ${section}:\n    - link:vendor/ui`),
        snapshot(`\n    ${section}: [link:vendor/ui]`),
        snapshot(`\n    ${section}:\n      -\n        link: vendor/ui`),
        lock(`  .:\n    ${section}:\n      - specifier: 1.0.0\n        version: link:vendor/ui\n`),
        lock(`  .:\n    ${section}:\n      corp-ui:\n        - link:vendor/ui\n`),
        lock(`  .:\n    ${section}:\n      corp-ui:\n        version:\n          - link:vendor/ui\n`),
        `lockfileVersion: 5.4\n\n${section}:\n  - link:vendor/ui\n`,
      ]),
      `lockfileVersion: 5.4\n\nspecifiers:\n  - 1.0.0\n\ndependencies:\n  corp-ui: link:vendor/ui\n`,
      lock(`  - dependencies:\n      corp-ui:\n        specifier: 1.0.0\n        version: link:vendor/ui\n`),
      lock(`  .:\n    - dependencies:\n        corp-ui: link:vendor/ui\n`),
      ...["packages", "snapshots"].flatMap((section) => [
        `lockfileVersion: '9.0'\n\n${section}:\n  - dependencies:\n      a: link:vendor/ui\n`,
        `lockfileVersion: '9.0'\n\n${section}:\n  a@1.0.0:\n    - dependencies:\n        a: link:vendor/ui\n`,
      ]),
      "lockfileVersion: '9.0'\n\noverrides:\n  - link:vendor/ui\n",
      `lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution:\n      - tarball: ${OUT}\n`,
      `lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: ${INT}}\n    name:\n      - b\n`,
      // A list and keys under one key, in either order.
      lock("  .:\n    dependencies:\n      - a\n      corp-ui: link:vendor/ui\n"),
      lock("  .:\n    dependencies:\n      corp-ui: 1.0.0\n      - a\n"),
    ]) {
      expect(judged(text), text).toBe("unread");
    }
    // Lists in other fields are read, also at the indentation of their key.
    const listed = `    resolution: {integrity: ${INT}}\n    cpu: [x64]\n    os:\n    - linux\n    - darwin\n    transitivePeerDependencies:\n      - react\n`;
    expect(
      judged(`lockfileVersion: '9.0'\n\nignoredOptionalDependencies:\n  - x\n\npackages:\n\n  a@1.0.0:\n${listed}`),
    ).toEqual([]);
    // The same on one line where the reader does see it.
    expect(judged(lock(importer(".", "      corp-ui: {specifier: 1.0.0, version: 'link:vendor/ui'}\n")))).toEqual([
      FILE_OUT,
    ]);
    expect(judged(snapshot("\n    dependencies: {inner: 'link:vendor/ui'}"))).toEqual([FILE_OUT]);
  });

  it("is D05 to any other folder", () => {
    for (const path of ["vendor/ui", "../ui", "packages/ui/src", "/tmp/ui", ".//vendor/ui", "packages/ui/../../x"]) {
      expect(judged(lock(`${importer(".", dep("^1.0.0", path))}  packages/ui: {}\n`)), path).toEqual([FILE_OUT]);
    }
    const old = (version: string) =>
      `lockfileVersion: ${version}\n\nspecifiers:\n  corp-ui: 1.0.0\n\ndependencies:\n  corp-ui: link:vendor/ui\n`;
    expect(judged(old("5.4"))).toEqual([FILE_OUT]);
  });

  it("is D05 to a folder whose name ends in a space YAML does not cut, beside a project of that name", () => {
    const ui = "  packages/ui: {}\n";
    for (const space of ["\u00a0", "\ufeff", "\u2003", "\u2028", "\u3000"]) {
      const label = JSON.stringify(space);
      expect(judged(lock(importer(".", dep("1.0.0", `packages/ui${space}`)) + ui)), label).toEqual([FILE_OUT]);
      expect(judged(lock(importer(".", dep("1.0.0", "packages/ui")) + ui.replace(":", `${space}:`))), label).toEqual([
        FILE_OUT,
      ]);
      const name = `      corp-ui:\n        specifier: 1.0.0\n        ${space}version: link:vendor/ui\n`;
      expect(parsePnpmLock(lock(importer(".", name)))?.unlinked, label).toEqual(new Set(["corp-ui"]));
    }
    expect(judged(lock(importer(".", dep("1.0.0", "packages/ui \t")) + ui))).toEqual([]);
  });

  it("is judged in a package's dependencies too, from the lockfile's directory", () => {
    const inner = (path: string, section = "dependencies") =>
      `  a@1.0.0:\n    ${section}:\n      inner: link:${path}\n      other: 1.0.0\n`;
    const of = (snapshot: string, more = "") =>
      lock(
        `  .: {}\n\n  packages/ui: {}\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: ${INT}}\n\nsnapshots:\n\n${snapshot}`,
        more,
      );
    expect(judged(of(inner("packages/ui")))).toEqual([]);
    expect(judged(of(inner("vendor/ui")))).toEqual([FILE_OUT]);
    expect(judged(of(inner("vendor/ui", "optionalDependencies")))).toEqual([FILE_OUT]);
    for (const selector of ["inner", "inner@^1", "a>inner", "a@1>inner@<2"]) {
      const overrides = (spec: string) => `overrides:\n  ${selector}: ${spec}\n\n`;
      expect(judged(of(inner("shims/inner"), overrides("link:shims/inner"))), selector).toEqual([]);
      expect(judged(of(inner("vendor/inner"), overrides("link:shims/inner"))), selector).toEqual([FILE_OUT]);
      expect(judged(of(inner("shims/inner"), overrides("1.0.0"))), selector).toEqual([FILE_OUT]);
    }
    expect(judged(of(inner("shims/inner"), "overrides:\n  inner>a: link:shims/inner\n\n"))).toEqual([FILE_OUT]);
    // One folder that several packages link is one finding.
    expect(judged(of(`${inner("vendor/ui")}  b@1.0.0:\n    dependencies:\n      inner: link:vendor/ui\n`))).toEqual([
      FILE_OUT,
    ]);
  });

  it("is not judged again when the merge base had it, and keeps the name out of the lookups", () => {
    const text = lock(importer(".", dep("^1.0.0", "vendor/ui")));
    const input = added(text);
    const files = [{ path: "pnpm-lock.yaml", text }];
    const same = {
      ...input,
      diff: {
        text: "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@\n-a\n+b\n",
      },
      dependencySources: { base: { files, dropped: [] }, head: { files, dropped: [] } },
    };
    expect(run(same).dependencies?.signals).toEqual([]);
    expect(parsePnpmLock(text)?.entries.map((e) => [e.name, e.source.kind])).toEqual([["corp-ui", "file"]]);
  });
});

describe("a link of a package to what a project links", () => {
  const lock = (importers: string, snapshot: string) =>
    `lockfileVersion: '9.0'\n\nimporters:\n\n${importers}\npackages:\n\n  plugin@1.0.0:\n    resolution: {integrity: ${INT}}\n\nsnapshots:\n\n  plugin@1.0.0(kit@x):\n    dependencies:\n${snapshot}`;
  const importer = (dir: string, specifier: string, link: string) =>
    `  ${dir}:\n    dependencies:\n      kit:\n        specifier: ${specifier}\n        version: link:${link}\n\n`;
  const kit = (path: string, name = "kit") => `      ${name}: link:${path}\n`;

  it("is normal: pnpm gives a peer the copy that the project beside the package links", () => {
    expect(judged(lock(importer(".", "link:./vendor/kit", "vendor/kit"), kit("vendor/kit")))).toEqual([]);
    // A project's link is relative to the project, a package's to the lockfile.
    expect(judged(lock(importer("apps/web", "link:../../vendor/kit", "../../vendor/kit"), kit("vendor/kit")))).toEqual(
      [],
    );
    expect(judged(lock(importer(".", "workspace:*", "../kit"), kit("../kit")))).toEqual([]);
  });

  it("is D05 to another folder, under another name, or where the project's own link is D05", () => {
    const declared = importer(".", "link:./vendor/kit", "vendor/kit");
    expect(judged(lock(declared, kit("vendor/evil")))).toEqual([FILE_OUT]);
    expect(judged(lock(declared, kit("vendor/kit", "react")))).toEqual([FILE_OUT]);
    expect(
      judged(lock(importer("apps/web", "link:../../vendor/kit", "../../vendor/kit"), kit("../../vendor/kit"))),
    ).toEqual([FILE_OUT]);
    // Both link the same folder from the same place: one finding.
    expect(judged(lock(importer(".", "1.0.0", "vendor/kit"), kit("vendor/kit")))).toEqual([FILE_OUT]);
    expect(judged(lock(importer(".", "workspace:./vendor/kit", "vendor/kit"), kit("vendor/kit")))).toEqual([FILE_OUT]);
    expect(judged(lock(importer("apps/web", "1.0.0", "../../vendor/kit"), kit("vendor/kit")))).toEqual([
      FILE_OUT,
      FILE_OUT,
    ]);
  });
});

describe("a registry built into pnpm", () => {
  const lock = (key: string, resolution = `{integrity: ${INT}}`, more = "") =>
    `lockfileVersion: '9.0'\n\npackages:\n\n  '${key.split("(", 1)[0]}':\n    resolution: ${resolution}\n${more}\nsnapshots:\n\n  '${key}': {}\n`;
  const on = (host: string): DependencySettingsLayers => ({ allowedHosts: [host] });

  it("is judged as its host when the key names it and nothing else says where the package is from", () => {
    for (const [key, host] of [
      ["x@gh:1.0.0", "npm.pkg.github.com"],
      ["@s/x@gh:1.0.0-rc.1", "npm.pkg.github.com"],
      ["x@gh:1.0.0(react@17.0.2)", "npm.pkg.github.com"],
      ["@jsr/std__path@1.0.0", "npm.jsr.io"],
      ["@jsr/std__path@1.0.0(react@17.0.2)", "npm.jsr.io"],
      // A name that looks like a version.
      ["@o/1.2.3@gh:1.0.0", "npm.pkg.github.com"],
      ["@o/1.2.3_x@gh:1.0.0", "npm.pkg.github.com"],
      ["1.2.3@gh:1.0.0", "npm.pkg.github.com"],
      ["o/1.2.3_x@gh:1.0.0", "npm.pkg.github.com"],
      ["@jsr/1.2.3@1.0.0", "npm.jsr.io"],
      ["@jsr/1.2.3_x@1.0.0", "npm.jsr.io"],
    ] as const) {
      expect(judged(lock(key)), key).toEqual([URL_OUT]);
      expect(judged(lock(key), on(host)), key).toEqual([]);
      expect(judged(lock(key), HOST), key).toEqual([URL_OUT]);
      // A tarball beside it is what pnpm downloads.
      expect(judged(lock(key, `{integrity: ${INT}, tarball: ${OUT}}`), on(host)), key).toEqual([URL_OUT]);
    }
    // A package that only `snapshots` lists.
    expect(judged("lockfileVersion: '9.0'\n\nsnapshots:\n\n  x@gh:1.0.0: {}\n")).toEqual([URL_OUT]);
  });

  it("is unread beside a `registry`, which only an older pnpm asks, so the two disagree", () => {
    for (const key of ["x@gh:1.0.0", "x@npmjs:1.0.0", "@jsr/std__path@1.0.0"]) {
      const resolution = `{integrity: ${INT}, registry: 'https://registry.npmjs.org/'}`;
      expect(judged(lock(key, resolution)), key).toBe("unread");
    }
    expect(judged(lock("x@1.0.0", `{integrity: ${INT}, registry: 'https://registry.npmjs.org/'}`))).toEqual([]);
  });

  it("is no finding on the public registry, or where the name or the version only looks like one", () => {
    for (const key of [
      "x@npmjs:1.0.0",
      "@s/x@1.0.0",
      "@jsrx/std__path@1.0.0",
      "jsr@1.0.0",
      "gh@1.0.0",
      "x@1.0.0(gh@gh:1.0.0)",
      "@o/1.2.3_x@1.0.0",
      "@o/gh@1.0.0",
    ]) {
      expect(judged(lock(key)), key).toEqual([]);
    }
  });

  it("keeps the version of the key, and its package out of the public lookups", () => {
    for (const registry of ["gh", "npmjs"]) {
      const key = `x@${registry}:1.0.0`;
      expect(judged(lock(key, undefined, "    version: 2.0.0\n")), key).toBe("unread");
      expect(judged(lock(key, undefined, "    version: 1.0.0\n"), on("npm.pkg.github.com")), key).toEqual([]);
    }
    const source = (key: string) => parsePnpmLock(lock(key))?.entries.map((e) => [e.name, e.source]);
    expect(source("x@gh:1.0.0")).toEqual([["x", { kind: "url", allowed: false, text: "https://npm.pkg.github.com/" }]]);
  });
});

describe("a tool's hash", () => {
  const url = (os: string) => `https://nodejs.org/download/release/v24.6.0/node-v24.6.0-${os}-x64.tar.gz`;
  const lock = (variants: Array<[string, string | null]>, version = "24.6.0") =>
    `lockfileVersion: '9.0'\n\npackages:\n\n  node@runtime:24.6.0:\n    resolution:\n      type: variations\n      variants:\n${variants
      .map(
        ([os, hash]) =>
          `        - resolution:\n${hash === null ? "" : `            integrity: ${hash}\n`}            type: binary\n            url: ${url(os)}\n`,
      )
      .join("")}    version: ${version}\n`;
  const changed = (before: string, after: string) => {
    const old = parsePnpmLock(before);
    const now = parsePnpmLock(after);
    if (old === null || now === null) throw new Error("unread");
    const { integrityChanged, sourceNew } = lockChanges(old, now);
    return [integrityChanged.length, sourceNew.length];
  };
  const base = lock([
    ["linux", "sha256-AA=="],
    ["darwin", "sha256-BB=="],
  ]);

  it("is compared for each archive by its URL, whatever the order", () => {
    expect(changed(base, lock([["linux", "sha256-AA=="], ["darwin", "sha256-CC=="]]))).toEqual([1, 0]); // biome-ignore format: one line a case
    expect(
      changed(
        base,
        lock([
          ["darwin", "sha256-AA=="],
          ["linux", "sha256-AA=="],
        ]),
      ),
    ).toEqual([1, 1]);
    // The same URL given twice, the second time with another hash.
    expect(
      changed(
        base,
        lock([
          ["linux", "sha256-AA=="],
          ["darwin", "sha256-BB=="],
          ["linux", "sha256-CC=="],
        ]),
      ),
    ).toEqual([1, 1]);
  });

  it("is no change when archives are added or ordered otherwise, or the hash is of another algorithm", () => {
    expect(changed(base, base)).toEqual([0, 0]);
    expect(
      changed(
        base,
        lock([
          ["darwin", "sha256-BB=="],
          ["linux", "sha256-AA=="],
          ["win", "sha256-DD=="],
        ]),
      ),
    ).toEqual([0, 1]);
    expect(
      changed(
        base,
        lock([
          ["linux", "sha512-AA=="],
          ["darwin", "sha256-BB=="],
        ]),
      ),
    ).toEqual([0, 0]);
  });
});

describe("a workspace path in package.json", () => {
  const FILE_DECLARED = "declared from a local file";
  const EMPTY: Record<string, string> = {
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
    "yarn.lock": "__metadata:\n  version: 8\n",
    "package-lock.json": '{"lockfileVersion":3,"packages":{"":{}}}',
  };
  const change = (spec: string, files: Record<string, string> = {}, path = "package.json"): CheckInput => {
    const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "demo", dependencies: deps }, null, 2);
    const side = (deps: Record<string, string>, locks: Record<string, string>) => ({
      files: [{ path, text: manifest(deps) }, ...Object.entries(locks).map(([p, text]) => ({ path: p, text }))],
      dropped: [],
    });
    const before = Object.fromEntries(Object.keys(files).map((p) => [p, EMPTY[p] as string]));
    const paths = [path, ...Object.keys(files)];
    return {
      ...dependencyCase("pnpm-sources"),
      diff: {
        text: paths.map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`).join(""),
      },
      repoFiles: paths,
      dependencySources: { base: side({}, before), head: side({ "corp-ui": spec }, files) },
    };
  };
  const found = (input: CheckInput) => (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.path, s.detail]);

  it("is D05 there when no lockfile says whether the folder is a project", () => {
    for (const spec of ["workspace:./vendor/ui", "workspace:../ui", "workspace:.hidden", "workspace:/opt/ui"]) {
      expect(found(change(spec)), spec).toEqual([["D05", "package.json", FILE_DECLARED]]);
    }
    const pnpm = { "pnpm-lock.yaml": EMPTY["pnpm-lock.yaml"] as string };
    expect(found(change("workspace:./evil", pnpm, "tools/x/package.json"))).toEqual([
      ["D05", "tools/x/package.json", FILE_DECLARED],
    ]);
    for (const spec of ["workspace:*", "workspace:^1.0.0", "workspace:~", "workspace:~1.0.0", "workspace:ui@*"]) {
      expect(found(change(spec)), spec).toEqual([]);
    }
  });

  it("is quiet when a lockfile above lists the folder as a project, also one that does not list the new package yet", () => {
    const root = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/a: {}\n";
    const at = (spec: string) => found(change(spec, { "pnpm-lock.yaml": root }, "packages/b/package.json"));
    for (const spec of ["workspace:../a", "workspace:../a/", "workspace:..\\a", "workspace:../../packages/a"]) {
      expect(at(spec), spec).toEqual([]);
    }
    for (const spec of ["workspace:../evil", "workspace:../a/src", "workspace:./a", "workspace:../../../a"]) {
      expect(at(spec), spec).toEqual([["D05", "packages/b/package.json", FILE_DECLARED]]);
    }
  });

  it("is D05 beside the lockfile of a tool that does not list the folder", () => {
    const spec = "workspace:./evil";
    const D05 = ["D05", "package.json", FILE_DECLARED];
    const npm = '{"lockfileVersion":3,"packages":{"":{"dependencies":{"corp-ui":"workspace:./evil"}}}}';
    expect(found(change(spec, { "package-lock.json": npm }))).toEqual([D05]);
    const classic = '# yarn lockfile v1\n\n\n"corp-ui@workspace:./evil":\n  version "1.0.0"\n';
    expect(found(change(spec, { "yarn.lock": classic }))).toContainEqual(D05);
    const berry = `${EMPTY["yarn.lock"]}\n"x@npm:1.0.0":\n  version: 1.0.0\n  resolution: "x@npm:1.0.0"\n  linkType: hard\n`;
    expect(found(change(spec, { "yarn.lock": berry }))).toContainEqual(D05);
  });

  it("is judged by the lockfile when one governs the manifest", () => {
    const lock = (specifier: string, path: string, more = "") => ({
      "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      corp-ui:\n        specifier: ${specifier}\n        version: link:${path}\n${more}`,
    });
    const spec = "workspace:./packages/ui";
    expect(found(change(spec, lock(spec, "packages/ui", "\n  packages/ui: {}\n")))).toEqual([]);
    expect(found(change(spec, lock(spec, "packages/ui")))).toEqual([["D05", "pnpm-lock.yaml", FILE_OUT]]);
    // Yarn refuses a folder that is no project.
    const berry =
      '__metadata:\n  version: 8\n\n"corp-ui@workspace:./packages/ui":\n  version: 0.0.0-use.local\n  resolution: "corp-ui@workspace:packages/ui"\n  linkType: soft\n';
    expect(found(change(spec, { "yarn.lock": berry }))).toEqual([]);
  });
});

describe("a runtime in package.json", () => {
  const manifest = (deps: Record<string, string>, section = "devDependencies") =>
    JSON.stringify({ name: "demo", [section]: deps }, null, 2);
  const change = (deps: Record<string, string>, section?: string, lock?: string): CheckInput => {
    const files = (text: string) => [
      { path: "package.json", text },
      ...(lock === undefined ? [] : [{ path: "pnpm-lock.yaml", text: lock }]),
    ];
    const paths = files("").map((file) => file.path);
    return {
      ...dependencyCase("pnpm-sources"),
      diff: {
        text: paths.map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`).join(""),
      },
      repoFiles: paths,
      dependencySources: {
        base: { files: files(manifest({})), dropped: [] },
        head: { files: files(manifest(deps, section)), dropped: [] },
      },
    };
  };
  const found = (input: CheckInput) => (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.name]);

  it("is no source of its own for node, deno and bun, as pnpm reads it", () => {
    for (const [name, spec] of [
      ["node", "runtime:24"],
      ["node", "runtime:^24.6.0"],
      ["node", "runtime:lts"],
      ["node", "runtime:nightly/25"],
      ["node", "runtime:v8-canary"],
      ["node", "tool:24"],
      ["deno", "runtime:>=2 <3"],
      ["bun", "runtime:latest"],
    ] as const) {
      expect(found(change({ [name]: spec })), `${name} ${spec}`).toEqual([]);
      expect(found(change({ [name]: spec }, "dependencies")), `${name} ${spec}`).toEqual([]);
      const input = change({ [name]: spec });
      const planned = planDependencyLookups(
        parseUnifiedDiff((input.diff as { text: string }).text),
        input.dependencySources as TestSources,
        input.repoFiles,
        resolveDependencySettings({ input: "lookup" }),
      );
      expect(planned?.planned, `${name} ${spec}`).toEqual([]);
    }
  });

  it("is D05 for any other name, and for a spec that names a place", () => {
    for (const [name, spec] of [
      ["evil-pkg", "runtime:24"],
      ["@s/node", "runtime:24"],
      ["Node", "runtime:24"],
      ["node", "Runtime:24"],
      ["node", "aqua:evil/node@24"],
      ["node", "gh-release:evil/node@24"],
      ["node", "runtime:evil/node"],
      ["node", "runtime:https://files.example/node.tgz"],
      ["node", "runtime:npm:evil@1"],
      ["node", "tool:nightly/../x"],
      ["node", "crate:evil"],
    ] as const) {
      expect(found(change({ [name]: spec })), `${name} ${spec}`).toEqual([["D05", name]]);
    }
  });

  it("is recorded by the lockfile in pnpm's spelling", () => {
    const lock = (specifier: string) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      node:\n        specifier: ${specifier}\n        version: runtime:24.6.0\n`;
    for (const spec of ["runtime:24", "tool:24"]) {
      expect(found(change({ node: spec }, "devDependencies", lock("runtime:24"))), spec).toEqual([]);
      expect(found(change({ node: spec }, "devDependencies", lock("runtime:22"))), spec).toEqual([["D04", "node"]]);
    }
  });
});

describe("pnpmKeyParts", () => {
  it("reads the name of a v5 key with peers, a patch hash or a registry host, and of every later key", () => {
    for (const [key, name, version] of [
      ["/foo/1.0.0", "foo", "1.0.0"],
      ["/foo/1.0.0_react@17.0.2", "foo", "1.0.0"],
      ["/@s/foo/1.0.0_react@17.0.2", "@s/foo", "1.0.0"],
      ["/@s/foo/1.0.0-rc.1_@babel+core@7.0.0+react@17.0.2", "@s/foo", "1.0.0-rc.1"],
      ["/foo/1.0.0_abc123", "foo", "1.0.0"],
      ["registry.npmjs.org/foo/1.0.0", "foo", "1.0.0"],
      ["registry.npmjs.org/@s/foo/1.0.0_react@17.0.2", "@s/foo", "1.0.0"],
      ["localhost+4873/foo/1.0.0", "foo", "1.0.0"],
      ["/foo@1.0.0(react@17.0.2)", "foo", "1.0.0"],
      ["/@s/foo@1.0.0", "@s/foo", "1.0.0"],
      ["foo@1.0.0", "foo", "1.0.0"],
      ["@s/foo@1.0.0(@x/y@2.0.0)", "@s/foo", "1.0.0"],
      ["/foo/1.10.200_react@17.0.2", "foo", "1.10.200"],
      ["/foo/1.0.0-0", "foo", "1.0.0-0"],
      ["/foo/1.0.12beta3_x", "foo", "1.0.12beta3"],
      ["/1.0.0/2.0.0", "1.0.0", "2.0.0"],
      ["@o/1.2.3@1.0.0", "@o/1.2.3", "1.0.0"],
      ["@o/1.2.3_x@1.0.0", "@o/1.2.3_x", "1.0.0"],
      ["@o/1.2.3@gh:1.0.0", "@o/1.2.3", "gh:1.0.0"],
      ["/@o/1.2.3@1.0.0", "@o/1.2.3", "1.0.0"],
      ["foo@https://x.example/1.2.3/foo.tgz", "foo", "https://x.example/1.2.3/foo.tgz"],
      ["foo@file:vendor/1.2.3", "foo", "file:vendor/1.2.3"],
      ["github.com/a/b/0123abc", "github.com/a/b", "0123abc"],
    ] as const) {
      expect(pnpmKeyParts(key), key).toEqual({ name, version });
    }
  });

  it("keeps a private package out of the public lookups when its v5 key has peers", () => {
    const lock = (more: string) =>
      `lockfileVersion: 5.4\n\nspecifiers:\n  chalk: ^5.0.0\n${more}\n\ndependencies:\n  chalk: 5.0.0\n\npackages:\n\n  /corp-ui/1.0.0_react@17.0.2:\n    resolution: {integrity: ${INT}, tarball: ${OUT}}\n    dev: false\n`;
    const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "demo", dependencies: deps });
    const base = [
      { path: "package.json", text: manifest({ chalk: "^5.0.0" }) },
      { path: "pnpm-lock.yaml", text: lock("") },
    ];
    const head = [
      { path: "package.json", text: manifest({ chalk: "^5.0.0", "corp-ui": "^1.0.0", "left-pad": "^1.3.0" }) },
      { path: "pnpm-lock.yaml", text: lock("  corp-ui: ^1.0.0\n  left-pad: ^1.3.0") },
    ];
    const diff = base.map(
      ({ path }) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`,
    );
    const planned = planDependencyLookups(
      parseUnifiedDiff(diff.join("")),
      { base: { files: base, dropped: [] }, head: { files: head, dropped: [] } },
      base.map((file) => file.path),
      resolveDependencySettings({ input: "lookup", ...HOST }),
    );
    expect(planned?.planned.map((p) => p.name)).toEqual(["left-pad"]);
  });
});
