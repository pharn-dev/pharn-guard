import { copyLines } from "../configChange/diffCopies.js";
import type { WorkflowJob, WorkflowStep } from "../configChange/workflowLayout.js";
import { ifExpressionWhole } from "./ti11Compare.js";
import { isBlockScalarHeader } from "./ti11InPlace.js";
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
    const name = path.slice("env.".length).toUpperCase();
    if (VARIABLES.includes(name)) scope.env.set(name, { value: scalarText(value), line });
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

/** A test command that runs on both sides: the step and job that ran it and those that run it now. */
export interface KeptRun {
  baseStep: WorkflowStep;
  baseJob: WorkflowJob;
  headStep: WorkflowStep;
  headJob: WorkflowJob;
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

/** The shells GitHub knows by name, alone or with options that change no command (`bash -el {0}`). */
const PLAIN_SHELL =
  /^(?:(?:bash|sh)(?: (?:-[elixu]+(?: pipefail)?|-[elixu]*o pipefail|--login|--noprofile|--norc))*(?: \{0\})?|(?:pwsh|powershell|cmd|python)(?: \{0\})?)$/;

/** pytest options that change only what is printed. */
const PRINT_OPTION = /^(?:-[vqr][A-Za-z]*|--color=\w+|--tb=\w+|--durations=\d+|--verbose|--quiet)$/;

const printsOnly = (value: string): boolean =>
  value.split(/\s+/).every((word) => word === "" || PRINT_OPTION.test(word));

/** A directory without `./` in front and `/` behind; the repository root is "". */
function directoryOf(value: string | undefined): string {
  const segments = (value ?? "").split("/").filter((segment) => segment !== "" && segment !== ".");
  return `${value?.startsWith("/") ? "/" : ""}${segments.join("/")}`;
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
 * The conditions that must all hold for an `if:` to hold, white space gone: the parts of a plain `&&` chain, or the whole
 * text when it holds an `||` or a parenthesis that is no call's.
 */
function partsOf(condition: Setting | undefined): string[] {
  if (condition === undefined) return [];
  const text = ifExpressionWhole(condition.value).split(/\s+/).join("");
  return text.includes("||") || /(?:^|[&!=<>,])\(/.test(text) ? [text] : text.split("&&");
}

const lowest = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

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
  const toFile = lines.filter(({ text }) => !text.startsWith("#") && text.includes("GITHUB_ENV"));
  const newFile = toFile.some(({ text }) => !known.has(text));
  for (const { line, text } of lines) {
    if (text.startsWith("#")) continue;
    if (!known.has(text) && text.includes("GITHUB_PATH")) found.place ??= line;
    if (toFile.length === 0 || (known.has(text) && !newFile)) continue;
    const sets = VARIABLES.some((name) => {
      const at = text.indexOf(name);
      if (at === -1 || /[A-Za-z0-9_]/.test(text[at - 1] ?? " ")) return false;
      const after = text.slice(at + name.length);
      return after.startsWith("=") || after.startsWith("<<");
    });
    if (sets) found.run ??= line;
  }
  return found;
}

/**
 * What changed beside the test commands both copies run. Each copy is read once; each head job's earlier steps are read
 * once, so the whole is linear in the copies and in the number of kept runs.
 */
export function settingChanges(base: WorkflowCopy, head: WorkflowCopy, runs: readonly KeptRun[]): SettingChanges {
  const changes: SettingChanges = { run: null, place: null, condition: null };
  if (runs.length === 0) return changes;
  const before = readRunSettings(base);
  const after = readRunSettings(head);
  const known = new Set<string>();
  for (const job of base.layout.jobs.values()) {
    for (const step of job.steps) {
      if (step.runLine !== null) known.add(step.keys.get("run")?.value ?? "");
      for (const { text } of step.runLines) known.add(text.trim());
    }
  }
  /** The line of the last step of each head job that runs a kept test command: the steps before it set its environment. */
  const lastOf = new Map<WorkflowJob, number>();
  for (const { baseStep, baseJob, headStep, headJob } of runs) {
    const was = [before.steps.get(baseStep), before.jobs.get(baseJob.id), before.workflow];
    const now = [after.steps.get(headStep), after.jobs.get(headJob.id), after.workflow];
    const first = (scopes: (Scope | undefined)[], pick: (scope: Scope) => Setting | undefined): Setting | undefined => {
      for (const scope of scopes) {
        const found = scope === undefined ? undefined : pick(scope);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    const changed = (pick: (scope: Scope) => Setting | undefined): { from?: string; to?: Setting } | null => {
      const from = first(was, pick)?.value;
      const to = first(now, pick);
      if (from === to?.value) return null;
      return { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
    };

    const shell = changed((scope) => scope.shell)?.to;
    if (shell !== undefined && !PLAIN_SHELL.test(shell.value.split(/\s+/).join(" "))) {
      changes.run = lowest(changes.run, shell.line);
    }
    for (const name of VARIABLES) {
      const variable = changed((scope) => scope.env.get(name))?.to;
      if (variable === undefined || (name === "PYTEST_ADDOPTS" && printsOnly(variable.value))) continue;
      changes.run = lowest(changes.run, variable.line);
    }
    const directory = changed((scope) => scope.directory);
    if (directory !== null && directoryOf(directory.from) !== directoryOf(directory.to?.value)) {
      const line = directory.to?.line ?? headStep.keys.get("run")?.line ?? headStep.firstLine;
      changes.run = lowest(changes.run, line);
    }
    const container = changed((scope) => scope.container);
    if (container?.to !== undefined && imageOf(container.from ?? "") !== imageOf(container.to.value)) {
      changes.place = lowest(changes.place, container.to.line);
    }
    const runner = changed((scope) => scope.runner)?.to;
    if (runner !== undefined && !isHosted(runner.value)) changes.place = lowest(changes.place, runner.line);

    // The conditions of the step and of its job hold together, so one that moves between the two is no new one.
    const had = new Set([was[0], was[1]].flatMap((scope) => partsOf(scope?.condition)));
    for (const scope of [now[0], now[1]]) {
      if (scope?.condition === undefined) continue;
      if (partsOf(scope.condition).some((part) => !HARMLESS_IF.has(part) && !had.has(part))) {
        changes.condition = lowest(changes.condition, scope.condition.line);
      }
    }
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
