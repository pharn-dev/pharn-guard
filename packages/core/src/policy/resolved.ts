import type { PolicyDocument, PolicySeverity, PolicySignalId } from "./types.js";

/**
 * The policy a run starts from. `source` says where the document came from: `file` (a policy file of the repository,
 * which the pull request carries) or `none`.
 */
export interface ResolvedPolicy {
  source: "file" | "none";
  /** The forward-slash path a file policy was read from, relative to the repository. Absent otherwise. */
  path?: string;
  /**
   * The validated document; null when the source is none. For a `file:` policy that `uniteFilePolicy` united with its
   * merge-base copy (`copies` is then set) it is the united document: each setting a file may carry at its strictest of
   * the two copies.
   */
  document: PolicyDocument | null;
  /**
   * The two copies of a `file:` policy that `document` united: the head copy the pull request carries and the merge
   * base's. Set only by `uniteFilePolicy`, when the base copy was read as a document. The records of a head value that
   * is looser than the default or than the layers are made from the head copy, never from the united value.
   */
  copies?: { head: PolicyDocument; base: PolicyDocument };
}

/** A policy-file setting that was not applied. */
export interface IgnoredSetting {
  /** The setting, for example `coverage.threshold` or `test_integrity.signals.TI01`. */
  setting: string;
  /**
   * `looser`: a value looser than what the run already gives, or looser than the same setting in the merge-base copy of
   * the file; `not-allowed`: a key a policy file may not set.
   */
  reason: "looser" | "not-allowed";
  /** The number that was not applied, only for `coverage.threshold`. */
  given?: number;
  /** The number that applies instead, only for `coverage.threshold`. */
  applied?: number;
}

/**
 * Per-signal severities from a policy, which only raise a severity on `off < info < warn < block`. A policy file united
 * with its merge-base copy carries the two copies' severities in `copies` (`severities` is then the strictest of the
 * two per id), so a head value that is looser than the base's is recorded.
 */
export interface SignalOverrides {
  severities: Partial<Record<PolicySignalId, PolicySeverity>>;
  copies?: {
    head: Partial<Record<PolicySignalId, PolicySeverity>>;
    base: Partial<Record<PolicySignalId, PolicySeverity>>;
  };
}
