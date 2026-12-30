import { describe, expect, it } from "vitest";
import { redactMessage, redactSecrets } from "../src/secrets/redact.js";
import { type AgentConfigSources, scanAgentConfigSecrets } from "../src/secrets/scan.js";
import { findSecretSpans } from "../src/secrets/spans.js";
import { measureGrowth, threadCpuMs } from "./growth.js";
import { fixture } from "./helpers.js";
import { check } from "./text-coverage.js";

// CORE-1645: GitHub App installation tokens, the GITHUB_TOKEN of an Actions job included, are `ghs_<app id>_<JWT>`
// since 2026: about 520 characters, with two dots, `-` and `_`. S01 finds them whole, next to the older formats.
//
// No complete token is written in this file (gitleaks, GitHub push protection, and AC-22 of ac-secrets-docs.test.ts
// runs findSecretSpans over this file as committed). Every token is assembled at test time.

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE64URL = `${ALPHANUMERIC}-_`;

/** `n` characters of `from`, stepping 7 places from `seed` (7 is coprime with 62 and 64). */
function cut(n: number, seed: number, from = BASE64URL): string {
  let s = "";
  for (let i = 0; i < n; i++) s += from[(seed + i * 7) % from.length];
  return s;
}

const GHS = "gh" + "s_";
const HEADER_START = "ey" + "J";

/** An installation token; `header`, `payload` and `signature` are the lengths of the three runs of its JWT. */
function installationToken({ appId = "1234567", header = 60, payload = 100, signature = 342, seed = 1 } = {}): string {
  const jwt = [HEADER_START + cut(header - 3, seed), cut(payload, seed + 1), cut(signature, seed + 2)].join(".");
  return `${GHS}${appId}_${jwt}`;
}

const TOKEN = installationToken();
const COLON_SLASHES = ":" + "//";

/** The spans of `before + secret + after` and the one S01 span that covers exactly `secret`. */
function placed(before: string, secret: string, after: string) {
  const span = { id: "S01", start: before.length, end: before.length + secret.length };
  return { spans: findSecretSpans(before + secret + after), expected: [span] };
}

describe("S01 finds installation tokens in agent configs (CORE-1645)", () => {
  const args = `{\n  "mcpServers": {\n    "gh": { "args": ["--pat", "${TOKEN}"] }\n  }\n}\n`;

  it("the token is as long as a real one and has its two dots", () => {
    expect(TOKEN.length).toBeGreaterThanOrEqual(512);
    expect(TOKEN.split(".").length).toBe(3);
  });

  it("in args: one S01 finding at its line", () => {
    expect(scanAgentConfigSecrets([{ path: ".mcp.json", text: args }])).toEqual([
      { id: "S01", path: ".mcp.json", line: 3 },
    ]);
  });

  it("under a secret-named key next to an env reference: S01 only, not S10 or S11", () => {
    const env = "$" + "{OTHER_TOKEN}";
    const text = `{ "env": {\n  "OTHER_TOKEN": "${env}",\n  "GITHUB_PERSONAL_ACCESS_TOKEN": "${TOKEN}"\n} }\n`;
    expect(scanAgentConfigSecrets([{ path: ".mcp.json", text }])).toEqual([{ id: "S01", path: ".mcp.json", line: 3 }]);
  });

  it("fails the check, and no part of the token is in the report", () => {
    const sources: AgentConfigSources = { files: [{ path: ".mcp.json", text: args }], dropped: [] };
    const run = (agentConfigSources?: AgentConfigSources) =>
      check({
        version: "0.1.0",
        coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
        diff: { text: fixture("golden/pr.diff") },
        repoRoot: "/home/runner/work/demo/demo",
        threshold: 70,
        repoFiles: [".mcp.json", "README.md", "src/math.ts", "src/new.ts", "src/utils/new-name.ts"],
        ...(agentConfigSources === undefined ? {} : { agentConfigSources }),
      });
    expect(run().verdict, "control: the run does not fail without the token").not.toBe("fail");
    const report = run(sources);
    const found = report.messages.filter((m) => m.code.startsWith("AGENT_CONFIG_SECRET_"));
    expect(found.map(({ code, level }) => ({ code, level }))).toEqual([
      { code: "AGENT_CONFIG_SECRET_S01", level: "error" },
    ]);
    expect(report.verdict).toBe("fail");
    const json = JSON.stringify(report);
    for (const part of TOKEN.split(".")) expect(json.includes(part.slice(0, 20))).toBe(false);
  });
});

