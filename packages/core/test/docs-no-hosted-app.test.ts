import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// CORE-1927: the hosted app at pharn.dev is closed. No document offers it, shows the permission it needed or sets an input it
// had, and where one is named the text says that it is closed or which releases called it. The changelog is history, and so
// are the measurements and the design notes.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HISTORY = /^(CHANGELOG\.md$|\.agents\/|\.claude\/|fixtures\/|docs\/(precision|spikes)\/)/;
const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: ROOT,
  encoding: "utf8",
}).split("\0");
const documents = [...new Set(tracked)]
  .filter((path) => /\.md$|^examples\/.*\.ya?ml$/.test(path) && !HISTORY.test(path) && existsSync(`${ROOT}${path}`))
  .map((path) => ({ path, text: readFileSync(`${ROOT}${path}`, "utf8") }));

/** The paragraphs of a document, and each row of its tables on its own. */
const passages = (text: string) =>
  text.split(/\n[ \t]*\n/).flatMap((block) => (/^\s*\|/.test(block) ? block.split("\n") : [block]));
/** Every passage of every document that `wrong` finds something in. */
const found = (wrong: (passage: string) => boolean) =>
  documents.flatMap(({ path, text }) =>
    passages(text)
      .filter(wrong)
      .map((passage) => `${path}: ${passage.trim().slice(0, 160)}`),
  );

describe("the documents after the hosted app", () => {
  it("control: the documents were found", () => {
    const paths = documents.map(({ path }) => path);
    for (const path of [
      "README.md",
      "SECURITY.md",
      "docs/action.md",
      "docs/THREAT-MODEL.md",
      "examples/workflows/vitest.yml",
    ])
      expect(paths).toContain(path);
  });

  it("no example grants id-token: write or sets an input the app had", () => {
    expect(found((passage) => /^\s*(- )?id-token: *write/m.test(passage))).toEqual([]);
    expect(found((passage) => /^\s+(app-url|upload|upload-codeowners):/m.test(passage))).toEqual([]);
    expect(found((passage) => /^\s+policy: *["']?(auto|required)\b/m.test(passage))).toEqual([]);
  });

  it("a text that names the app says that it is closed, or which releases called it", () => {
    // The badge that links to the site and the contact address name the domain, not the app.
    const named = (passage: string) =>
      /pharn\.dev/.test(passage.replaceAll(/\]\(https:\/\/pharn\.dev\)|@pharn\.dev/g, ""));
    expect(found((passage) => named(passage) && !/closed|0\.18\.0/.test(passage))).toEqual([]);
  });

  it("no link leads to a document that went with it", () => {
    expect(found((passage) => /\((\.\/|\.\.\/)*(docs\/)?(upload|fix-task|unattended-fixes)\.md/.test(passage))).toEqual(
      [],
    );
    expect(found((passage) => /(upload-meta|fix-task)\.v1\.json\)/.test(passage))).toEqual([]);
  });

  it("pharn-loop is called released", () => {
    expect(found((passage) => /pharn-loop/.test(passage) && /\bplanned\b|not yet released/.test(passage))).toEqual([]);
  });
});
