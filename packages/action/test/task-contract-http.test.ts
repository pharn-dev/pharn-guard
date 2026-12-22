import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../../core/src/version.js";
import { APP_MAX_BODY_BYTES, type AppClientDeps } from "../src/app-client.js";
import { fetchTaskContract } from "../src/task-contract.js";
import { fixture } from "./harness.js";

// CORE-473 (L4.2): the request for a task's contract against Node's real fetch and a local stub of pharn.dev that serves
// a task-contract.v1 fixture. Nothing leaves 127.0.0.1. Serving the route is pharn-app's work.

const TOKEN = ["oidc", "SPECHTTP", "c0de", "0473"].join("-");
const WHOLE = fixture("task-contract/valid/whole.json");

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  bytes: number;
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function stub(handle: (res: ServerResponse, attempt: number) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let bytes = 0;
    res.on("error", () => {});
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, bytes });
      handle(res, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { origin: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), seen };
}
const json = (res: ServerResponse, status: number, text = "") => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(text);
};

function deps(extra: Partial<AppClientDeps> = {}) {
  const infos: string[] = [];
  const masked: string[] = [];
  const value: AppClientDeps = {
    info: (line) => infos.push(line),
    fetch: (input, init) => globalThis.fetch(input, init),
    getIDToken: async () => TOKEN,
    setSecret: (secret) => masked.push(secret),
    hasOidcEnv: true,
    timeoutMs: 5_000,
    sleep: async () => {},
    ...extra,
  };
  return { value, infos, masked };
}
const ask = (d: AppClientDeps, origin: URL, repository = "acme/widgets") =>
  fetchTaskContract(d, { origin, repository, taskId: "CORE-1234" });

describe("the task contract request over real HTTP", { timeout: 60_000 }, () => {
  it("is one GET with the repository and the id, four headers and no body, and masks the token", async () => {
    const app = await stub((res) => json(res, 200, WHOLE));
    const d = deps();
    const answer = await ask(d.value, app.origin);
    expect(answer.app === "found" && answer.contract.taskId).toBe("CORE-1234");
    expect(app.seen).toHaveLength(1);
    const [request] = app.seen;
    expect(request).toMatchObject({
      method: "GET",
      url: "/api/v1/task-contract?repo=acme%2Fwidgets&task=CORE-1234",
      bytes: 0,
    });
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers.accept).toBe("application/json");
    expect(request?.headers["user-agent"]).toBe(`pharn-guard/${VERSION}`);
    expect(d.masked).toEqual([TOKEN]);
    expect(d.infos).toEqual([]);
  });

  it("never follows a redirect, so the token reaches no second host", async () => {
    const elsewhere = await stub((res) => json(res, 200, WHOLE));
    const app = await stub((res) => {
      res.writeHead(302, { Location: new URL("/stolen", elsewhere.origin).href });
      res.end();
    });
    expect(await ask(deps().value, app.origin)).toEqual({ app: "no-answer" });
    expect(elsewhere.seen).toEqual([]);
  });

  it("retries a 5xx once, and nothing else", async () => {
    const recovers = await stub((res, attempt) => (attempt === 1 ? json(res, 503) : json(res, 200, WHOLE)));
    expect((await ask(deps().value, recovers.origin)).app).toBe("found");
    expect(recovers.seen).toHaveLength(2);
    for (const status of [401, 403, 404, 429]) {
      const app = await stub((res) => json(res, status));
      expect(await ask(deps().value, app.origin)).toEqual({ app: status === 404 ? "unknown" : "no-answer" });
      expect(app.seen).toHaveLength(1);
    }
  });

  it("gives up on a server that never answers, and on a body over the cap", async () => {
    const silent = await stub(() => {});
    expect(await ask(deps({ timeoutMs: 200 }).value, silent.origin)).toEqual({ app: "no-answer" });
    const long = await stub((res) => json(res, 200, WHOLE + " ".repeat(APP_MAX_BODY_BYTES)));
    expect(await ask(deps().value, long.origin)).toEqual({ app: "no-answer" });
  });

  it("sends nothing without a token, or for a name that is no repository", async () => {
    const app = await stub((res) => json(res, 200, WHOLE));
    const failing = deps({
      getIDToken: async () => {
        throw new Error("denied: secret detail");
      },
    });
    expect(await ask(failing.value, app.origin)).toEqual({ app: "not-asked" });
    expect(failing.infos).toEqual([
      "pharn-guard: no OIDC token is available, so pharn.dev is not asked for the task contract",
    ]);
    expect(await ask(deps({ hasOidcEnv: false }).value, app.origin)).toEqual({ app: "not-asked" });
    expect(await ask(deps().value, app.origin, "acme/widgets&task=x")).toEqual({ app: "not-asked" });
    expect(app.seen).toEqual([]);
  });
});
