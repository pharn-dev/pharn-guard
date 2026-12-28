import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/bundle.mjs bundles undici through a small entry of its own that exports `fetch` and `ProxyAgent` only. Two
// things must hold. The committed Action still reaches the GitHub API with that undici, directly and through a proxy
// (ProxyAgent needs Dispatcher.prototype.connect, which undici's own index.js adds and the entry must add too). And a
// dependency that uses another part of undici fails the build instead of reading `undefined` in a user's run.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ACTION = join(ROOT, "packages/action");
const RUN_TIMEOUT_MS = 60_000;
const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

let dir: string;
let servers: Server[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-undici-entry-")));
  servers = [];
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

/** A GitHub API with no comments and no labels: every GET answers `[]`, and a POST is accepted. */
async function startApi(): Promise<{ port: number; requests: string[]; posted: string[] }> {
  const requests: string[] = [];
  const posted: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push(`${req.method} ${req.url?.split("?")[0]}`);
      if (req.method === "POST") posted.push(body);
      res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json" });
      res.end(req.method === "POST" ? '{"id":1}' : "[]");
    });
  });
  return { port: await listen(server), requests, posted };
}

/** A proxy that tunnels every CONNECT to the API on `apiPort`, whatever host it names, and refuses anything else. */
async function startProxy(apiPort: number): Promise<{ port: number; connects: string[] }> {
  const connects: string[] = [];
  const server = createServer((_req, res) => res.writeHead(405).end());
  server.on("connect", (req, socket, head) => {
    connects.push(req.url ?? "");
    const upstream = connect(apiPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return { port: await listen(server), connects };
}

function git(cwd: string, ...args: string[]): void {
  const identity = ["-c", "user.name=pharn-guard", "-c", "user.email=test@invalid", "-c", "commit.gpgsign=false"];
  execFileSync("git", [...identity, ...args], { cwd, env: baseEnv, stdio: "pipe" });
}

/** Runs the committed dist on a pull request that adds one covered function, with the sticky comment on. */
async function runAction(env: Record<string, string>): Promise<{ status: number | null; output: string }> {
  const action = join(dir, "action/packages/action");
  mkdirSync(action, { recursive: true });
  cpSync(join(ACTION, "dist"), join(action, "dist"), { recursive: true });
  cpSync(join(ACTION, "package.json"), join(action, "package.json"));

  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/math.js"), "export const one = 1;\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  writeFileSync(join(repo, "src/math.js"), "export const one = 1;\nexport const two = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "head");
  mkdirSync(join(repo, "coverage"));
  writeFileSync(join(repo, "coverage/lcov.info"), "SF:src/math.js\nDA:1,1\nDA:2,1\nend_of_record\n");

  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }));
  mkdirSync(join(dir, "runner-temp"));
  for (const name of ["summary.md", "output.txt"]) writeFileSync(join(dir, name), "");

  const child = spawn(process.execPath, [join(action, "dist/index.js")], {
    cwd: repo,
    timeout: RUN_TIMEOUT_MS,
    env: {
      ...baseEnv,
      "INPUT_COVERAGE-FILE": "coverage/lcov.info",
      INPUT_THRESHOLD: "80",
      "INPUT_BASE-REF": "HEAD~1",
      INPUT_COMMENT: "true",
      "INPUT_GITHUB-TOKEN": "not-a-real-token",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: "octo/repo",
      GITHUB_WORKSPACE: repo,
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      GITHUB_OUTPUT: join(dir, "output.txt"),
      RUNNER_TEMP: join(dir, "runner-temp"),
      ...env,
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  const status = await new Promise<number | null>((done, fail) => {
    child.on("error", fail);
    child.on("close", done);
  });
  return { status, output };
}

describe("the committed Action's undici", () => {
  it("lists and posts the pull request comment over a direct connection", async () => {
    const api = await startApi();
    const run = await runAction({ GITHUB_API_URL: `http://127.0.0.1:${api.port}` });
    expect(run.status, run.output).toBe(0);
    expect(api.requests, run.output).toContain("GET /repos/octo/repo/issues/7/comments");
    expect(api.requests, run.output).toContain("POST /repos/octo/repo/issues/7/comments");
    expect(api.posted.join("\n")).toContain("Pharn Guard");
  }, 90_000);

  it("lists and posts the pull request comment through the runner's proxy, by CONNECT", async () => {
    const api = await startApi();
    const proxy = await startProxy(api.port);
    // The host does not resolve: only the proxy can reach it.
    const run = await runAction({
      GITHUB_API_URL: "http://api.github.invalid",
      http_proxy: `http://127.0.0.1:${proxy.port}`,
    });
    expect(run.status, run.output).toBe(0);
    expect(new Set(proxy.connects), run.output).toEqual(new Set(["api.github.invalid:80"]));
    expect(api.requests, run.output).toContain("POST /repos/octo/repo/issues/7/comments");
    expect(api.posted.join("\n")).toContain("Pharn Guard");
  }, 90_000);
});

describe("scripts/bundle.mjs and undici", () => {
  /** Bundles one entry file, named `file`, of a package that has the repository's undici installed. */
  function bundle(file: string, source: string): { status: number | null; stderr: string; run: () => string } {
    const github = realpathSync(join(ACTION, "node_modules/@actions/github"));
    const undici = dirname(createRequire(join(github, "package.json")).resolve("undici"));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(undici, join(dir, "node_modules/undici"));
    writeFileSync(join(dir, "package.json"), '{ "name": "entry" }');
    writeFileSync(join(dir, file), source);
    const outfile = join(dir, "out.mjs");
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/bundle.mjs"), join(dir, file), outfile], {
      encoding: "utf8",
    });
    return {
      status: result.status,
      stderr: result.stderr,
      run: () => execFileSync(process.execPath, [outfile], { encoding: "utf8" }).trim(),
    };
  }

  it.each([
    [
      "an ES module",
      "entry.mjs",
      'import { fetch, ProxyAgent } from "undici";\nconsole.log(typeof fetch, typeof ProxyAgent);',
    ],
    [
      "a CommonJS module",
      "entry.cjs",
      'const undici_1 = require("undici");\nconsole.log(typeof undici_1.fetch, typeof undici_1.ProxyAgent);',
    ],
  ])("%s that uses fetch and ProxyAgent is bundled", (_label, file, source) => {
    const built = bundle(file, source);
    expect(built.status, built.stderr).toBe(0);
    expect(built.run()).toBe("function function");
  });

  it.each([
    ["an ES module that imports another export", "entry.mjs", 'import { Agent } from "undici";\nnew Agent();', "Agent"],
    [
      "an ES module that reads another export of the namespace",
      "entry.mjs",
      'import * as undici from "undici";\nnew undici.Agent();',
      "Agent",
    ],
    [
      "a CommonJS module that reads another export",
      "entry.cjs",
      'const undici_1 = require("undici");\nnew undici_1.Agent();',
      "undici.Agent",
    ],
    [
      "a CommonJS module that destructures the require",
      "entry.cjs",
      'const { Agent } = require("undici");\nnew Agent();',
      "used exports cannot be read",
    ],
    ["a dynamic import", "entry.mjs", 'await import("undici");', "dynamic-import of undici"],
  ])("%s fails the build", (_label, file, source, message) => {
    const built = bundle(file, source);
    expect(built.status).not.toBe(0);
    expect(built.stderr).toContain(message);
  });
});
