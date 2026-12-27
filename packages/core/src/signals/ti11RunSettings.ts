import { copyLines } from "../configChange/diffCopies.js";
import type { WorkflowJob, WorkflowStep } from "../configChange/workflowLayout.js";
import { ifExpressionWhole, splitFlags } from "./ti11Compare.js";
import { isBlockScalarHeader } from "./ti11InPlace.js";
import { chainParts, testKeysOfWhole } from "./ti11Keys.js";
import type { WorkflowCopy } from "./ti11Settings.js";
import { indentOf, keyValueWhole, scalarText, stripCommentWhole } from "./yamlLines.js";

/**
 * The settings beside a test command that a pull request leaves as it is and that decide what the command runs
 * (CORE-1607): the shell, the working directory, five environment variables, the container, the runner, and what the
 * steps before it write to `$GITHUB_ENV` and `$GITHUB_PATH`. `ti11Settings.ts` compares the whole text beside a command,
 * which is right for a respelled one; here the command is the same, so only a named setting counts and a renamed step
 * gives nothing.
 */

/** The variables that make the same `pytest` or shell line run something else. */
const VARIABLES: readonly string[] = ["BASH_ENV", "PATH", "PYTHONPATH", "PYTEST_PLUGINS", "PYTEST_ADDOPTS"];

/** A value and the line of its key. */
interface Setting {
  value: string;
  line: number;
}

/** What one step, one job or the workflow sets itself. */
interface Scope {
  env: Map<string, Setting>;
  shell?: Setting;
  directory?: Setting;
  container?: Setting;
  runner?: Setting;
  condition?: Setting;
  /** Every line of the step or job itself but its name, id and script: two scopes with equal text set the same things. */
  text: string[];
}

/** The settings of one copy. */
export interface RunSettings {
  workflow: Scope;
  jobs: Map<string, Scope>;
  steps: Map<WorkflowStep, Scope>;
}

const freshScope = (): Scope => ({ env: new Map(), text: [] });

/** The value of a key written inside a flow mapping (`{ run: { shell: sh } }`), or null when the text does not name it. */
function flowValue(text: string, name: string): string | null {
  const at = text.search(new RegExp(`(?<![\\w-])["']?${name}["']?\\s*:`));
  if (at === -1) return null;
  const rest = text.slice(text.indexOf(":", at) + 1).trimStart();
  const quote = rest[0];
  if (quote === '"' || quote === "'") {
    const end = rest.indexOf(quote, 1);
    return end === -1 ? rest : rest.slice(1, end);
  }
  const end = rest.search(/[,}]/);
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

/** Records one `path: value` of a scope, when it is one of the settings read here. */
function record(scope: Scope, kind: "workflow" | "job" | "step", path: string, value: string, line: number): void {
  const flow = value.startsWith("{");
  if (path.startsWith("env.")) {
    const name = path.slice("env.".length);
    if (VARIABLES.includes(name)) scope.env.set(name, { value: scalarText(value), line });
    return;
  }
  if (kind === "job" && path.startsWith("container.env.")) {
    const name = path.slice("container.env.".length);
    if (VARIABLES.includes(name) && !scope.env.has(name)) scope.env.set(name, { value: scalarText(value), line });
    return;
  }
  if (path === "env" && flow) {
    for (const name of VARIABLES) {
      const found = flowValue(value, name);
      if (found !== null) scope.env.set(name, { value: found, line });
    }
    return;
  }
  if (path === "if" && kind !== "workflow") {
    scope.condition = { value, line };
    return;
  }
  const run = kind === "step" ? "" : "defaults.run.";
  if (path === `${run}shell`) scope.shell = { value: scalarText(value), line };
  else if (path === `${run}working-directory`) scope.directory = { value: scalarText(value), line };
  else if (kind !== "step" && flow && (path === "defaults" || path === "defaults.run")) {
    const shell = flowValue(value, "shell");
    if (shell !== null) scope.shell = { value: shell, line };
    const directory = flowValue(value, "working-directory");
    if (directory !== null) scope.directory = { value: directory, line };
  } else if (kind === "job" && (path === "container.image" || (path === "container" && value !== ""))) {
    scope.container = { value: flow ? (flowValue(value, "image") ?? value) : scalarText(value), line };
  }
}

