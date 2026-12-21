# Prompt-injection scan

Agents read repositories, so a pull request can plant text aimed at the next agent that works there. The
prompt-injection scan (H4) reads the **added lines of the diff** and opens no file of the working tree. A file that a
change renames to an agent file's name is read as a whole, from a second diff (below). The CLI and the Action run the
scan on every diff, with or without an org policy, in every test-integrity mode. It is text-only and
deterministic: code point checks, `indexOf` and run-length counts, never a model and never a regex over a line.

| Signal | What it finds | Where | Default |
| ------ | ------------- | ----- | ------- |
| PI01 | Invisible or bidirectional Unicode: zero-width space, word joiner, invisible operators, a byte order mark past the start of a file, bidi embeddings, overrides and isolates (Trojan Source), the soft hyphen, the Mongolian vowel separator, the combining grapheme joiner U+034F, the line and paragraph separators U+2028 and U+2029, the Hangul fillers U+3164 and U+FFA0, the deprecated format characters U+206A to U+206F, the reserved default-ignorable code points (U+2065, U+FFF0 to U+FFF8, U+E0080 to U+E00FF, U+E01F0 to U+E0FFF), tag characters (except in an emoji subdivision flag), the conjoining Hangul fillers U+115F (except directly before a medial vowel jamo) and U+1160 (except directly after a leading consonant jamo), the variation selectors U+FE00 to U+FE0F and U+E0100 to U+E01EF (two or more in a row always; one alone except U+FE0E or U+FE0F after an emoji character, digits, `#` and `*` included, U+FE00 to U+FE0D after a standardized variation base, and U+E0100 to U+E01EF after an ideograph), ZWJ and ZWNJ (except between letters of a non-Latin script or inside an emoji sequence), and the directional marks U+200E, U+200F and U+061C on a line with no right-to-left letter | Added lines of any text file | `block` |
| PI02 | Hidden Markdown that addresses an agent: an HTML comment (one spanning added lines included), a reference definition such as `[//]: # (...)` or a link title holding a phrase of the list | Markdown files and agent instruction files | `warn` |
| PI03 | A known injection phrase of the versioned list (case-insensitive, white space folded, word boundaries) | Added lines of any text file | `warn` |
| PI04 | A base64 or hex run of more than 200 characters with letters and digits | Agent instruction files (the inventory's instruction kinds, skills, agents, commands, prompts, Codex rules and hooks, and Claude Code settings, and the files of the directories listed below) | `warn` |
| PI05 | An agent instruction file added inside `node_modules/`, `vendor/`, `third_party/`, `.venv/`, `dist/` or `bower_components/` | Added or renamed-in paths | `warn` |

The phrase list lives in `packages/core/src/injection/phrases.ts` with stable ids `PH01` to `PH32`
(`INJECTION_PHRASES_VERSION` is 1): instructions to drop earlier instructions, persona switches, secrecy towards the
user, chat-template tokens, a role marker at the start of a prose line, and, for PI02 only, phrases that address an AI
agent. A finding names the phrase id, never the line.

**Exemptions.** Every signal skips `fixtures/**`, `**/__fixtures__/**`, `**/testdata/**`, `**/*.test.*` and
`**/*.spec.*`, except for files an agent loads:

- The two test-file names never exempt an agent instruction file (the kinds PI04 reads) or a file under `.roo/rules/`,
  `.roo/rules-<mode>/` or `.clinerules/`: `.cursor/rules/a.test.mdc`, `.claude/commands/x.spec.md`,
  `.clinerules/README.test.txt` and `.claude/rules/README.test.md` are scanned.
- The three directories never exempt a file when they are inside an agent directory, because the tools read those at any
  depth: `.claude/rules/testdata/x.md` is scanned. They do exempt an instruction file anywhere else (`fixtures/AGENTS.md`,
  `fixtures/.claude/rules/x.md`).
- A skill directory (`.claude/skills/`, `.agents/skills/`) is not an agent directory in this sense, because only a `SKILL.md`, at any depth,
  and a Markdown file directly in it are loaded by themselves: `.claude/skills/x/README.test.md` and the other files of
  `.claude/skills/x/testdata/` stay exempt, and `.claude/skills/testdata/SKILL.md` is scanned. `.clinerules/skills/` is scanned like
  the rest of `.clinerules/`, test data included.

**What counts as an agent file.** The scan starts from the inventory's list ([how it works](../how-it-works.md)) and is
wider, because it asks what a tool would load. The inventory itself does not change.

- An agent directory counts in a package and in vendored code too, also where the inventory knows it only at the
  repository root (`packages/a/.windsurf/rules/`). Of the single files it knows only there, `.windsurfrules` counts in any
  folder.
- A README or a dot-file in an agent directory counts when it is Markdown, or when Roo Code or Cline loads the directory
  whole.
- Letter case does not count.
- More directories count, with the same rules. Each is named by the tool's own documentation or source, linked in
  `packages/core/src/injection/agentDirs.ts`:

| Directory | What a tool loads from it |
| --------- | ------------------------- |
| `.agents/` | Markdown files directly in it or one folder below, `agents/`, `commands/`; mode skills in `skills-<mode>/` (`skills/` is in the setup inventory) |
| `.aiassistant/` | `rules/` |
| `.amazonq/` | `cli-agents/`, `prompts/` |
| `.augment/` | `agents/`, `commands/`; skills in `skills/` |
| `.claude/` | `agent-memory/`, `output-styles/` |
| `.cline/` | `agents/`, `rules/`, `workflows/`; skills in `skills/` |
| `.codex/` | skills in `skills/` (`agents/`, `rules/` and `hooks.json` are in the setup inventory) |
| `.continue/` | `agents/`, `assistants/`, `configs/`, `prompts/`; skills in `skills/` |
| `.cursor/` | `agents/`, `commands/`; skills in `skills/` |
| `.devin/` | `agents/`, `rules/`, `workflows/`; skills in `skills/` |
| `.factory/` | `droids/` |
| `.gemini/` | `agents/`, `commands/`; skills in `skills/` |
| `.github/` | skills in `skills/` |
| `.goose/` | skills in `skills/` |
| `.grok/` | `agents/`, `rules/`; skills in `skills/` |
| `.junie/` | `agents/`, `commands/`, `guidelines/`, `rules/`; skills in `skills/` |
| `.kilo/` | `commands/`, `rules/`; skills in `skills/` |
| `.kilocode/` | `rules/`, `workflows/` |
| `.kiro/` | `agents/`, `prompts/`; skills in `skills/` |
| `.opencode/` | `agents/`, `commands/`, `modes/` and their singular names; skills in `skills/`, `skill/` |
| `.openhands/` | `microagents/`, `skills/` |
| `.roo/` | `commands/`; skills in `skills/`, `skills-<mode>/` |
| `.tabnine/` | `guidelines/` |
| `.windsurf/` | `workflows/`; skills in `skills/` |

PI03 also skips `**/test/**` and locale files (`**/{locales,messages,i18n,lang}/**`, `*.po`, `*.arb`), where PI01 also
accepts the directional marks and the soft hyphen; inside an agent directory (`.claude/rules/test/x.md`) neither applies.
A phrase PI02 reports is not reported by PI03 again, unless a policy gives PI03 the higher severity.

An app policy can add exemptions (`injection.exempt`), add phrases (`injection.phrases`, reported as `PX01`, `PX02`, ...) and set each signal's
severity (`injection.signals`, `off` included). A `file:` policy is carried by the pull request, so it can only
tighten: its phrases apply, its severities only raise, and its exemptions are never applied (`POLICY_OVERRIDE_IGNORED`
says so). When the pull request edits the policy file and its copy at the base commit can be read (a local diff; not with a
compare-API diff or in PR-number mode), that copy also counts: its phrases are
scanned first, so added phrases cannot push them past the 100-phrase cap, and its raised severities still apply. No workflow input and no `.pharn/ci.yml` key changes the scan.

**How a block fails the check.** Each signal adds one `INJECTION_PI01` to `INJECTION_PI05` message whose level follows
its findings' severity, the way the agent config secret check does: `block` is an `error` and the verdict is `fail`,
`warn` a warning. Neither the test-integrity mode nor the accept label lowers it. The findings go into the report's
optional `injection.signals` (id, severity, path, line, detail; present only when there is one) and into the
comment's 🧬 Content section, each with a hint. A message names up to 5 paths and lines; a detail is a character's
fixed name and code point (`right-to-left override U+202E`), a phrase id, a run length or a kind and directory, never
file text.

**Caps.** The scan keeps the first 50,000 added lines of a file and two budgets of 8,000,000 characters of added text
in the whole diff: one for agent instruction files, Markdown files (`.md`, `.mdx`, `.markdown`, `.mdc`) and `.gitattributes`, one for
every other file, so a large generated file cannot use up the budget that guards `AGENTS.md`. It lists 20 findings per
signal and file and 200 in all (the messages count the rest): one of each signal first, then the highest severity, so a
flood of warnings hides neither a blocking finding nor a signal. It matches at most 100 policy phrases. A file it could
not read in full is named in `INJECTION_TEXT_TRUNCATED`: an `error` (verdict `fail`) when an instruction or Markdown
file was cut, a `warn` when only other files were (a 9 MB bundle). What it misses
(encodings, homoglyphs, instructions split across lines, images, other files the diff shows as binary, unchanged lines)
is in [docs/LIMITS.md](../LIMITS.md#prompt-injection-scan).

**A file the scan cannot read.** A `-diff` or `binary` attribute makes git show a file as binary, so the diff holds none
of its added lines, and a line the change adds to `.gitattributes` can set one on `AGENTS.md`. A `diff` attribute does
the reverse to UTF-16 text: git prints it, with a NUL character next to every letter, and no phrase matches. A
`filter=lfs` attribute lets the change commit a Git LFS pointer: the diff shows its `version`, `oid` and `size` lines,
and a checkout with Git LFS puts other text in their place. When one of these happens to a Markdown file (`.mdown` and
`.mkd` included) or an agent instruction file the change adds, edits or renames with an edit, the run reports
`INJECTION_TEXT_UNSCANNED`. Its level is the highest severity among the signals that would have read the file (PI01 to
PI04, not PI05, which reads the path): `error` (verdict `fail`) by default. An app policy that lowers PI01 lowers it
too, and one that switches those signals off or exempts the file leaves it out; a `file:` policy can do neither. Neither
the test-integrity mode nor the accept label lowers it. It does not matter who set the attribute: one that is already on
the base branch fails every change that edits the file, because one pull request could add it and the next one use it.
To fix it, remove the attribute in the same pull request and commit the file as UTF-8 text, not as a pointer. A file you
convert from UTF-16 to UTF-8 is still shown as binary, because git looks at both sides: add a line such as
`docs/a.md diff` to `.gitattributes` in the same pull request, and the scan reads the new text.

**Other files an attribute hides.** Since CORE-1347, a file that is neither Markdown nor an agent instruction file and
that the diff shows as binary is read from its committed copy at `HEAD`: when that copy holds no NUL byte in its first
8,000 bytes (git's own test for binary content), the CLI and the Action read its added lines from a second
`git diff --text` of those paths, and PI01 and PI03 scan them. Bytes that are not valid UTF-8 are read as replacement
characters, so one stray byte does not hide the rest. A copy with a NUL byte where git looks is binary by its content and
is not named. A file whose extension is a known non-text format (images, fonts, audio, video, archives, office documents)
is read only when an attribute the change carries hides it: one at `HEAD` marks it, or the path it was renamed from,
and the merge base's attributes do not. `notes.pdf` that holds text is then scanned like any other text file, while a
real image, PDF or archive, and one the repository already marks, is not read. These files have a read budget of their
own, so they never push a text file out; one the change marks that is too large or past that budget is named unless the
first 8,000 bytes of its committed copy hold a NUL byte (a real image), and one whose name, or the name it was renamed
from, cannot be given to git safely is always named. With no attribute, git's own diff decides, as before. On git before
2.40, which cannot read attributes at a commit (`git check-attr --source`), every such file the base branch does not
mark is judged by its committed copy instead, so an old git does not let an attribute hide one; a real PDF whose first
8,000 bytes hold no NUL byte is then scanned as text.

A file whose copy could not be read for another reason (over 512 KiB, past 200 files or 16 MiB in all, an unsafe path,
git could not read it) or that the second diff did not show, and every such file when that diff failed, is named in
`INJECTION_TEXT_UNSCANNED`, so a pull request cannot pad the read to push a file it hides with an attribute out unseen. The message comes at
the severity of the signals it hides (an `error` in the default settings) unless the merge base's own attributes already
mark the file binary, as `git check-attr` reads them at the merge base, and the file was not pushed past the 200-file or
16 MiB budget that other files share: then it is a `warn`, so a large generated file the repository marks `-diff` (a
lockfile, a data file) does not fail the check, while an attribute the pull request adds, or files it adds to pad the
read, cannot lower it. Paths are read from the top of the repository, so a run of the CLI from a subdirectory judges
the same files. A diff from the compare API or PR-number mode reads no copies: the text files are named there as a
`warn`, because a real binary file cannot be told apart from text without them, and the files with a non-text
extension are not named.

**Text that is not in the diff.** The same message names a file whose text the diff does not hold at all:

- **A symbolic link** (`AGENTS.md` to `notes.txt`). It passes when the scan reads its target as it reads the link's own
  name: `CLAUDE.md` may lead to `AGENTS.md`, and `.claude/skills/x` to `.agents/skills/x`. It is reported when the target
  is another kind of file, an exempt one (`fixtures/`), not tracked or outside the repository. A link to a directory is
  judged by the agent files it makes, and a link or a submodule inside that directory by where an agent then finds it. A
  script, an image or a licence of a skill may be a link to a file of any kind, unless the same change hides that file.
  Point the link at an agent instruction or Markdown file, or commit the text.
- **A submodule** at an agent file or directory (`.claude/rules`), also when it moves to another commit.
- **A rename into the scope** (`notes.txt` to `AGENTS.md`). With a local diff the scan reads the whole renamed file from a
  second `git diff` without rename detection, so a clean `README` to `README.md` passes and hidden text is a finding
  of its own. With the diff of the GitHub compare API it cannot, and the run names the file: check out with
  `fetch-depth: 0`. A rename between two files in the scope passes.
- **A `working-tree-encoding`** other than UTF-8 that may reach such a file: a checkout then writes other bytes than the
  diff shows. The run names the `.gitattributes`. An encoding for other files (`*.ps1`) passes, unless an agent
  directory holds one.
- **UTF-16 text with no NUL byte**, which git prints as if it were text: the file does not start as UTF-8.

The message gives each reason it found. A deletion and a change of the file mode alone are never reported.

Files under an agent directory whose extension names a non-text format (images, fonts, audio, video, archives, PDF and
office documents) are not reported, and neither is a README or a dot-file there without a Markdown extension. Under
`.roo/rules/`, `.roo/rules-<mode>/` and `.clinerules/` every file that is not exempt is reported whatever its name,
because Roo Code and Cline do not choose by extension there; only a `.DS_Store` is not, and `.clinerules/skills/` follows
the rule of the other agent directories. Letter case does not count here, so `.CursorRules` is reported too.
PI05 reads only the path, so it flags a vendored instruction file shown as binary as well. Which pointers and files this
misses is in [docs/LIMITS.md](../LIMITS.md#prompt-injection-scan).
