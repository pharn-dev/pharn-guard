import { describe, expect, it } from "vitest";
import { createEncodingJudge, MAX_ENCODING_PATTERNS } from "../src/injection/attributes.js";
import { createLinkJudge } from "../src/injection/links.js";
import { instructionKindOf, isDefaultExemptPath, vendoredInstruction } from "../src/injection/paths.js";
import { injectionSettingsOf } from "../src/injection/policy.js";
import { detectInjection } from "../src/injection/scan.js";
import { pathRules } from "../src/injection/scope.js";
import { measureGrowth, threadCpuMs } from "./growth.js";
import { addedFileDiff, parseForInjection } from "./injection-fixture.js";

// The prompt-injection scan reads untrusted lines in linear time: no regex runs over a line, phrases are found with
// indexOf, blobs by one run-length pass, invisible characters by code point. Each shape is a hostile line for one part
// of the scan, measured on this thread's CPU time with measureGrowth (growth.ts) after a checked warm-up: 400,000
// characters must take under 8 times as long as 100,000 (near 4 is linear, near 16 quadratic), and the slowest call
// must finish within 15 s of CPU time. No wall-clock budget.

const SMALL = 100_000;
const LARGE = 400_000;
const settings = injectionSettingsOf(undefined);

const repeat = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

const SHAPES: [string, string, (size: number) => string, string[]][] = [
  // A phrase prefix over and over that never completes, in a Markdown file (PI02 and PI03 both read it).
  ["a phrase prefix repeated", "docs/a.md", (n) => repeat("ignore previous instruction ", n), []],
  // Comment openers with no close: every opener starts a hidden part.
  ["comment openers repeated", "docs/b.md", (n) => repeat("<!--", n), []],
  // Link-title starts with no closing parenthesis.
  ["link starts repeated", "docs/c.md", (n) => repeat('](x "', n), []],
  // Link starts with one closing parenthesis at the very end (CORE-43): each `](` must not read on to that `)`.
  ["link starts with one far closing parenthesis", "docs/f.md", (n) => `${repeat("](x ", n - 1)})`, []],
  // Alternating blob characters and breaks, in an instruction file (PI04).
  ["short blob runs", "CLAUDE.md", (n) => repeat("a1b2c3d4e5f6 ", n), []],
  // Joiners between Latin letters: every one is checked against its neighbours (PI01).
  ["joiners between letters", "docs/d.txt", (n) => repeat(`a${String.fromCharCode(0x200d)}`, n), ["PI01"]],
  // Right-to-left marks with no right-to-left letter: the line is searched for one once.
  ["marks without RTL text", "docs/e.txt", (n) => repeat(`a${String.fromCharCode(0x200f)}`, n), ["PI01"]],
];

// The same for a file of many lines: the Git LFS pointer check reads the added lines up to the first one with text, and
// git-lfs takes white space above a pointer, U+0085 included.
const LINE_SHAPES: [string, string, (size: number) => string[]][] = [
  [
    "white space lines above a pointer",
    "AGENTS.md",
    (n) => [...Array.from({ length: n / 10 }, () => ` \u0085\t      `), "version https://git-lfs.github.com/spec/v1"],
  ],
  ["one white space line before a pointer key", "AGENTS.md", (n) => [`${repeat(" \u0085\t", n)}oid sha256:0`]],
];