/** One pass over the lines of a copy the layout reader accepted, so every line is a key, a list item or block text. */
export function readRunSettings({ layout, text }: WorkflowCopy): RunSettings {
  const settings: RunSettings = { workflow: freshScope(), jobs: new Map(), steps: new Map() };
  let scope = settings.workflow;
  let kind: "workflow" | "job" | "step" = "workflow";
  /** The keys above the line, outermost first. */
  let above: { indent: number; key: string }[] = [];
  let block: { indent: number; path: string; line: number; lines: string[] } | null = null;
  const close = () => {
    if (block !== null) record(scope, kind, block.path, block.lines.join("\n"), block.line);
    block = null;
  };
  for (const [index, line] of copyLines(text).entries()) {
    const loc = layout.locations[index];
    if (loc === undefined || line.trim() === "") continue;
    const indent = indentOf(line);
    if (block !== null) {
      if (indent > (block as { indent: number }).indent) {
        (block as { lines: string[] }).lines.push(line.trim());
        if (kind !== "workflow" && (block as { path: string }).path !== "run") scope.text.push(line.trim());
        continue;
      }
      close();
    }
    if (line[indent] === "#") continue;
    const lineNo = index + 1;
    if (loc.kind === "step") {
      const step = layout.jobs.get(loc.job)?.steps[loc.step];
      if (step === undefined) continue;
      if (step.firstLine === lineNo) {
        scope = freshScope();
        kind = "step";
        above = [];
        settings.steps.set(step, scope);
      }
    } else if (loc.kind === "job" && layout.jobs.get(loc.job)?.line === lineNo) {
      scope = freshScope();
      kind = "job";
      above = [];
      settings.jobs.set(loc.job, scope);
      continue;
    } else if (indent === 0) {
      scope = settings.workflow;
      kind = "workflow";
      above = [];
    }
    if (kind !== "workflow" && !(loc.kind === "step" && ["run", "name", "id"].includes(loc.key))) {
      const own = loc.kind === "step" ? scope : loc.kind === "job" ? settings.jobs.get(loc.job) : undefined;
      if (own !== undefined && !/^\s*(?:name|steps)\s*:/.test(line)) own.text.push(stripCommentWhole(line));
    }
    const kv = keyValueWhole(line);
    if (kv === null) {
      // `runs-on:` as a list of labels.
      if (kind === "job" && above[0]?.key === "runs-on" && scope.runner !== undefined) {
        scope.runner.value += ` ${stripCommentWhole(line)}`;
      }
      continue;
    }
    // A job's keys after its steps stand at the job's own level again.
    if (kind === "step" && loc.kind !== "step") {
      const job = loc.kind === "job" ? settings.jobs.get(loc.job) : undefined;
      if (job === undefined) continue;
      scope = job;
      kind = "job";
      above = [];
    }
    while (above.length > 0 && (above[above.length - 1] as { indent: number }).indent >= kv.indent) above.pop();
    const path = [...above.slice(0, 4).map((entry) => entry.key), kv.key].join(".");
    if (kind === "job" && above.length === 0 && kv.key === "runs-on") scope.runner = { value: kv.value, line: lineNo };
    else if (kind === "job" && above[0]?.key === "runs-on" && scope.runner !== undefined) {
      scope.runner.value += ` ${kv.key}:${kv.value}`;
    }
    above.push({ indent: kv.indent, key: kv.key });
    if (isBlockScalarHeader(kv.value)) block = { indent: kv.indent, path, line: lineNo, lines: [] };
    else record(scope, kind, path, kv.value, lineNo);
  }
  close();
  return settings;
}

/** A step that runs a test command, with its job. */
export interface StepRun {
  step: WorkflowStep;
  job: WorkflowJob;
}

/** A test command that runs on both sides: the step and job that ran it and those that run it now. */
export interface KeptRun {
  baseStep: WorkflowStep;
  baseJob: WorkflowJob;
  headStep: WorkflowStep;
  headJob: WorkflowJob;
  /** The command's key, or null for a respelled command, whose two steps belong together. */
  key: string | null;
}