describe("installation tokens are redacted whole (CORE-1645)", () => {
  it("in a failure text and after a Bearer scheme", () => {
    for (const redact of [redactSecrets, redactMessage]) {
      expect(redact(`expected ${TOKEN} to be valid`)).toBe("expected [redacted:S01] to be valid");
      expect(redact(`authorization: Bearer ${TOKEN}`)).toBe("authorization: Bearer [redacted:S01]");
    }
  });

  it("the span ends at the token, whatever comes after it", () => {
    for (const after of ["", ".", ". Next", "'", '"', ",b", "\r\n", ")", " x"]) {
      const { spans, expected } = placed("token ", TOKEN, after);
      expect(spans, JSON.stringify(after)).toEqual(expected);
    }
  });

  it("in an assignment, a URL's user part and a query", () => {
    const cases: Array<[before: string, after: string]> = [
      ["GITHUB_TOKEN=", "\n"],
      [`https${COLON_SLASHES}x-access-token:`, "@github.com/a/b"],
      [`https${COLON_SLASHES}deploy:`, "@github.com/a/b"],
      [`https${COLON_SLASHES}`, "@github.com/a/b"],
      [`https${COLON_SLASHES}api.internal.io/x?token=`, "&x=1"],
    ];
    for (const [before, after] of cases) {
      const { spans, expected } = placed(before, TOKEN, after);
      expect(spans, before).toEqual(expected);
    }
  });

  it("at any length, with a long app id, at the shortest runs, and twice on a line", () => {
    const tokens: Array<[string, string]> = [
      ["about 4,000 characters", installationToken({ payload: 3_600 })],
      // The older ghs_ rule matches the first 40 characters of this one; the whole token must win.
      ["an app id of 40 characters", installationToken({ appId: cut(40, 5, ALPHANUMERIC) })],
      ["the shortest runs", installationToken({ appId: "1", header: 10, payload: 10, signature: 20 })],
    ];
    for (const [label, token] of tokens) {
      const { spans, expected } = placed("see ", token, " here");
      expect(spans, label).toEqual(expected);
    }
    const other = installationToken({ seed: 9 });
    expect(redactSecrets(`${TOKEN} ${other}`)).toBe("[redacted:S01] [redacted:S01]");
  });

  it("a private key straight after a token is found and redacted too, for every shape whose characters include -", () => {
    const label = "PRIVATE" + " KEY-----";
    const key = `-----BEGIN RSA ${label}\nMIIBODY\n-----END RSA ${label}`;
    const tokens: Array<[id: string, token: string]> = [
      ["S01", TOKEN],
      ["S02", `${"sk-" + "ant-"}${cut(40, 3, ALPHANUMERIC)}`],
      ["S03", `${"sk-" + "proj-"}${cut(40, 3, ALPHANUMERIC)}`],
      ["S06", `${"xox" + "b-"}${cut(40, 3, ALPHANUMERIC)}`],
    ];
    for (const [id, token] of tokens) {
      expect(findSecretSpans(token + key), id).toEqual([
        { id, start: 0, end: token.length },
        { id: "S08", start: token.length, end: token.length + key.length },
      ]);
      expect(redactSecrets(token + key), id).toBe(`[redacted:${id}][redacted:S08]`);
    }
    // No private key follows, so the whole run stays the span.
    const other = `${TOKEN}-----BEGIN`;
    expect(findSecretSpans(`${other} CERTIFICATE-----`)).toEqual([{ id: "S01", start: 0, end: other.length }]);
  });

  it("a URL or key value that runs into a private key is not cut short: S08 names the key, S10 the whole value", () => {
    const label = "PRIVATE" + " KEY-----";
    const key = `-----BEGIN RSA ${label}\nMIIBODY\n-----END RSA ${label}`;
    const value = `${cut(24, 3, ALPHANUMERIC)}&token=abc`;
    expect(redactSecrets(`API_KEY=${value},${key}`)).toBe("API_KEY=[redacted],[redacted:S08]");
    const before = `https${COLON_SLASHES}api.internal.io/x?token=a`;
    expect(findSecretSpans(before + key)).toEqual([
      { id: "S08", start: before.length, end: before.length + key.length },
    ]);
  });

  it("the older formats are found as before", () => {
    const old = ["p", "o", "u", "s", "r"].map((kind) => `gh${kind}_${cut(36, 3, ALPHANUMERIC)}`);
    old.push(`${"github" + "_pat_"}${cut(22, 2, ALPHANUMERIC)}_${cut(59, 4, ALPHANUMERIC)}`);
    for (const token of old) {
      const { spans, expected } = placed("see ", token, " here");
      expect(spans, token.slice(0, 6)).toEqual(expected);
    }
  });
});

