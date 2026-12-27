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
}

/** The settings of one copy. */
export interface RunSettings {
  workflow: Scope;
  jobs: Map<string, Scope>;
  steps: Map<WorkflowStep, Scope>;
}

const freshScope = (): Scope => ({ env: new Map() });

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
const PRINT_OPTION = /^(?:-[vqr][A-Za-z]*|--color=\w+|--tb=\w+|--durations=\d+|--verbose|--quiet)$/;

function printsOnly(value: string): boolean {
  const words = value.split(/\s+/).filter((word) => word !== "" && !PRINT_OPTION.test(word));
  const rest = words.filter((word, at) => word !== "--color" && words[at - 1] !== "--color");
  return splitFlags(["pytest", ...rest].join(" ")).base === "pytest";
}

const WORKSPACE = /^(?:\$\{\{\s*github\.workspace\s*\}\}|\$\{?GITHUB_WORKSPACE\}?)(?=\/|$)/;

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

/** The directories a step's script changes to before its first test command (`cd app && pytest`). */
function directoriesBefore(step: WorkflowStep): string[] {
  const found: string[] = [];
  const lines = step.runLine !== null ? [step.keys.get("run")?.value ?? ""] : step.runLines.map((line) => line.text);
  for (const line of lines) {
    for (const part of chainParts(line.trim())) {
      if (testKeysOfWhole(part).length > 0) return found;
      const to = /^cd\s+("[^"]*"|'[^']*'|[^\s"']+)$/.exec(part)?.[1];
      if (to !== undefined) found.push(scalarText(to));
    }
  }
  return found;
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

/** The lines of a script whose output goes to `$GITHUB_ENV`: a line that names it, and the heredoc or group it closes. */
function writtenLines(lines: readonly { line: number; text: string }[]): boolean[] {
  const written = lines.map(() => false);
  let tag: string | null = null;
  let group = -1;
  for (const [at, { text }] of lines.entries()) {
    if (tag !== null) {
      written[at] = true;
      if (text === tag) tag = null;
      continue;
    }
    if (text.startsWith("#")) continue;
    if (text === "{" || text === "(") group = at;
    if (!text.includes("GITHUB_ENV")) continue;
    written[at] = true;
    tag = /<<-?\s*["']?([\w.-]+)/.exec(text)?.[1] ?? null;
    if ((text.startsWith("}") || text.startsWith(")")) && group !== -1) {
      for (let inside = group + 1; inside < at; inside++) written[inside] = true;
      group = -1;
    }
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
  directory: string;
  directoryLine: number | undefined;
  container: Setting | undefined;
  runner: Setting | undefined;
  /** Equal for two steps exactly when everything above and their conditions, timeouts and leniency are written alike. */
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
    const directory = directoriesBefore(step).reduce(join, this.rooted(own?.value ?? ""));
    const container = first((scope) => scope.container);
    const runner = first((scope) => scope.runner);
    const keys = ["continue-on-error", "timeout-minutes"].flatMap((name) => [
      step.keys.get(name)?.value,
      job.keys.get(name)?.value,
    ]);
    const signature = [
      ...[shell, ...variables, container, runner, this.condition(step), this.condition(job)].map((s) => s?.value),
      directory,
      ...keys,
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
 * it; only what is left keeps the step it was followed to, or takes a free one.
 */
function pairRuns(
  kept: readonly KeptRun[],
  headRuns: ReadonlyMap<string, readonly StepRun[]>,
  before: CopySettings,
  after: CopySettings,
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
    const unmatched: KeptRun[] = [];
    for (const run of left) {
      if (used.has(run.headStep)) unmatched.push(run);
      else {
        used.add(run.headStep);
        paired.push(run);
      }
    }
    let next = 0;
    for (const run of unmatched) {
      while (next < heads.length && used.has((heads[next] as StepRun).step)) next += 1;
      const head = heads[next];
      if (head === undefined) break;
      used.add(head.step);
      paired.push({ ...run, headStep: head.step, headJob: head.job });
    }
  }
  return paired;
}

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
  changes.runs = pairRuns(kept, headRuns, before, after);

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
      if (kind === "other" || (kind === "no-errexit" && headStep.runLines.length > 1)) {
        changes.run = lowest(changes.run, now.shell.line);
      }
    }
    for (const [at, name] of VARIABLES.entries()) {
      const variable = now.variables[at];
      if (variable === undefined || was.variables[at]?.value === variable.value) continue;
      if (name === "PYTEST_ADDOPTS" && quiet(variable.value)) continue;
      changes.run = lowest(changes.run, variable.line);
    }
    if (was.directory !== now.directory) {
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

  const known = new Set<string>();
  for (const job of base.layout.jobs.values()) {
    for (const step of job.steps) {
      if (step.runLine !== null) known.add(step.keys.get("run")?.value ?? "");
      for (const { text } of step.runLines) known.add(text.trim());
    }
  }
  /** The line of the last step of each head job that runs a kept test command: the steps before it set its environment. */
  const lastOf = new Map<WorkflowJob, number>();
  for (const { headStep, headJob } of kept) {
    lastOf.set(headJob, Math.max(lastOf.get(headJob) ?? 0, headStep.firstLine));
  }
  for (const [job, last] of lastOf) {
    for (const step of job.steps) {
      if (step.firstLine >= last) break;
      const writes = environmentWrites(step, known);
      changes.run = lowest(changes.run, writes.run);
      changes.place = lowest(changes.place, writes.place);
    }
  }
  return changes;
}
