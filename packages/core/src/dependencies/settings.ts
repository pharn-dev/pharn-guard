/**
 * The `dependencies` input: `auto` (the default) runs the offline checks D04 and D05; `lookup` adds the registry
 * lookups D01 to D03 (the Action only); `never` runs nothing.
 */
export type DependencyMode = "never" | "auto" | "lookup";

export const DEPENDENCY_MODES = ["auto", "lookup", "never"] as const satisfies readonly DependencyMode[];

/** The default `dependencies.min_age_days`: a package first published fewer days before HEAD is young (D02). */
export const DEFAULT_MIN_AGE_DAYS = 30;
/** The default `dependencies.min_weekly_downloads`: an npm package downloaded fewer times last week is obscure (D03). */
export const DEFAULT_MIN_WEEKLY_DOWNLOADS = 100;

export function isDependencyMode(value: unknown): value is DependencyMode {
  return typeof value === "string" && (DEPENDENCY_MODES as readonly string[]).includes(value);
}

/** The error text for a value that is not a dependencies mode; `label` names the input or the flag. */
export function dependencyModeError(label: string, value: string): string {
  return `${label} must be one of: ${DEPENDENCY_MODES.join(", ")} (got "${value}")`;
}

/**
 * The raw settings of dependency safety, each layer absent when not given: the input (or flag), `dependencies` in
 * `.pharn/ci.yml` and the org policy's `dependencies` (the pull request carries both, so they may only tighten).
 * `allowedHosts` is the
 * input's list of private registry hosts D05 accepts (validated by `parseAllowedHosts`); neither file can set it.
 */
export interface DependencySettingsLayers {
  input?: DependencyMode;
  allowedHosts?: string[];
  config?: { lookup?: boolean; minAgeDays?: number; minWeeklyDownloads?: number };
  policy?: { lookup?: boolean; minAgeDays?: number; minWeeklyDownloads?: number };
}

/**
 * The settings a run uses. `allowedHosts` are the
 * private registry hosts, lower-cased and de-duplicated, whose https URLs D05 accepts besides the four public ones;
 * absent when there are none.
 */
export interface ResolvedDependencySettings {
  mode: DependencyMode;
  minAgeDays: number;
  minWeeklyDownloads: number;
  allowedHosts?: string[];
}

/**
 * The effective dependency settings. The mode starts from the input (default `auto`). `dependencies.lookup: true` in
 * the config or the org policy turns lookups on over `auto`, never over `never`: `never` is the workflow's choice that
 * the job sends no package name to a registry, and a file the pull request carries cannot overrule it. The minimums take
 * the largest value of every layer. The allowed hosts are the input's list.
 */
export function resolveDependencySettings(layers: DependencySettingsLayers = {}): ResolvedDependencySettings {
  const { config, policy } = layers;
  let mode: DependencyMode = layers.input ?? "auto";
  if (mode === "auto" && (config?.lookup === true || policy?.lookup === true)) mode = "lookup";
  const largest = (start: number, ...values: Array<number | undefined>) =>
    values.reduce<number>((max, value) => (value !== undefined && value > max ? value : max), start);
  const hosts = [...new Set((layers.allowedHosts ?? []).map((host) => host.toLowerCase()))];
  return {
    mode,
    minAgeDays: largest(DEFAULT_MIN_AGE_DAYS, config?.minAgeDays, policy?.minAgeDays),
    minWeeklyDownloads: largest(DEFAULT_MIN_WEEKLY_DOWNLOADS, config?.minWeeklyDownloads, policy?.minWeeklyDownloads),
    ...(hosts.length === 0 ? {} : { allowedHosts: hosts }),
  };
}
