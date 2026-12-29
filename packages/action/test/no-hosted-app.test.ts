import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { harness, PR_CONTEXT } from "./harness.js";

// CORE-1927: the hosted app at pharn.dev is closed, so Pharn Guard has no code that calls it, asks GitHub for an OIDC token
// or uploads a report. A workflow that still sets an input or a `policy` value of the app keeps running and gets a notice;
// `policy: required` fails, because the policy it requires cannot be had.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const PACKAGES = ["action", "cli", "core", "node-io"];
const sources = PACKAGES.flatMap((name) =>
  readdirSync(new URL(`packages/${name}/src/`, ROOT), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => `packages/${name}/src/${path}`),
);

/** What a call to the app, or a request for an OIDC token, needs. */
const FORBIDDEN = ["getIDToken", "ACTIONS_ID_TOKEN", "OidcClient", "/api/v1/", "https://pharn.dev"];
/** The one source file that names the app: the notices for the inputs it left behind. */
const NAMES_THE_APP = "packages/action/src/removed-inputs.ts";

describe("no code of the hosted app is left", () => {
  it("in the sources and the committed Action bundle", () => {
    expect(sources.length, "control: the sources were found").toBeGreaterThan(100);
    for (const path of [...sources, "packages/action/dist/index.js"]) {
      const text = read(path);
      for (const word of FORBIDDEN) expect(text.includes(word), `${word} in ${path}`).toBe(false);
    }
  });

  it("and only the notices name it; no text asks for the permission it needed", () => {
    expect(sources.filter((path) => read(path).includes("pharn.dev"))).toEqual([NAMES_THE_APP]);
    expect(sources.filter((path) => read(path).includes("id-token: write"))).toEqual([]);
  });
});

/** A run in a job that grants `id-token: write`, with every request recorded. */
async function actionRun(inputs: Record<string, string>) {
  const { run } = await import("../src/run.js");
  const context = {
    ...PR_CONTEXT,
    payload: { ...PR_CONTEXT.payload, repository: { full_name: "acme/widgets", id: 42 } },
  };
  const h = harness({ inputs: { threshold: "80", ...inputs }, context: context as never });
  const requests: string[] = [];
  h.deps.fetch = async (url) => {
    requests.push(url);
    throw new Error("no request was expected");
  };
  const before = { url: process.env.ACTIONS_ID_TOKEN_REQUEST_URL, token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN };
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://token.invalid/";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "not-a-token";
  try {
    await run(h.deps);
  } finally {
    for (const [name, value] of [
      ["ACTIONS_ID_TOKEN_REQUEST_URL", before.url],
      ["ACTIONS_ID_TOKEN_REQUEST_TOKEN", before.token],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return { h, requests, written: h.written[h.outputs["report-path"] ?? ""] };
}

describe("a workflow written for the hosted app", { timeout: 60_000 }, () => {
  it("runs as one without its inputs, sends no request and gets a notice for each thing to remove", async () => {
    const plain = await actionRun({});
    expect(plain.written).toBeDefined();
    expect(plain.h.notices).toEqual([]);
    const old = await actionRun({
      policy: "auto",
      upload: "auto",
      "upload-codeowners": "true",
      "app-url": "https://app.example/SEEDEDPATH",
    });
    expect(old.requests).toEqual([]);
    expect(old.written).toBe(plain.written);
    expect(old.h.failed).toEqual(plain.h.failed);
    expect(old.h.posted).toEqual(plain.h.posted);
    expect(old.h.outputs).toEqual(plain.h.outputs);
    expect(old.h.notices).toHaveLength(2);
    const notices = old.h.notices.join("\n");
    expect(notices).toContain('the policy input "auto" uses no org policy');
    expect(notices).toContain("upload, upload-codeowners, app-url do nothing");
    expect(notices).not.toContain("SEEDEDPATH");
  });

  it("no value of a removed input fails the step, not even one that did before", async () => {
    const { h, written } = await actionRun({ upload: "sometimes" });
    expect(written).toBeDefined();
    expect(h.notices).toEqual([expect.stringContaining("upload does nothing")]);
    expect(h.failed.join()).not.toContain("upload");
  });

  it("fails on policy: required, also with fail-on-verdict: false, and says why", async () => {
    for (const inputs of [{ policy: "required" }, { policy: "required", "fail-on-verdict": "false" }]) {
      const { h, requests, written } = await actionRun(inputs);
      expect(requests).toEqual([]);
      expect(written).toBeUndefined();
      expect(h.failed).toHaveLength(1);
      expect(h.failed[0]).toContain("the pharn.dev app is closed");
      expect(h.failed[0]).toContain("file:<path>");
    }
  });
});
