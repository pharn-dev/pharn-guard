import type { DiffFile } from "../diff/unified.js";
import { parseSettingsJson } from "../policy/settings/json.js";
import type { Message, ReportSpecFixTask } from "../report.js";
import { type ContractScope, checkPathScope } from "./scope.js";

/** What Pharn Guard uses of an incident's fix task (`schema/fix-task.v1.json`); every other field is checked and dropped. */
export interface FixTask {
  id: string;
  incidentId: string;
  /** `owner/name`. */
  repository: string;
  repositoryId: number;
  /** Literal paths, and directories that end in `/`; never globs. */
  allowedPaths?: string[];
  branchPrefix: string;
  mayOpenPullRequest: boolean;
}

/** Why an unattended fix has no fix task in use. */
export type FixTaskReason =
  | "not-read"
  | "several-incidents"
  | "commits-unreadable"
  | "no-task-id"
  | "several-tasks"
  | "not-asked"
  | "unknown"
  | "no-answer"
  | "invalid"
  | "other-task"
  | "other-repository"
  | "other-incident"
  | "other-branch"
  | "no-pull-request-allowed";

/** What the Action made of the fix task a pull request names; only pharn.dev's own answer is ever in use. */
export type FixTaskInput =
  { state: "in-use"; task: FixTask } | { state: "none"; taskId: string | null; reason: FixTaskReason };

/** The most characters of a fix task read; the largest one the schema accepts is about 19,000. */
export const FIX_TASK_MAX_UNITS = 65_536;

/** The grammars of schema/fix-task.v1.json, spelled as there (a test holds them equal). */
export const FIX_TASK_PATTERNS = {
  id: "^[A-Za-z0-9_-]{1,64}$",
  timestamp: String.raw`^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,3})?Z$`,
  sha: "^([0-9a-f]{40}|[0-9a-f]{64})$",
  owner: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$",
  name: String.raw`^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$`,
  allowedPath: String.raw`^(?!\.{1,2}(?:/|$))(?!.*/\.{1,2}(?:/|$))[A-Za-z0-9._@$+=,~()\[\]-]+(?:/[A-Za-z0-9._@$+=,~()\[\]-]+)*/?$`,
  actionsRepository: String.raw`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$`,
  branchPrefix: String.raw`^(?![a-z0-9._-]{0,31}\.\.)(?![a-z0-9._-]{0,27}\.lock/$)[a-z0-9][a-z0-9._-]{0,31}/$`,
  nonce: "^[0-9a-f]{16}$",
  sha256: "^[0-9a-f]{64}$",
  untrustedText: String.raw`^<<untrusted-([0-9a-f]{16}) (?:(?!untrusted-)(?:[\u0020-\u005b\u005d-\u007e\u00a0-\u00ac\u00ae-\u034e\u0350-\u05ff\u0606-\u061b\u061d-\u06dc\u06de-\u070e\u0710-\u088f\u0892-\u08e1\u08e3-\u115e\u1161-\u180d\u180f-\u200a\u2010-\u2027\u202f-\u205f\u2070-\u3163\u3165-\ud7ff\ue000-\ufdff\ufe10-\ufefe\uff00-\uff9f\uffa1-\ufff8\ufffc-\ufffd]|\\(?:[\\nrt]|u(?:00[01][0-9a-f]|007f|00[89][0-9a-f]|00ad|034f|060[0-5]|061c|06dd|070f|089[01]|08e2|115f|1160|180e|200[b-f]|202[89a-e]|206[0-9a-f]|3164|d[89a-f][0-9a-f]{2}|fe0[0-9a-f]|feff|ffa0|fff[9abef]))))+ untrusted-\1>>$`,
  environment: "^[a-z][a-z0-9_-]{0,31}$",
  signature: "^v1:[0-9a-f]{64}$",
  className: "^(?:[*][A-Za-z_$][A-Za-z0-9_$.:]{0,62}|[A-Za-z_$][A-Za-z0-9_$.:]{0,63})$",
  errorCode: "^[A-Za-z0-9_]{1,64}$",
  runtimeName: "^[a-z][a-z0-9_.-]{0,31}$",
  runtimeVersion: "^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$",
  path: String.raw`^(?!\.{1,2}(?:/|$))(?!.*/\.{1,2}(?:/|$))[A-Za-z0-9._@$+=,~()\[\]-]+(?:/[A-Za-z0-9._@$+=,~()\[\]-]+)*$`,
  functionName: String.raw`^[A-Za-z_$<][A-Za-z0-9_$.<>()*\[\]:/?!-]{0,127}$`,
  messageCode: "^[A-Z][A-Z0-9_]{0,63}$",
} as const;

