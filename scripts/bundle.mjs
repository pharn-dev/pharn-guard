// Bundle a package entry point into one self-contained ESM file.
// Usage: node scripts/bundle.mjs <entry> <outfile> [--shebang]
//
// The entry's package may declare `"pharnBundle": { "typescript5": "<loader source path>" }` in its package.json (the
// nearest one above the entry's own directory). The bundle then does not inline the TypeScript parser: `typescript5`
// is aliased to that loader, and `typescript5`'s lib/typescript.js is copied byte for byte beside the outfile as
// typescript.js, for the loader to read (packages/action/src/vendored-typescript.ts). A package without the field is
// bundled exactly as before, with the parser inlined.
//
// `undici` is bundled through a small entry of our own (UNDICI_ENTRY below) instead of its index.js. That index.js is
// CommonJS and requires every feature, so esbuild cannot drop the unused ones (WebSocket, EventSource, mocks, cookies,
// the cache); our dependencies use `fetch` and `ProxyAgent` only. Any other use of undici fails the build.

import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const [entry, outfile, ...flags] = process.argv.slice(2);
if (!entry || !outfile) {
  console.error("usage: bundle.mjs <entry> <outfile> [--shebang]");
  process.exit(2);
}

/** The `pharnBundle` field of the package that owns `entry`, or undefined; an unknown key or a bad value fails the build. */
function readPharnBundle(entryPath) {
  let dir = dirname(resolve(entryPath));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const field = JSON.parse(readFileSync(manifest, "utf8")).pharnBundle;
      if (field === undefined) return undefined;
      const known = ["typescript5"];
      const unknown =
        field === null || typeof field !== "object"
          ? ["(not an object)"]
          : Object.keys(field).filter((k) => !known.includes(k));
      if (unknown.length > 0 || typeof field.typescript5 !== "string") {
        console.error(
          `bundle.mjs: ${manifest}: pharnBundle must be { "typescript5": "<path>" }; got ${unknown.join(", ") || "no typescript5"}`,
        );
        process.exit(2);
      }
      return { typescript5: resolve(dir, field.typescript5) };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const pharnBundle = readPharnBundle(entry);

// The one source of the version: the root package.json. packages/core/src/version.ts reads it as __PHARN_VERSION__.
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`bundle.mjs: the root package.json version must be X.Y.Z; got ${JSON.stringify(version)}`);
  process.exit(2);
}

const banner = [
  flags.includes("--shebang") ? "#!/usr/bin/env node" : "",
  // Some bundled CommonJS dependencies call require() on Node builtins.
  'import { createRequire as __pharnCreateRequire } from "node:module";',
  "const require = __pharnCreateRequire(import.meta.url);",
  // The bundled TypeScript parser (CommonJS) reads __filename and __dirname when it loads; ESM has neither.
  "const __filename = import.meta.filename;",
  "const __dirname = import.meta.dirname;",
]
  .filter(Boolean)
  .join("\n");

/** What the bundled dependencies may take from undici: the exports of the entry below. */
const UNDICI_EXPORTS = ["ProxyAgent", "fetch"];

/**
 * The parts of undici's index.js behind UNDICI_EXPORTS, copied from it. The Object.assign is needed: ProxyAgent opens its
 * tunnel with Dispatcher.prototype.connect, which only that line adds.
 */
const UNDICI_ENTRY = `
import Dispatcher from "./lib/dispatcher/dispatcher.js";
import ProxyAgent from "./lib/dispatcher/proxy-agent.js";
import api from "./lib/api/index.js";
import { fetch as fetchImpl } from "./lib/web/fetch/index.js";

Object.assign(Dispatcher.prototype, api);

export { ProxyAgent };
export async function fetch(init, options = undefined) {
  try {
    return await fetchImpl(init, options);
  } catch (err) {
    if (err && typeof err === "object") {
      Error.captureStackTrace(err);
    }
    throw err;
  }
}
`;

/**
 * Why `importer` cannot use the entry, or undefined. esbuild itself refuses an ESM import of a name the entry does not
 * export, and `import-is-undefined` below makes it refuse a read of one through `import * as undici`.
 */
function undiciMisuse(kind, importer) {
  if (kind === "import-statement") return undefined;
  if (kind !== "require-call") return `${kind} of undici`;
  const used = [...readFileSync(importer, "utf8").matchAll(/\bundici(?:_\d+)?\.(\w+)/g)].map((match) => match[1]);
  if (used.length === 0) return "a require of undici whose used exports cannot be read";
  const other = used.filter((name) => !UNDICI_EXPORTS.includes(name));
  return other.length > 0 ? `undici.${other.join(", undici.")}` : undefined;
}

const undiciEntry = {
  name: "undici-entry",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^undici$/ }, async ({ importer, kind, resolveDir, pluginData }) => {
      if (pluginData?.realUndici) return undefined;
      const misuse = undiciMisuse(kind, importer);
      if (misuse) {
        return {
          errors: [{ text: `${importer}: ${misuse}; scripts/bundle.mjs bundles only ${UNDICI_EXPORTS.join(", ")}` }],
        };
      }
      const real = await pluginBuild.resolve("undici", {
        importer,
        kind,
        resolveDir,
        pluginData: { realUndici: true },
      });
      if (real.errors.length > 0) return { errors: real.errors };
      const dir = dirname(real.path);
      const { version: undiciVersion } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      // The path ends up in a comment of the bundle, so it names the version and no directory of this machine.
      return { path: `undici@${undiciVersion}`, namespace: "undici-entry", pluginData: { dir } };
    });
    pluginBuild.onLoad({ filter: /.*/, namespace: "undici-entry" }, ({ pluginData }) => ({
      contents: UNDICI_ENTRY,
      resolveDir: pluginData.dir,
    }));
  },
};

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Resolve workspace packages to their TypeScript sources.
  conditions: ["source"],
  ...(pharnBundle ? { alias: { typescript5: pharnBundle.typescript5 } } : {}),
  define: { __PHARN_VERSION__: JSON.stringify(version) },
  banner: { js: banner },
  plugins: [undiciEntry],
  logOverride: { "import-is-undefined": "error" },
  legalComments: "eof",
  // The committed action dist has a size limit (packages/action/test/ac-undici-dist.test.ts). Shorter syntax keeps it
  // under that limit. Some statements are merged, but names, indentation and the module path comments stay.
  minifySyntax: pharnBundle !== undefined,
  logLevel: "warning",
});

if (pharnBundle) {
  // Resolved the way packages/core resolves it, so the copied file is the one the CLI bundle inlines.
  const coreRequire = createRequire(fileURLToPath(new URL("../packages/core/package.json", import.meta.url)));
  copyFileSync(coreRequire.resolve("typescript5/lib/typescript.js"), join(dirname(resolve(outfile)), "typescript.js"));
}
