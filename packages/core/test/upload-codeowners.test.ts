import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parseCodeowners } from "../src/codeowners.js";
import type { Report } from "../src/report.js";
import { utf8ByteLength } from "../src/text.js";
import { buildUploadBundle } from "../src/upload/bundle.js";
import {
  buildUploadCodeowners,
  UPLOAD_CODEOWNERS_MAX_BYTES,
  UPLOAD_CODEOWNERS_MAX_OWNERS,
  UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS,
  UPLOAD_CODEOWNERS_MAX_RULES,
  UPLOAD_CODEOWNERS_OWNER_PATTERN,
  type UploadCodeowners,
} from "../src/upload/codeowners.js";
import { buildUploadMeta, type UploadMeta } from "../src/upload/meta.js";

// CORE-1163: the CODEOWNERS rules the upload's meta.json can carry.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

/** What pharn-app accepts as a meta.json, in bytes; a larger one is refused with the whole run. */
const APP_META_MAX_BYTES = 262_144;
/** A GitHub token shape, built here so that no token is committed. */
const SECRET = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;

const validator = () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true, validateFormats: false });
  return ajv.compile(JSON.parse(read("schema/upload-meta.v1.json")));
};

/** The report of fixtures/upload with the meta of a push run. */
function pushReport(): Report {
  const report = JSON.parse(read("fixtures/upload/report.json")) as Report;
  return {
    ...report,
    meta: {
      event: "push",
      repository: "acme/widgets",
      repositoryId: 4242,
      headSha: "b".repeat(40),
      baseSha: "a".repeat(40),
      scope: "ci/check",
      runId: 123456789,
      runAttempt: 1,
      actor: "octocat",
      upload: { status: "skipped" },
    },
  };
}

const EXTRA = { version: "0.0.0-fixture", createdAt: "2026-10-26T12:00:00.000Z", commentUrl: null };

function metaJsonOf(codeowners?: UploadCodeowners): string {
  const meta = buildUploadMeta(pushReport(), codeowners === undefined ? EXTRA : { ...EXTRA, codeowners });
  return buildUploadBundle(pushReport(), meta as UploadMeta).metaJson;
}

/** Every rule line of the file is sent, a dropped line or a dropped rule. */
function expectAllCounted(text: string, section: UploadCodeowners) {
  expect(section.rules.length + section.droppedLines + section.droppedRules).toBe(parseCodeowners(text).length);
}