type Check = (value: unknown) => boolean;
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A string of the grammar; the length is tested first, so no long text reaches the expression. */
function text(name: keyof typeof FIX_TASK_PATTERNS, max = 600): Check {
  const pattern = new RegExp(FIX_TASK_PATTERNS[name], "u");
  return (value) => typeof value === "string" && value.length <= max && pattern.test(value);
}
const oneOf =
  (...values: readonly unknown[]): Check =>
  (value) =>
    values.includes(value);
const either =
  (...checks: readonly Check[]): Check =>
  (value) =>
    checks.some((check) => check(value));
const integer =
  (min: number, max = Number.MAX_SAFE_INTEGER): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const bool: Check = (value) => typeof value === "boolean";
const nothing: Check = (value) => value === null;
const list =
  (item: Check, min: number, max: number, distinct = false): Check =>
  (value) =>
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    value.every(item) &&
    (!distinct || new Set(value).size === value.length);
/** A closed object: every required key, and no key that is not named. */
const closed =
  (required: Readonly<Record<string, Check>>, optional: Readonly<Record<string, Check>> = {}): Check =>
  (value) =>
    isObject(value) &&
    Object.keys(required).every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => {
      const check = Object.hasOwn(required, key)
        ? required[key]
        : Object.hasOwn(optional, key)
          ? optional[key]
          : undefined;
      return check?.(value[key]) === true;
    });

const id = text("id");
const sha = text("sha");
const timestamp = text("timestamp");
const count = integer(1);
const incidentSource = oneOf("phargus", "otlp", "sentry", "posthog");

const matched = closed({
  outcome: oneOf("matched"),
  landed_sha: sha,
  pull_request: count,
  author_kind: oneOf("agent", "human", "unknown"),
  merged_at: timestamp,
  line_uncovered: either(bool, nothing),
  gate: either(
    nothing,
    closed({ verdict: oneOf("pass", "warn", "fail"), finding_codes: list(text("messageCode"), 0, 20, true) }),
  ),
});
const notMatched = closed({ outcome: oneOf("file_changed_later", "history_gap", "list_truncated", "ambiguous") });

const incidentTask = closed(
  {
    schema: oneOf("fix-task.v1"),
    id,
    source: oneOf("incident"),
    created_at: timestamp,
    repository: closed({ owner: text("owner"), name: text("name"), github_repo_id: count }),
    base_commit: sha,
    must_prove: list(oneOf("regression_test", "lines_covered", "gate_not_blocked"), 1, 3, true),
    launch: oneOf("local", "customer_ci", "hosted"),
    allowed_actions: closed({
      repository: text("actionsRepository"),
      branch_prefix: text("branchPrefix"),
      may_open_pull_request: bool,
      may_push_default_branch: oneOf(false),
      network_egress: oneOf("none"),
    }),
    decided_by: closed({
      rule: oneOf("FIX-NEW", "WARN-PUBLIC-SOURCE", "WARN-CANNOT-TELL", "WARN-NOT-OPTED-IN"),
      rules_version: integer(1, 65_535),
      decided_at: timestamp,
      started_by: oneOf("rule", "member"),
    }),
    incident: closed({
      id,
      source: incidentSource,
      trust: oneOf("keyed", "public"),
      environment: text("environment"),
      commit: sha,
      signature: text("signature"),
      class_name: text("className"),
      error_code: either(text("errorCode"), nothing),
      origin: oneOf("uncaught", "rejection", "handled"),
      runtime: closed({ name: text("runtimeName"), version: either(text("runtimeVersion"), nothing) }),
    }),
    frames: list(
      closed(
        { path: text("path", 256), line: count, function: either(text("functionName"), nothing), matched: bool },
        { column: either(count, nothing) },
      ),
      1,
      10,
    ),
    match: either(matched, notMatched),
    evidence: list(
      closed({
        commit: sha,
        first_seen: either(nothing, timestamp),
        last_seen: either(nothing, timestamp),
        errors: integer(0),
        requests: either(integer(0), nothing),
      }),
      1,
      10,
    ),
  },
  {
    allowed_paths: list(text("allowedPath", 257), 1, 20, true),
    nonce: text("nonce"),
    untrusted: list(
      closed({
        field: oneOf("error_message", "log_message"),
        source: incidentSource,
        sha256: text("sha256"),
        truncated: bool,
        text: text("untrustedText", 570),
      }),
      1,
      3,
    ),
  },
);