/** The first line of each kind of change beside a kept test command, or null. */
export interface SettingChanges {
  /** The shell, the working directory or a variable: the same command may run other tests, or none. */
  run: number | null;
  /** The runner, the container or the program path: the same command may start another program. */
  place: number | null;
  /** A condition that is neither a known disabling one nor one that always lets the tests run. */
  condition: number | null;
}

/**
 * The shells GitHub knows by name, alone or with options that change no command (`bash -el {0}`). A template of `bash` or
 * `sh` without `-e` is no plain shell for a script of several lines: a test that fails there does not fail the step.
 */
const NAMED_SHELL = /^(?:bash|sh|pwsh|powershell|cmd|python|(?:pwsh|powershell|cmd|python|micromamba-shell) \{0\})$/;
const SHELL_TEMPLATE = /^(?:bash|sh)((?: (?:-[elixu]+|-[elixu]*o pipefail|--login|--noprofile|--norc))*) \{0\}$/;

function shellKind(value: string): "plain" | "no-errexit" | "other" {
  const text = value.split(/\s+/).join(" ");
  if (NAMED_SHELL.test(text)) return "plain";
  const options = SHELL_TEMPLATE.exec(text)?.[1];
  if (options === undefined) return "other";
  return / -[lixu]*e/.test(options) ? "plain" : "no-errexit";
}

/** pytest options that change only what is printed; a report flag of TI11's allow-list changes no test either. */
const PRINT_OPTION = /^(?:-[vqr][A-Za-z]*|--color=\w+|--tb=\w+|--durations=\d+|--verbose|--quiet|-n\w+|--dist=\w+)$/;
/** Options with a value of their own: how the output looks, and how many processes run the same tests. */
const PRINT_PAIR: ReadonlySet<string> = new Set(["--color", "--tb", "--durations", "-n", "--numprocesses", "--dist"]);

function printsOnly(value: string): boolean {
  const words = value.split(/\s+/).filter((word) => word !== "" && !PRINT_OPTION.test(word));
  const rest = words.filter((word, at) => !PRINT_PAIR.has(word) && !PRINT_PAIR.has(words[at - 1] ?? ""));
  return splitFlags(["pytest", ...rest].join(" ")).base === "pytest";
}

const WORKSPACE =
  /^(?:\$\{\{\s*github\.workspace\s*\}\}|\$\{?GITHUB_WORKSPACE\}?|\$\(git rev-parse --show-toplevel\))(?=\/|$)/;

/** `to` as seen from the directory `from`, with no `.` and no `..` it can resolve; the repository root is "". */
function join(from: string, to: string): string {
  const inside = to.replace(WORKSPACE, "");
  const fromRoot = inside !== to;
  const absolute = !fromRoot && (to.startsWith("/") || from.startsWith("/"));
  const segments = fromRoot || to.startsWith("/") ? [] : from.split("/").filter((segment) => segment !== "");
  for (const segment of inside.split("/")) {
    if (segment === ".." && segments.length > 0 && segments.at(-1) !== "..") segments.pop();
    else if (segment !== "" && segment !== ".") segments.push(segment);
  }
  return `${absolute ? "/" : ""}${segments.join("/")}`;
}

/** `of`, worked out once per text: one job's setting stands beside every step of it. */
function once<T>(of: (text: string) => T): (text: string) => T {
  const held = new Map<string, T>();
  return (text) => {
    let result = held.get(text);
    if (result === undefined) {
      result = of(text);
      held.set(text, result);
    }
    return result;
  };
}

/** The most `cd` commands followed in one script. */
const MAX_DIRECTORIES = 32;
const CHANGE_DIRECTORY = /^cd\s+(?:--\s+)?("[^"]*"|'[^']*'|\$\{\{[^}]*\}\}[^\s"']*|[^\s"']+)\s*(?:\|\|.*)?$/;

/**
 * The directory a step's first test command runs in: `from`, then every `cd` before the command (`cd app && pytest`).
 * Null when it is not known: a path held in a variable, or more than `MAX_DIRECTORIES` of them.
 */