describe("buildUploadCodeowners", () => {
  it("gives the thirty rules of the fixture in file order, and no comment text", () => {
    const text = read("fixtures/upload/codeowners/thirty-rules.txt");
    expect(text, "control: the fixture has CRLF lines").toContain("\r\n");
    expect(text, "control: the comments hold the word").toContain("zanzibar");
    const section = buildUploadCodeowners(text);
    expect(section).toEqual(JSON.parse(read("fixtures/upload/codeowners/thirty-rules.json")));
    expect(section.rules).toHaveLength(30);
    expect(JSON.stringify(section)).not.toContain("zanzibar");
    expectAllCounted(text, section);
  });

  it("gives an empty list for a file with no rule", () => {
    const none = { rules: [], droppedRules: 0, droppedLines: 0, droppedOwners: 0 };
    expect(buildUploadCodeowners("")).toEqual(none);
    expect(buildUploadCodeowners("# only a comment\n\n")).toEqual(none);
  });

  it("drops and counts an owner it cannot use, and keeps a rule left with no owner", () => {
    const text = read("fixtures/upload/codeowners/unusable-owners.txt").replaceAll("<SECRET>", SECRET);
    const section = buildUploadCodeowners(text);
    expect(section).toEqual({
      rules: [
        { pattern: "/first/", owners: ["@octocat"] },
        { pattern: "/email/", owners: ["@octocat"] },
        { pattern: "/word/", owners: ["@hubot"] },
        { pattern: "/bot/", owners: [] },
        { pattern: "/long-login/", owners: ["@acme/web"] },
        { pattern: "/secret-owner/", owners: [] },
        { pattern: "/forms/", owners: ["@mona_acme"] },
        { pattern: "/repeated/", owners: ["@octocat"] },
        { pattern: "/wrapped/", owners: ["@octocat"] },
        { pattern: "@acme/web", owners: [] },
        { pattern: "/last/", owners: ["@acme/web"] },
      ],
      droppedRules: 0,
      droppedLines: 0,
      // 1 e-mail, 1 word, 1 bot, 1 long login, 1 secret, 5 forms and 1 repeated e-mail counted once.
      droppedOwners: 11,
    });
    expect(JSON.stringify(section)).not.toContain(SECRET);
    expectAllCounted(text, section);
  });

  // The line may be the rule in force for the paths of any rule above it, so those rules are cut with it.
  const CASES = read("fixtures/upload/codeowners/unusable-lines.txt")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line): [string, string] => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]);

  it("has the cases of the fixture", () => {
    expect(CASES).toHaveLength(30);
  });

  it.each(CASES)("stops at a line it cannot send, and cuts every rule above it: %s", (_label, written) => {
    const line = written
      .replaceAll("<SECRET>", SECRET)
      .replaceAll("<LONG>", "x".repeat(UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS))
      .replace(/\\u\{([0-9a-f]+)\}/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
    const above = "/above/ @acme/old-team dev@example.com\n* @acme/old-team\n";
    const text = `${above}${line}\n/below/ @acme/web\n/last/ @octocat\n`;
    const section = buildUploadCodeowners(text);
    expect(section).toEqual({
      rules: [
        { pattern: "/below/", owners: ["@acme/web"] },
        { pattern: "/last/", owners: ["@octocat"] },
      ],
      droppedRules: parseCodeowners(text).length - 3,
      droppedLines: 1,
      droppedOwners: 0,
    });
    expect(section.droppedRules).toBeGreaterThanOrEqual(2);
    expectAllCounted(text, section);

    // As the last line of the file it leaves nothing to send.
    expect(buildUploadCodeowners(`${above}${line}\n`)).toMatchObject({ rules: [], droppedLines: 1 });
  });

  it("sends a path that has an @ in it, with the rules above it", () => {
    const patterns = [
      "patches/react@18.2.0.patch",
      "/types@2/",
      "*@2x.png",
      "icons/logo@2x.png",
      "@types/node/",
      "/packages/@acme/ui/",
      "/a/\\#b@c",
      "/my\\ files/",
      "/my\\ files/react@18.2.0.patch",
      "/my\\ pkgs/@acme/ui/",
      "/notes\\ ",
    ];
    const text = ["* @octocat", ...patterns.map((pattern) => `${pattern} @acme/web`)].join("\r\n");
    expect(buildUploadCodeowners(text)).toEqual({
      rules: [
        { pattern: "*", owners: ["@octocat"] },
        ...patterns.map((pattern) => ({ pattern, owners: ["@acme/web"] })),
      ],
      droppedRules: 0,
      droppedLines: 0,
      droppedOwners: 0,
    });
  });

  it("keeps a pattern of exactly the limit, and the first 50 owners of a rule", () => {
    const longest = "x".repeat(UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS);
    expect(buildUploadCodeowners(`${longest} @a\n`).rules).toEqual([{ pattern: longest, owners: ["@a"] }]);
    const owners = Array.from({ length: UPLOAD_CODEOWNERS_MAX_OWNERS + 3 }, (_, i) => `@user-${i}`);
    expect(buildUploadCodeowners(`* ${owners.join(" ")} @USER-0\n`)).toEqual({
      rules: [{ pattern: "*", owners: owners.slice(0, UPLOAD_CODEOWNERS_MAX_OWNERS) }],
      droppedRules: 0,
      droppedLines: 0,
      droppedOwners: 3,
    });
  });

  it("keeps the last 1,000 of 1,200 rules: the last match wins, so the first ones are cut", () => {
    const text = Array.from({ length: 1200 }, (_, i) => `/dir-${i}/ @octocat\n`).join("");
    const section = buildUploadCodeowners(text);
    expect(section.rules).toHaveLength(UPLOAD_CODEOWNERS_MAX_RULES);
    expect(section.rules[0]?.pattern).toBe("/dir-200/");
    expect(section.rules.at(-1)?.pattern).toBe("/dir-1199/");
    expect(section).toMatchObject({ droppedRules: 200, droppedLines: 0, droppedOwners: 0 });
    expectAllCounted(text, section);
  });

  it("counts every line before the cut as a dropped rule, and none of its owners", () => {
    const filler = Array.from({ length: UPLOAD_CODEOWNERS_MAX_RULES }, (_, i) => `/dir-${i}/ @octocat\n`).join("");
    const text = `/a\u00a0b/ @octocat\n/mail/ dev@example.com\n${filler}`;
    const section = buildUploadCodeowners(text);
    expect(section).toMatchObject({ droppedRules: 2, droppedLines: 0, droppedOwners: 0 });
    expect(section.rules).toHaveLength(UPLOAD_CODEOWNERS_MAX_RULES);
    expectAllCounted(text, section);
  });

  it("stops at the byte budget before the rule cap, so meta.json stays under what the app accepts", () => {
    // Two-byte and escaped characters: the budget is counted in the bytes of meta.json, not in characters.
    const text = Array.from({ length: 900 }, (_, i) => `/${"é\\\\".repeat(150)}${i}/ @octocat @acme/web\n`).join("");
    const section = buildUploadCodeowners(text);
    expect(section.rules.length).toBeLessThan(UPLOAD_CODEOWNERS_MAX_RULES);
    expect(section.rules.length).toBeGreaterThan(100);
    expect(section.droppedRules).toBe(900 - section.rules.length);
    expectAllCounted(text, section);

    const metaJson = metaJsonOf(section);
    const added = utf8ByteLength(metaJson) - utf8ByteLength(metaJsonOf());
    expect(added).toBeLessThanOrEqual(UPLOAD_CODEOWNERS_MAX_BYTES);
    // The estimate is close: one more rule would not have fitted.
    expect(added).toBeGreaterThan(UPLOAD_CODEOWNERS_MAX_BYTES - 2_000);
    expect(utf8ByteLength(metaJson)).toBeLessThan(APP_META_MAX_BYTES);
    expect(validator()(JSON.parse(metaJson))).toBe(true);
  });
});