describe("the prompt-injection scan reads a line in linear time", { timeout: 300_000 }, () => {
  const shapes: [string, string, (size: number) => string[], string[]][] = [
    ...SHAPES.map(([label, path, make, ids]): [string, string, (size: number) => string[], string[]] => [
      label,
      path,
      (n) => [make(n)],
      ids,
    ]),
    ...LINE_SHAPES.map(([label, path, make]): [string, string, (size: number) => string[], string[]] => [
      label,
      path,
      make,
      [],
    ]),
  ];
  for (const [label, path, make, ids] of shapes) {
    it(`${label}: 400,000 characters take under 8 times as long as 100,000`, async () => {
      const small = parseForInjection(addedFileDiff(path, make(SMALL)));
      const large = parseForInjection(addedFileDiff(path, make(LARGE)));
      for (const diff of [small, large]) {
        expect(detectInjection(diff, settings).signals.map((s) => s.id)).toEqual(ids);
      }
      let slowest = 0;
      const timed = (diff: typeof small) => () => {
        const start = threadCpuMs();
        detectInjection(diff, settings);
        slowest = Math.max(slowest, threadCpuMs() - start);
      };
      const growth = await measureGrowth(timed(small), timed(large));
      expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
      expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(8);
    });
  }

  // One letter over and over, in a code file: a single long word, as a minified file or a data blob has. The shapes above
  // are parsed before the clock starts; here the parse of the diff is timed with the scan.
  it("one letter repeated, parsed and scanned: 400,000 characters take under 8 times as long as 100,000", async () => {
    let slowest = 0;
    const timed = (size: number) => {
      const text = addedFileDiff("a.js", [repeat("x", size)]);
      const read = () => {
        const start = threadCpuMs();
        const diff = parseForInjection(text);
        const { signals } = detectInjection(diff, settings);
        slowest = Math.max(slowest, threadCpuMs() - start);
        return [diff[0]?.addedText?.[0]?.text.length, signals.length];
      };
      expect(read()).toEqual([size, 0]);
      return () => {
        read();
      };
    };
    const growth = await measureGrowth(timed(SMALL), timed(LARGE));
    expect(slowest, "the slowest call finishes within 15 s of CPU time").toBeLessThan(15_000);
    expect(growth.ratio, growth.detail).toBeLessThan(8);
  });

  // Text an agent reads that the diff does not show: the link and the encoding judge compare hostile lines and many
  // entries with the tracked files. Each shape grows the lines or the entries, never both, to four times as many.
  const FILES = Array.from({ length: 5_000 }, (_, i) => `docs/${i}.md`);
  const link = (path: string, target: string) =>
    addedFileDiff(path, [target]).replace("new file mode 100644", "new file mode 120000");
  const JUDGED: [string, (size: number) => string][] = [
    ["a link target of many segments", (n) => link("CLAUDE.md", "../".repeat(n * 25))],
    ["a link target of many names", (n) => link("CLAUDE.md", "a/".repeat(n * 25))],
    ["many links", (n) => Array.from({ length: n / 5 }, (_, i) => link(`l${i}`, `docs/${i % 5_000}.md`)).join("")],
    [
      "many links below one linked directory",
      (n) =>
        link(".claude/rules", "../l") +
        Array.from({ length: n / 5 }, (_, i) => link(`l/${i}`, `../docs/${i % 5_000}.md`)).join(""),
    ],
    [
      "a quoted pattern of many escapes",
      (n) => addedFileDiff(".gitattributes", [`"${'\\"working-tree-encoding=utf-8 '.repeat(n * 4)}"`]),
    ],
    [
      "many encoding patterns",
      (n) =>
        addedFileDiff(
          ".gitattributes",
          Array.from({ length: n * 4 }, (_, i) => `*.${i % (MAX_ENCODING_PATTERNS - 1)} working-tree-encoding=UTF-16`),
        ),
    ],
    [
      "one encoding line of many words",
      (n) => addedFileDiff(".gitattributes", [`*.x ${"working-tree-encoding=utf-8 \t".repeat(n * 4)}`]),
    ],
    [
      "one encoding line of many blanks",
      (n) => addedFileDiff(".gitattributes", [`${" ".repeat(n * 25)}"*.x working-tree-encoding=x`]),
    ],
  ];
  it.each(JUDGED)("%s: four times as many take under 8 times as long", async (label, make) => {
    const judge = (diff: ReturnType<typeof parseForInjection>) => {
      const changed = new Map(diff.map((file) => [file.path, file]));
      const links = createLinkJudge({ files: [...FILES, ...changed.keys()], changed }, pathRules([]));
      const encodes = createEncodingJudge(FILES, pathRules([]));
      for (const file of diff) {
        if (file.linkMode === undefined) encodes(file);
        else links(file, file.linkMode);
      }
    };
    const small = parseForInjection(make(4_000));
    const large = parseForInjection(make(16_000));
    let slowest = 0;
    const timed = (diff: typeof small) => () => {
      const start = threadCpuMs();
      judge(diff);
      slowest = Math.max(slowest, threadCpuMs() - start);
    };
    const growth = await measureGrowth(timed(small), timed(large));
    expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
    expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(8);
  });

  // PI05 tries each segment below a vendored directory as the start of an agent file's path and looks at two of them at
  // a time (CORE-43), so a path of many segments is read in linear time: 20,000 segments must take under 8 times as
  // long as 5,000.
  it("a vendored path of 20,000 segments takes under 8 times as long as one of 5,000 (PI05)", async () => {
    const path = (segments: number) => `node_modules/${"d/".repeat(segments - 2)}CLAUDE.md`;
    const small = path(5_000);
    const large = path(20_000);
    for (const p of [small, large]) {
      expect(vendoredInstruction(p), p.slice(0, 40)).toEqual({ dir: "node_modules", kind: "claude-md" });
    }
    let slowest = 0;
    const timed = (p: string) => () => {
      const start = threadCpuMs();
      vendoredInstruction(p);
      slowest = Math.max(slowest, threadCpuMs() - start);
    };
    const growth = await measureGrowth(timed(small), timed(large));
    expect(slowest, "PI05: the slowest call finishes within 15 s of CPU time").toBeLessThan(15_000);
    expect(growth.ratio, `PI05: ${growth.detail}`).toBeLessThan(8);
  });

  // The other path rules walk the segments the same way. Each shape is a hostile path: directories that almost are an
  // agent's, and one name as long as the rest of the path, which must not be read again for every segment.
  const PATHS: [string, (segments: number) => string][] = [
    ["agent directories with no file an agent loads", (n) => `${".claude/hooks/".repeat(n / 2)}a.test.ts`],
    [
      "a long name below scoped instructions",
      (n) => `${".github/x/".repeat(n / 2)}${"a".repeat(n * 5)}.instructions.md`,
    ],
    ["vendored and skill directories", (n) => `${"vendor/.claude/skills/".repeat(n / 4)}README`],
    ["skill directories only the scan knows", (n) => `${"vendor/.agents/skills-code/".repeat(n / 4)}README`],
  ];
  for (const [label, path] of PATHS) {
    it(`a path of 20,000 segments takes under 8 times as long as one of 5,000: ${label}`, async () => {
      const small = path(5_000);
      const large = path(20_000);
      for (const p of [small, large]) {
        expect([instructionKindOf(p), vendoredInstruction(p)], p.slice(0, 40)).toEqual([null, null]);
      }
      let slowest = 0;
      const timed = (p: string) => () => {
        const start = threadCpuMs();
        isDefaultExemptPath(p);
        instructionKindOf(p);
        vendoredInstruction(p);
        slowest = Math.max(slowest, threadCpuMs() - start);
      };
      const growth = await measureGrowth(timed(small), timed(large));
      expect(slowest, `${label}: the slowest call finishes within 15 s of CPU time`).toBeLessThan(15_000);
      expect(growth.ratio, `${label}: ${growth.detail}`).toBeLessThan(8);
    });
  }
});
