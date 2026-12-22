export {
  type AcceptIgnoredReason,
  acceptLabelApplies,
  acceptTestIntegrity,
  carriesAcceptLabel,
  decideAcceptLabel,
  ignoreAcceptLabel,
  validateAcceptLabel,
  withAcceptLabel,
} from "./acceptLabel.js";
export { type AgentPrFacts, detectAgentPr, LOGIN_PATTERN } from "./agents.js";
export { type CheckInput, type CoverageFileInput, check } from "./check.js";
export { readBinaryTextChunks, readCoverageChunks, readDiffChunks, readWholeTextChunks } from "./chunkInputs.js";
export { CODEOWNERS_PATHS } from "./codeowners.js";
export { ConfigError, type PharnConfig, parseConfig, parseExcludePattern } from "./config.js";
export { coverageChoiceLine } from "./coverage/detect.js";
export { COVERAGE_FORMAT_SELECTIONS, type CoverageFormatSelection } from "./coverage/types.js";
export {
  COVERAGE_DISCOVERY_CANDIDATES,
  type CoverageDiscovery,
  chooseDiscoveredCoverage,
  coverageDiscoveryAmbiguousText,
  coverageDiscoveryLimitText,
  coverageDiscoveryLine,
} from "./coverageDiscovery.js";
export {
  type CoverageEntry,
  coverageEntryList,
  expandCoverageEntries,
  MAX_COVERAGE_GLOB_FILES,
  MAX_COVERAGE_WALK_ENTRIES,
  parseCoverageEntries,
} from "./coverageEntries.js";
export { planDependencyLookups } from "./dependencies/check.js";
export { followLink, isLinkJudged } from "./dependencies/lockfileLinks.js";
export type { DependencyLookupResult, DependencyLookups, PlannedLookup } from "./dependencies/lookup.js";
export { selectDependencyPaths } from "./dependencies/paths.js";
export {
  packageFacts,
  REGISTRY_LOOKUP_HOSTS,
  REGISTRY_MAX_BODY_BYTES,
  type RegistryAnswer,
  registryLookupUrls,
  weeklyDownloads,
} from "./dependencies/registry.js";
export { type RequirementGraphMemo, requirementGraph } from "./dependencies/requirementIncludes.js";
export { type DependencySettingsLayers, resolveDependencySettings } from "./dependencies/settings.js";
export { type DiffFile, type DiffLinkMode, parseUnifiedDiff } from "./diff/unified.js";
export { incidentIdsOf, namedFixTask, withFixesMeta } from "./fixes.js";
export { type ConfigSource, configDiffState, configRepoPath, trackedFileTest } from "./gateInputs.js";
export { type DirEntry, type WalkBudget, WalkLimitError, walkGlob } from "./globWalk.js";
export { selectBinaryInjectionPaths, selectNonTextBinaryPaths, selectRenamedTextPaths } from "./injection/scan.js";
export { gitDiffArgs, type InputErrorText, type RawInputs, resolveInputs } from "./inputs.js";
export { failuresAllQuarantined, junitReport, tallyJunit } from "./junit/flaky.js";
export type { JunitCase } from "./junit/parse.js";
export { parseQuarantineList, QUARANTINE_FILE_MAX_BYTES } from "./junit/quarantine.js";
export {
  JUNIT_MAX_FILES,
  JUNIT_MAX_TOTAL_BYTES,
  type JunitResults,
  type JunitSources,
  parseJunitSources,
} from "./junit/results.js";
export type { PolicyFileBase } from "./policy/agents.js";
export { applyPolicy } from "./policy/apply.js";
export { parsePolicyJson } from "./policy/parse.js";
export type { PolicyUnavailableReason, ResolvedPolicy } from "./policy/resolved.js";
export { validatePolicyResponse } from "./policy/response.js";
export { consistencySeverity } from "./policy/rules/p07.js";
export { selectSelfModificationPaths } from "./policy/selfmod/paths.js";
export { policySettingsPaths } from "./policy/settings/paths.js";
export type { PolicySettingsDrop, PolicySettingsSources } from "./policy/settings/types.js";
export { asksForFixTask } from "./policy/unattended.js";
export { type RenderMarkdownOptions, renderMarkdown } from "./render/markdown.js";
export type { Report, ReportMeta, ReportMetaEvent } from "./report.js";
export { type AgentConfigSources, agentConfigSecretPaths } from "./secrets/scan.js";
export { agentInstructionPaths } from "./setup/instructions.js";
export { scanAgentSetup } from "./setup/scan.js";
export { linkModeOf, parseLsTreeLinks, parseLsTreeSizes, parseLsTreeSymlinks } from "./setup/sizes.js";
export { type StaleInstructionSources, staleInstructionPaths, staleSettingsPaths } from "./setup/stale.js";
export { selectPythonSourcePaths } from "./signals/pythonSourceFiles.js";
export { modifiedTestSourcePaths, pythonNotFoundStopsComparison } from "./signals/testPairs.js";
export { diffHasJsTsTestFile } from "./signals/tsPathAliases.js";
export { SOURCE_COPY_LIMITS, selectSourceCopyPaths } from "./sourceCopies.js";
export { decideContractApproval, needsDescriptionHistory } from "./spec/approval.js";
export { type DescriptionContract, readDescriptionContract } from "./spec/block.js";
export { type FixTask, type FixTaskInput, type FixTaskReason, fixTaskMismatch, parseFixTask } from "./spec/fixTask.js";
export { parseTaskContract } from "./spec/parse.js";
export { policyReadsContract } from "./spec/policy.js";
export { selectTodoSourcePaths } from "./spec/todo.js";
export {
  type ContractApproval,
  TASK_CONTRACT_MAX_BYTES,
  type TaskContract,
  type TaskContractAppAnswer,
  type TaskContractInput,
  type TaskContractProblem,
} from "./spec/types.js";
export { selectSubjectSourcePaths } from "./subjectSources.js";
export type { SwapTreeRoots } from "./swap/classify.js";
export { parseRawDiffZ } from "./swap/files.js";
export { type SwapCheckInput, swapCheckSummary } from "./swap/messages.js";
export { parseSwapReport, SWAP_REPORT_MAX_BYTES } from "./swap/parse.js";
export { finishSwapCheck, planSwapCheck, type SwapBaseRun } from "./swap/result.js";
export type { SwapCheck, SwapMode } from "./swap/types.js";
export { isRootCoverageFile, rootCoverageFilesBySide, touchesRootCoverage } from "./testConfig/rootCoverage.js";
export { oneLineDetail, pythonRunOutcome } from "./testIndex/pythonOutcome.js";
export { planPythonIndex, planPythonSources, pythonIndexStdin } from "./testIndex/pythonPlan.js";
export { type PythonTestIndex, pythonTestIndexFromRun, pythonTestSourceFiles } from "./testIndex/pythonSides.js";
export {
  PYTHON_INDEX_MAX_STDOUT_BYTES,
  PYTHON_INDEX_TIMEOUT_MS,
  type PythonIndexFile,
  type PythonIndexRun,
  type PythonSourceFile,
  type PythonSourceIndexFile,
  type PythonSourceIndexResult,
  type PythonSpawnResult,
} from "./testIndex/pythonTypes.js";
export type { TestIndexResult } from "./testIndex/types.js";
export { resolveTestIntegrityMode, type TestIntegrityModeSettings } from "./testIntegrityMode.js";
export {
  DEPENDENCY_BESIDE_LIMITS,
  DEPENDENCY_SOURCE_LIMITS,
  isUnsafeTestSourcePath,
  LINK_TARGET_LIMITS,
  MAX_INCLUDE_DEPTH,
  planTestSourceReads,
  REQUIREMENT_FILE_LIMITS,
  SIBLING_MANIFEST_LIMITS,
  selectTestSourcePaths,
  type TestSourceDrop,
  type TestSourceFile,
  type TestSourceObject,
  type TestSourceReadLimits,
  type TestSourceSide,
  type TestSources,
  unavailableTestSources,
} from "./testSources.js";
export { decodeRequirementsText, decodeTestSourceText } from "./testSourceText.js";
export { byCodeUnit, escapeLogLine, escapeLogText, utf8ByteLength } from "./text.js";
export { buildUploadBundle } from "./upload/bundle.js";
export { buildUploadCodeowners, type UploadCodeowners } from "./upload/codeowners.js";
export { buildJunitResultsXml, UPLOAD_JUNIT_MAX_BYTES, UPLOAD_JUNIT_NAME } from "./upload/junit.js";
export { buildUploadMeta } from "./upload/meta.js";
export {
  UPLOAD_REFUSAL_CODES,
  UPLOAD_REPORT_MAX_BYTES,
  type UploadOutcome,
  type UploadRefusal,
  type UploadRefusalCode,
  withUploadOutcome,
} from "./upload/outcome.js";
export { buildUploadTar } from "./upload/tar.js";
export { VERSION } from "./version.js";
export { mergeWorkflowSources, selectWorkflowReadPaths } from "./workflowSources.js";