/** The fields of a task whose shape `incidentTask` already proved. */
interface IncidentDocument {
  id: string;
  repository: { owner: string; name: string; github_repo_id: number };
  must_prove: string[];
  allowed_paths?: string[];
  allowed_actions: { repository: string; branch_prefix: string; may_open_pull_request: boolean };
  decided_by: { rule: string; started_by: string };
  incident: { id: string; trust: string };
  frames: { matched: boolean }[];
  match: { outcome: string };
  nonce?: string;
  untrusted?: { text: string }[];
}

/** What holds between the fields: the schema's `allOf` and `dependentRequired`, the fences and the one repository. */
function agrees(task: IncidentDocument): boolean {
  const { rule, started_by: startedBy } = task.decided_by;
  const isPublic = task.incident.trust === "public";
  const isMatched = task.match.outcome === "matched";
  return (
    task.must_prove.includes("gate_not_blocked") &&
    (startedBy !== "rule" || rule === "FIX-NEW") &&
    (rule === "WARN-PUBLIC-SOURCE") === isPublic &&
    (rule !== "WARN-CANNOT-TELL") === isMatched &&
    (!task.must_prove.includes("lines_covered") || task.frames.some((frame) => frame.matched)) &&
    (!isPublic || task.frames.every((frame) => frame.matched)) &&
    (task.nonce === undefined) === (task.untrusted === undefined) &&
    (task.untrusted ?? []).every((item) => item.text.startsWith(`<<untrusted-${task.nonce} `)) &&
    task.allowed_actions.repository === `${task.repository.owner}/${task.repository.name}`
  );
}

/**
 * Reads the JSON text of an incident's fix task: a document every rule of `schema/fix-task.v1.json` holds for, with the
 * ones a schema cannot say but one: the sha256 of its untrusted text is not checked, because none of that text is used.
 * Undefined for anything else, a finding's task included. Nothing says which rule broke. Never throws.
 */
export function parseFixTask(json: string): FixTask | undefined {
  if (json.length > FIX_TASK_MAX_UNITS) return undefined;
  // A key given twice has two readers' answers, so it is refused, as in a task contract.
  const parsed = parseSettingsJson(json, { jsonc: false });
  if (!parsed.ok || parsed.duplicates.length > 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!incidentTask(value)) return undefined;
  const task = value as IncidentDocument;
  if (!agrees(task)) return undefined;
  return {
    id: task.id,
    incidentId: task.incident.id,
    repository: task.allowed_actions.repository,
    repositoryId: task.repository.github_repo_id,
    ...(task.allowed_paths === undefined ? {} : { allowedPaths: task.allowed_paths }),
    branchPrefix: task.allowed_actions.branch_prefix,
    mayOpenPullRequest: task.allowed_actions.may_open_pull_request,
  };
}

/** The pull request a fix task must be for. */
export interface FixTaskPull {
  taskId: string;
  incident: string;
  /** `owner/name` as the event names it. */
  repository: string;
  /** Absent when the event has none. */
  repositoryId?: number | undefined;
  /** The head branch, as GitHub gave it; anything but a string fits no task. */
  headRef: unknown;
}

