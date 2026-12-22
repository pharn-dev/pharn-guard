import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../../core/src/version.js";
import { APP_MAX_BODY_BYTES, type AppClientDeps } from "../src/app-client.js";
import { fetchFixTask } from "../src/fix-task.js";
import { fixture } from "./harness.js";

// CORE-481 (L5.3): the request for a fix task against Node's real fetch and a local stub of pharn.dev that serves a
// fix-task.v1 fixture. Nothing leaves 127.0.0.1. Serving the route is pharn-app's work.

const TOKEN = ["oidc", "FIXHTTP", "c0de", "0481"].join("-");
const TASK = fixture("unattended-fixes/task.json");
const ID = "ft_01JFQ8Z6R4X2M9K3T7B5N1C0DA";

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
const json = (res: ServerResponse, status: number, text = "", type = "application/json; charset=utf-8") => {
  res.writeHead(status, { "Content-Type": type });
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
  fetchFixTask(d, { origin, repository, taskId: ID });

describe("the fix task request over real HTTP", { timeout: 60_000 }, () => {
  it("is one GET with the id and the repository, the client's headers and no body, and masks the token", async () => {
    const app = await stub((res) => json(res, 200, TASK));
    const d = deps();
    const answer = await ask(d.value, app.origin);
    expect("task" in answer && answer.task.id).toBe(ID);
    expect(app.seen).toHaveLength(1);
    const [request] = app.seen;
    expect(request).toMatchObject({
      method: "GET",
      url: `/api/v1/fix-tasks/${ID}?repo=acme%2Fwidgets`,
      bytes: 0,
    });
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers.accept).toBe("application/json");
    expect(request?.headers["user-agent"]).toBe(`pharn-guard/${VERSION}`);
    expect(d.masked).toEqual([TOKEN]);
    expect(d.infos).toEqual([]);
  });

  it("never follows a redirect, so the token reaches no second host", async () => {
    const elsewhere = await stub((res) => json(res, 200, TASK));
    const app = await stub((res) => {
      res.writeHead(302, { Location: new URL("/stolen", elsewhere.origin).href });
      res.end();
    });
    expect(await ask(deps().value, app.origin)).toEqual({ reason: "no-answer" });
    expect(elsewhere.seen).toEqual([]);
  });

  it("retries a 5xx once, and nothing else", async () => {
    const recovers = await stub((res, attempt) => (attempt === 1 ? json(res, 503) : json(res, 200, TASK)));
    expect("task" in (await ask(deps().value, recovers.origin))).toBe(true);
    expect(recovers.seen).toHaveLength(2);
    const down = await stub((res) => json(res, 503));
    expect(await ask(deps().value, down.origin)).toEqual({ reason: "no-answer" });
    expect(down.seen).toHaveLength(2);
    for (const status of [204, 401, 403, 404, 429]) {
      const app = await stub((res) => json(res, status));
      const reason = status === 204 || status === 404 ? "unknown" : "no-answer";
      expect(await ask(deps().value, app.origin)).toEqual({ reason });
      expect(app.seen).toHaveLength(1);
    }
  });

  it("takes no answer that is not a whole incident task", async () => {
    const finding = fixture("fix-task/valid/finding-add-test.json");
    for (const body of ["", "{", "{}", finding, TASK.replace('"keyed"', '"public"')]) {
      const app = await stub((res) => json(res, 200, body));
      expect(await ask(deps().value, app.origin), body.slice(0, 40)).toEqual({ reason: "invalid" });
    }
    const html = await stub((res) => json(res, 200, TASK, "text/html"));
    expect(await ask(deps().value, html.origin)).toEqual({ reason: "no-answer" });
  });

  it("gives up on a server that never answers, on none at all, and on a body over the cap", async () => {
    const silent = await stub(() => {});
    expect(await ask(deps({ timeoutMs: 200 }).value, silent.origin)).toEqual({ reason: "no-answer" });
    const long = await stub((res) => json(res, 200, TASK + " ".repeat(APP_MAX_BODY_BYTES)));
    expect(await ask(deps().value, long.origin)).toEqual({ reason: "no-answer" });
    const refused = deps({
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await ask(refused.value, silent.origin)).toEqual({ reason: "no-answer" });
  });

  it("sends nothing without a token, or for a name that is no repository", async () => {
    const app = await stub((res) => json(res, 200, TASK));
    const none = deps({ hasOidcEnv: false });
    expect(await ask(none.value, app.origin)).toEqual({ reason: "not-asked" });
    expect(none.infos).toEqual(["pharn-guard: no OIDC token is available, so pharn.dev is not asked for the fix task"]);
    expect(await ask(deps().value, app.origin, "")).toEqual({ reason: "not-asked" });
    expect(app.seen).toEqual([]);
  });
});