function directoryOf(step: WorkflowStep, from: string): string | null {
  let here = from;
  let last = from;
  let left = MAX_DIRECTORIES;
  const lines = step.runLine !== null ? [step.keys.get("run")?.value ?? ""] : step.runLines.map((line) => line.text);
  for (const line of lines) {
    for (const part of chainParts(stripCommentWhole(line))) {
      if (testKeysOfWhole(part).length > 0) return here;
      if (!part.startsWith("cd ")) continue;
      const path = CHANGE_DIRECTORY.exec(part)?.[1];
      left -= 1;
      if (path === undefined || left < 0) return null;
      const to = scalarText(path);
      if (to !== "-" && /[$`*?]/.test(to.replace(WORKSPACE, ""))) return null;
      const next = to === "-" ? last : join(here, to);
      last = here;
      here = next;
    }
  }
  return here;
}

/** An image without its tag and digest: a new version of the same image is no other container. */
function imageOf(value: string): string {
  const name = value.split("@")[0] as string;
  const colon = name.lastIndexOf(":");
  return colon > name.lastIndexOf("/") ? name.slice(0, colon) : name;
}

const HOSTED_RUNNER = /^(?:ubuntu|windows|macos)-[\w.-]+$/;
const MATRIX_RUNNER = /^\$\{\{\s*matrix\.[\w.-]+\s*\}\}$/;

/** Whether a `runs-on:` names a runner GitHub hosts, or takes it from the job's matrix. */
const isHosted = (value: string): boolean => {
  const label = scalarText(value.replace(/[[\]]|- /g, " "));
  return HOSTED_RUNNER.test(label) || MATRIX_RUNNER.test(label);
};

/** Conditions under which a step or job runs at least where it would run with none. */
const HARMLESS_IF: ReadonlySet<string> = new Set([
  "always()",
  "success()",
  "!cancelled()",
  "true",
  "success()||failure()",
  "failure()||success()",
]);

/**
 * The conditions that must all hold for an `if:` to hold, white space gone and the harmless ones left out: the parts of a
 * plain `&&` chain, or the whole text when it holds an `||` or a parenthesis that is no call's.
 */
function partsOf(condition: Setting | undefined): ReadonlySet<string> {
  if (condition === undefined) return NO_PARTS;
  const text = ifExpressionWhole(condition.value).split(/\s+/).join("");
  const parts = text.includes("||") || /(?:^|[&!=<>,])\(/.test(text) ? [text] : text.split("&&");
  return new Set(parts.filter((part) => !HARMLESS_IF.has(part)));
}
const NO_PARTS: ReadonlySet<string> = new Set();

const lowest = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

const GROUP_START = /^(?:\{|\(|for\s|while\s|until\s|if\s)/;
const GROUP_END = /^(?:\}|\)|done\b|fi\b)/;

/** The lines of a script whose output goes to `$GITHUB_ENV`: a line that names it, and the heredoc or group it closes. */
function writtenLines(lines: readonly { line: number; text: string }[]): boolean[] {
  const written = lines.map(() => false);
  let tag: string | null = null;
  const groups: number[] = [];
  for (const [at, { text }] of lines.entries()) {
    if (tag !== null) {
      written[at] = true;
      if (text === tag) tag = null;
      continue;
    }
    if (text.startsWith("#")) continue;
    if (GROUP_START.test(text)) groups.push(at);
    const start = GROUP_END.test(text) ? groups.pop() : undefined;
    if (!text.includes("GITHUB_ENV")) continue;
    written[at] = true;
    // `echo "NOTES<<EOF" >> $GITHUB_ENV` is GitHub's own way to write several lines, not a heredoc of the shell.
    tag = /(?:^|\s|\bcat)<<-?\s*["']?([\w.-]+)/.exec(text)?.[1] ?? null;
    for (let inside = start ?? at; inside < at; inside++) written[inside] = true;
    for (let above = at - 1; above >= 0 && lines[above]?.text.endsWith("\\"); above--) written[above] = true;
  }
  return written;
}

/** One of `VARIABLES` given a value. The `n` of an escaped line feed (`printf 'A=1\nPATH=x'`) is no part of the name. */
const SETS_VARIABLE = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\n))(?:${VARIABLES.join("|")})(?:=|<<)`);

/** Whether a step's script sets one of `VARIABLES` for the steps after it, and whether it adds to their program path. */
function environmentWrites(
  step: WorkflowStep,
  known: ReadonlySet<string>,
): { run: number | null; place: number | null } {
  const found = { run: null as number | null, place: null as number | null };
  const lines =
    step.runLine !== null
      ? [{ line: step.runLine, text: step.keys.get("run")?.value ?? "" }]
      : step.runLines.map(({ line, text }) => ({ line, text: text.trim() }));
  const written = writtenLines(lines);
  const newFile = lines.some(({ text }) => text.includes("GITHUB_ENV") && !known.has(text));
  for (const [at, { line, text }] of lines.entries()) {
    if (text.startsWith("#")) continue;
    if (!known.has(text) && text.includes("GITHUB_PATH")) found.place ??= line;
    if (!written[at] || (known.has(text) && !newFile)) continue;
    if (SETS_VARIABLE.test(text)) found.run ??= line;
  }
  return found;
}

/** What decides how one step runs its test command: its own settings, its job's or the workflow's. */
interface Effective {
  shell: Setting | undefined;
  variables: (Setting | undefined)[];
  /** Null when it is not known. */
  directory: string | null;
  directoryLine: number | undefined;
  container: Setting | undefined;
  runner: Setting | undefined;
  /** Equal for two steps only when all of the above, and the text of the steps and of their jobs, are the same. */
  signature: string;
}

/** The settings of one copy, each step's worked out once. `ids` numbers the texts, so a signature is short. */
class CopySettings {
  private readonly read: RunSettings;
  private readonly held = new Map<WorkflowStep, Effective>();
  private readonly parts = new Map<Setting, ReadonlySet<string>>();
  private readonly rooted = once((directory) => join("", directory));

  constructor(
    copy: WorkflowCopy,
    private readonly ids: Map<string, number>,
  ) {
    this.read = readRunSettings(copy);
  }

  private id(text: string | undefined): number {
    if (text === undefined) return -1;
    let id = this.ids.get(text);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(text, id);
    }
    return id;
  }

  private readonly texts = new Map<WorkflowStep | WorkflowJob, string>();

  private textOf(of: WorkflowStep | WorkflowJob, scope: Scope | undefined): string {
    let text = this.texts.get(of);
    if (text === undefined) {
      text = (scope?.text ?? []).join("\n");
      this.texts.set(of, text);
    }
    return text;
  }

  condition(of: WorkflowStep | WorkflowJob): Setting | undefined {
    return "id" in of ? this.read.jobs.get(of.id)?.condition : this.read.steps.get(of)?.condition;
  }

  /** The conditions of a step or a job, split once. */
  conditions(of: WorkflowStep | WorkflowJob): ReadonlySet<string> {
    const condition = this.condition(of);
    if (condition === undefined) return NO_PARTS;
    let parts = this.parts.get(condition);
    if (parts === undefined) {
      parts = partsOf(condition);
      this.parts.set(condition, parts);
    }
    return parts;
  }

  of({ step, job }: StepRun): Effective {
    const held = this.held.get(step);
    if (held !== undefined) return held;
    const scopes = [this.read.steps.get(step), this.read.jobs.get(job.id), this.read.workflow];
    const first = (pick: (scope: Scope) => Setting | undefined): Setting | undefined => {
      for (const scope of scopes) {
        const found = scope === undefined ? undefined : pick(scope);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    const shell = first((scope) => scope.shell);
    const variables = VARIABLES.map((name) => first((scope) => scope.env.get(name)));
    const own = first((scope) => scope.directory);
    const directory = directoryOf(step, this.rooted(own?.value ?? ""));
    const container = first((scope) => scope.container);
    const runner = first((scope) => scope.runner);
    const signature = [
      ...[shell, ...variables, container, runner].map((setting) => setting?.value),
      directory ?? "\0",
      this.textOf(step, scopes[0]),
      this.textOf(job, scopes[1]),
    ]
      .map((text) => this.id(text))
      .join(" ");
    const effective = { shell, variables, directory, directoryLine: own?.line, container, runner, signature };
    this.held.set(step, effective);
    return effective;
  }
}

/**
 * Which step runs each kept test command now. One command often runs in several places (`npm test` in each package of a
 * monorepo), and steps pair by name and place, so a step that was added, renamed or moved would be compared with another
 * package's. So the runs of one command are first matched by equal settings, over every step of the head copy that runs
 * it; only what is left keeps the step it was followed to, or takes a free one. Equal means the whole text of the step and
 * its job but their names, so a new job cannot stand in for a test job with a matrix, a `needs:` or a setup of its own.
 */
function pairRuns(
  kept: readonly KeptRun[],
  headRuns: ReadonlyMap<string, readonly StepRun[]>,
  before: CopySettings,
  after: CopySettings,
  prepared: (run: StepRun) => boolean,
): KeptRun[] {
  const paired = kept.filter((run) => run.key === null);
  const byKey = new Map<string, KeptRun[]>();
  for (const run of kept) {
    if (run.key === null) continue;
    const list = byKey.get(run.key);
    if (list === undefined) byKey.set(run.key, [run]);
    else list.push(run);
  }
  for (const [key, runs] of byKey) {
    const heads = headRuns.get(key) ?? [];
    const free = new Map<string, StepRun[]>();
    for (const head of heads) {
      // A step whose job now sets its environment first is no equal run, whatever its own settings say.
      if (prepared(head)) continue;
      const { signature } = after.of(head);
      const list = free.get(signature);
      if (list === undefined) free.set(signature, [head]);
      else list.push(head);
    }
    const used = new Set<WorkflowStep>();
    const left: KeptRun[] = [];
    for (const run of runs) {
      const same = free.get(before.of({ step: run.baseStep, job: run.baseJob }).signature)?.pop();
      if (same === undefined) left.push(run);
      else used.add(same.step);
    }
    // Then by directory inside the job the run was followed to, so a step added in front of the other packages does not
    // shift them when something else in the job changed too. Only there: another job may run under other conditions.
    const directoryOfBase = (run: KeptRun) => before.of({ step: run.baseStep, job: run.baseJob }).directory;
    const inPlace = new Map<string, StepRun[]>();
    const place = (job: WorkflowJob, directory: string | null) => `${job.id}\n${directory}`;
    for (const head of heads) {
      if (used.has(head.step)) continue;
      const at = place(head.job, after.of(head).directory);
      const list = inPlace.get(at);
      if (list === undefined) inPlace.set(at, [head]);
      else list.push(head);
    }
    const moved: KeptRun[] = [];
    for (const run of left) {
      const own = { step: run.headStep, job: run.headJob };
      if (!used.has(run.headStep) && after.of(own).directory === directoryOfBase(run)) {
        used.add(run.headStep);
        paired.push(run);
      } else moved.push(run);
    }
    const unmatched: KeptRun[] = [];
    for (const run of moved) {
      const list = inPlace.get(place(run.headJob, directoryOfBase(run))) ?? [];
      let same = list.shift();
      while (same !== undefined && used.has(same.step)) same = list.shift();
      if (same !== undefined) {
        used.add(same.step);
        paired.push({ ...run, headStep: same.step });
      } else if (used.has(run.headStep)) unmatched.push(run);
      else {
        used.add(run.headStep);
        paired.push(run);
      }
    }
    let next = 0;
    for (const run of unmatched) {
      while (next < heads.length && used.has((heads[next] as StepRun).step)) next += 1;
      const head = heads[next];
      // Fewer steps run it now, as when two were folded into one: the run stays with the step it was followed to.
      if (head === undefined) {
        paired.push(run);
        continue;
      }
      used.add(head.step);
      paired.push({ ...run, headStep: head.step, headJob: head.job });
    }
  }
  return paired;
}

/** Whether a script runs more than one command, so that a shell without `-e` can lose a failing test. */
const runsSeveral = (step: WorkflowStep): boolean =>
  step.runLines.length > 1 || (step.keys.get("run")?.value ?? "").includes(";");

/**
 * What changed beside the test commands both copies run, and the pairs it was read from (those with equal settings left
 * out). Each copy, each step and each condition is read once, so the cost is linear in the copies and the kept runs.
 */
export function settingChanges(
  base: WorkflowCopy,
  head: WorkflowCopy,
  kept: readonly KeptRun[],
  headRuns: ReadonlyMap<string, readonly StepRun[]>,
): SettingChanges & { runs: KeptRun[] } {
  const changes: SettingChanges & { runs: KeptRun[] } = { run: null, place: null, condition: null, runs: [] };
  if (kept.length === 0) return changes;
  const ids = new Map<string, number>();
  const before = new CopySettings(base, ids);
  const after = new CopySettings(head, ids);
  const known = new Set<string>();
  for (const job of base.layout.jobs.values()) {
    for (const step of job.steps) {
      if (step.runLine !== null) known.add(step.keys.get("run")?.value ?? "");
      for (const { text } of step.runLines) known.add(text.trim());
    }
  }
  /** Per head job, each step that writes something new to the environment file or the path, in order. */
  const writers = new Map<WorkflowJob, { at: number; run: number | null; place: number | null }[]>();
  const writersOf = (job: WorkflowJob) => {
    let of = writers.get(job);
    if (of === undefined) {
      of = job.steps
        .map((step) => ({ at: step.firstLine, ...environmentWrites(step, known) }))
        .filter(({ run, place }) => run !== null || place !== null);
      writers.set(job, of);
    }
    return of;
  };
  const prepared = ({ step, job }: StepRun): boolean => (writersOf(job)[0]?.at ?? step.firstLine) < step.firstLine;
  changes.runs = pairRuns(kept, headRuns, before, after, prepared);

  const shellOf = once(shellKind);
  const quiet = once(printsOnly);
  const image = once(imageOf);
  const hosted = once(isHosted);
  /** Per pair of jobs, the conditions the head job has and the base job lacks. */
  const jobGains = new Map<string, string[]>();
  for (const { baseStep, baseJob, headStep, headJob } of changes.runs) {
    const was = before.of({ step: baseStep, job: baseJob });
    const now = after.of({ step: headStep, job: headJob });
    if (now.shell !== undefined && was.shell?.value !== now.shell.value) {
      const kind = shellOf(now.shell.value);
      if (kind === "other" || (kind === "no-errexit" && runsSeveral(headStep))) {
        changes.run = lowest(changes.run, now.shell.line);
      }
    }
    for (const [at, name] of VARIABLES.entries()) {
      const variable = now.variables[at];
      if (variable === undefined || was.variables[at]?.value === variable.value) continue;
      if (name === "PYTEST_ADDOPTS" && quiet(variable.value)) continue;
      changes.run = lowest(changes.run, variable.line);
    }
    if (was.directory !== null && now.directory !== null && was.directory !== now.directory) {
      const line = now.directoryLine ?? headStep.keys.get("run")?.line ?? headStep.firstLine;
      changes.run = lowest(changes.run, line);
    }
    if (now.container !== undefined && image(was.container?.value ?? "") !== image(now.container.value)) {
      changes.place = lowest(changes.place, now.container.line);
    }
    if (now.runner !== undefined && was.runner?.value !== now.runner.value && !hosted(now.runner.value)) {
      changes.place = lowest(changes.place, now.runner.line);
    }
    // The conditions of the step and of its job hold together, so one that moves between the two is no new one.
    const ofStep = before.conditions(baseStep);
    const ofJob = before.conditions(baseJob);
    const jobs = `${baseJob.id}\n${headJob.id}`;
    let gained = jobGains.get(jobs);
    if (gained === undefined) {
      gained = [...after.conditions(headJob)].filter((part) => !ofJob.has(part));
      jobGains.set(jobs, gained);
    }
    if (gained.some((part) => !ofStep.has(part))) {
      changes.condition = lowest(changes.condition, after.condition(headJob)?.line ?? null);
    }
    for (const part of after.conditions(headStep)) {
      if (ofStep.has(part) || ofJob.has(part)) continue;
      changes.condition = lowest(changes.condition, after.condition(headStep)?.line ?? null);
      break;
    }
  }

  // The steps before the last test command of a job set its environment.
  const lastOf = new Map<WorkflowJob, number>();
  for (const { headStep, headJob } of kept) {
    lastOf.set(headJob, Math.max(lastOf.get(headJob) ?? 0, headStep.firstLine));
  }
  for (const [job, last] of lastOf) {
    for (const writer of writersOf(job)) {
      if (writer.at >= last) break;
      changes.run = lowest(changes.run, writer.run);
      changes.place = lowest(changes.place, writer.place);
    }
  }
  return changes;
}