describe("text that is not an installation token (CORE-1645)", () => {
  it("the fixture of ordinary text after ghs_ holds no span", () => {
    const text = fixture("secrets/installation-token-near-misses.txt");
    expect(text.split("ghs_").length, "control: the fixture holds the prefix").toBeGreaterThan(5);
    expect(findSecretSpans(text)).toEqual([]);
  });

  it("a token one step from the shape gives no span", () => {
    const nearMisses: Array<[string, string]> = [
      ...["a", "1", "_", "-"].map((c): [string, string] => [`preceded by ${c}`, c + TOKEN]),
      ["one dot", TOKEN.slice(0, TOKEN.lastIndexOf("."))],
      ["a header of 9", installationToken({ header: 9 })],
      ["a payload of 9", installationToken({ payload: 9 })],
      ["a signature of 19", installationToken({ signature: 19 })],
      ["a header that is not JSON", TOKEN.replace(HEADER_START, "abc")],
      ["no app id", TOKEN.replace("1234567_", "")],
      // docs/LIMITS.md: GitHub has not published the next format of user-to-server tokens, so S01 does not guess it.
      ["a ghu_ prefix", TOKEN.replace(GHS, "gh" + "u_")],
      ["a space for a dot", TOKEN.replace(".", " ")],
    ];
    for (const [label, token] of nearMisses) expect(findSecretSpans(`see ${token} here`), label).toEqual([]);
  });
});

describe("installation tokens are found in linear time (CORE-1645)", () => {
  const START = `${GHS}1_${HEADER_START}`;
  const HEAD = START + "a".repeat(12);
  const inputs: Array<[label: string, before: string, unit: string]> = [
    ["starts after a key character", "a", HEAD],
    ["starts in one run", "", HEAD],
    ["starts after dots", "", `${HEAD}.`],
    ["two runs and no signature", "", `${HEAD}.${"b".repeat(12)}. `],
    ["one long run", START, "b"],
  ];
  for (const [label, before, unit] of inputs) {
    it(`${label}: 512 KiB takes less than 8 times as long as 128 KiB`, async () => {
      const text = (length: number) => (before + unit.repeat(Math.ceil(length / unit.length))).slice(0, length);
      const small = text(128 * 1024);
      const large = text(512 * 1024);
      findSecretSpans(small);
      const start = threadCpuMs();
      findSecretSpans(large);
      expect(threadCpuMs() - start, "one call finishes within 15 s of CPU time").toBeLessThan(15_000);
      const growth = await measureGrowth(
        () => findSecretSpans(small),
        () => findSecretSpans(large),
      );
      expect(growth.ratio, growth.detail).toBeLessThan(8);
    }, 300_000);
  }

  // One regular expression for the whole token backtracks over a run and overflows its stack at this size.
  it("a run of 16 MiB does not throw", () => {
    expect(findSecretSpans(START + "b".repeat(16 * 1024 * 1024))).toEqual([]);
  }, 60_000);
});