/**
 * Why a valid task is not this pull request's: another task, repository or incident, a head branch outside its
 * `branch_prefix`, or no permission to open a pull request. Undefined when it is. The other `allowed_actions` have one
 * value in the schema.
 */
export function fixTaskMismatch(task: FixTask, pull: FixTaskPull): FixTaskReason | undefined {
  if (task.id !== pull.taskId) return "other-task";
  if (
    task.repository.toLowerCase() !== pull.repository.toLowerCase() ||
    (pull.repositoryId !== undefined && task.repositoryId !== pull.repositoryId)
  ) {
    return "other-repository";
  }
  if (task.incidentId !== pull.incident) return "other-incident";
  if (typeof pull.headRef !== "string" || !pull.headRef.startsWith(task.branchPrefix)) return "other-branch";
  return task.mayOpenPullRequest ? undefined : "no-pull-request-allowed";
}

/**
 * The task's `allowed_paths` against the whole diff, both paths of a rename. An entry is a path as written, or a
 * directory with everything under it when it ends in `/`; brackets and stars are plain characters. A lockfile or a
 * generated file outside the list is a finding like any other.
 */
export function checkFixTaskScope(task: FixTask, diff: readonly DiffFile[] | null): ContractScope {
  if (task.allowedPaths === undefined) return { checked: false, reason: "no-scope" };
  if (diff === null) return { checked: false, reason: "no-diff" };
  const files = new Set(task.allowedPaths);
  const directories = task.allowedPaths.filter((entry) => entry.endsWith("/"));
  const allows = (path: string) => files.has(path) || directories.some((directory) => path.startsWith(directory));
  return { checked: true, ...checkPathScope(diff, { allows, countsGenerated: true }) };
}

const HELD = "The org policy holds this pull request to";
const FAILS = "(`agents.unattended_fixes`), so this fails the check.";
const NOT_CHECKED_WORDS = { "no-scope": "it names no allowed paths", "no-diff": "the diff is unavailable" } as const;
/** The most findings `spec.fixTask.signals` holds. */
const FIX_TASK_SIGNALS_CAP = 200;

/**
 * The report's `spec.fixTask` and its message. `scope` is absent without a task in use: rule P16 then says why, once.
 * Every finding is SC03 at `block`. Of the task it holds the id and a count, never one of its paths.
 */
export function fixTaskReport(
  input: FixTaskInput,
  scope: ContractScope | undefined,
): { fixTask: ReportSpecFixTask; messages: Message[] } {
  if (input.state === "none" || scope === undefined) {
    const taskId = input.state === "none" ? input.taskId : input.task.id;
    return { fixTask: { taskId, inUse: false, signals: [] }, messages: [] };
  }
  const { task } = input;
  const base = { taskId: task.id, inUse: true, allowedPaths: task.allowedPaths?.length ?? 0 };
  if (!scope.checked) {
    return {
      fixTask: { ...base, scope: { checked: false, reason: scope.reason }, signals: [] },
      messages: [
        {
          level: "error",
          code: "TASK_CONTRACT_SCOPE_NOT_CHECKED",
          text: `The changed paths were not compared with the fix task from pharn.dev: ${NOT_CHECKED_WORDS[scope.reason]}. ${HELD} its allowed paths ${FAILS}`,
        },
      ],
    };
  }
  const { paths, findings } = scope;
  const kept = findings.slice(0, FIX_TASK_SIGNALS_CAP);
  const omitted = findings.length - kept.length;
  return {
    fixTask: {
      ...base,
      scope: { checked: true, paths, outside: findings.length },
      signals: kept.map((finding) => ({ id: "SC03", severity: "block", ...finding })),
      ...(omitted > 0 ? { signalsOmitted: omitted } : {}),
    },
    messages:
      findings.length === 0
        ? []
        : [
            {
              level: "error",
              code: "TASK_CONTRACT_SC03",
              text: `${findings.length} of ${paths} changed ${paths === 1 ? "path is" : "paths are"} outside the allowed paths of the fix task from pharn.dev. ${HELD} them ${FAILS}`,
            },
          ],
  };
}