describe("the codeowners section of meta.json", () => {
  it("equals the golden of a push run, validates, and sits before commentUrl", () => {
    const section = buildUploadCodeowners(read("fixtures/upload/codeowners/thirty-rules.txt"));
    const metaJson = metaJsonOf(section);
    expect(metaJson).toBe(read("fixtures/upload/bundle-golden/meta-codeowners.json"));
    expect(Object.keys(JSON.parse(metaJson)).slice(-2)).toEqual(["codeowners", "commentUrl"]);
    const validate = validator();
    expect(validate(JSON.parse(metaJson)), JSON.stringify(validate.errors)).toBe(true);
  });

  it("is absent when the caller gives none, and shares nothing with what it was given", () => {
    expect(metaJsonOf()).not.toContain("codeowners");
    const section = buildUploadCodeowners("* @octocat\n");
    const meta = buildUploadMeta(pushReport(), { ...EXTRA, codeowners: section }) as UploadMeta;
    expect(meta.codeowners).toEqual(section);
    expect(meta.codeowners).not.toBe(section);
    expect(meta.codeowners?.rules[0]?.owners).not.toBe(section.rules[0]?.owners);
  });

  it("is refused by the schema with an extra key, too many rules, a bad owner or pattern, or a missing count", () => {
    const golden = JSON.parse(read("fixtures/upload/bundle-golden/meta-codeowners.json"));
    const validate = validator();
    const accepts = (codeowners: unknown) => validate({ ...golden, codeowners });
    const rule = { pattern: "*", owners: ["@octocat"] };
    const section = { rules: [rule], droppedRules: 0, droppedLines: 0, droppedOwners: 0 };
    const rules = (n: number) => Array.from({ length: n }, () => rule);
    expect(accepts(section), "control").toBe(true);
    expect(accepts({ ...section, rules: rules(UPLOAD_CODEOWNERS_MAX_RULES) }), "1,000 rules").toBe(true);
    expect(accepts({ ...section, rules: [{ pattern: "*", owners: [] }] }), "no owners").toBe(true);

    expect(accepts({ ...section, rules: rules(UPLOAD_CODEOWNERS_MAX_RULES + 1) }), "1,001 rules").toBe(false);
    expect(accepts({ ...section, path: "CODEOWNERS" }), "an extra key").toBe(false);
    expect(accepts({ ...section, rules: [{ ...rule, raw: "* @octocat" }] }), "an extra key in a rule").toBe(false);
    expect(accepts({ ...section, rules: [{ pattern: "*" }] }), "no owners key").toBe(false);
    for (const key of ["rules", "droppedRules", "droppedLines", "droppedOwners"]) {
      const { [key]: _dropped, ...rest } = section as Record<string, unknown>;
      expect(accepts(rest), `missing ${key}`).toBe(false);
    }
    expect(accepts({ ...section, droppedRules: -1 }), "a negative count").toBe(false);
    for (const owner of ["dev@example.com", "octocat", "@dependabot[bot]", `@${"a".repeat(40)}`, "@a/b/c", ""]) {
      expect(accepts({ ...section, rules: [{ pattern: "*", owners: [owner] }] }), `owner ${owner}`).toBe(false);
    }
    const many = Array.from({ length: UPLOAD_CODEOWNERS_MAX_OWNERS + 1 }, (_, i) => `@u${i}`);
    expect(accepts({ ...section, rules: [{ pattern: "*", owners: many }] }), "51 owners").toBe(false);
    expect(accepts({ ...section, rules: [{ pattern: "*", owners: ["@a", "@a"] }] }), "a repeated owner").toBe(false);
    for (const pattern of ["", "x".repeat(UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS + 1), "a\nb"]) {
      expect(accepts({ ...section, rules: [{ pattern, owners: [] }] }), `pattern ${pattern.length}`).toBe(false);
    }
  });

  it("has the limits of the code in the schema", () => {
    const { codeowners } = JSON.parse(read("schema/upload-meta.v1.json")).properties;
    const { pattern, owners } = codeowners.properties.rules.items.properties;
    expect(codeowners.properties.rules.maxItems).toBe(UPLOAD_CODEOWNERS_MAX_RULES);
    expect(pattern.maxLength).toBe(UPLOAD_CODEOWNERS_MAX_PATTERN_CHARS);
    expect(owners.maxItems).toBe(UPLOAD_CODEOWNERS_MAX_OWNERS);
    expect(owners.items.pattern).toBe(UPLOAD_CODEOWNERS_OWNER_PATTERN);
  });
});
