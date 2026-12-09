import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  dialog,
  safeStorage,
  protocol,
  webContents,
  Tray,
  Menu,
  nativeImage,
  Notification
} from 'electron'
import fs from 'node:fs'
import path, { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { ZodError } from 'zod'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/argus-icon.png?asset'
import trayIconPng from '../../resources/trayIcon.png?asset'
import trayTemplatePng from '../../resources/trayTemplate.png?asset'
import { TrayService } from './services/tray'
import { shouldKeepAlive } from './services/keepAlive'
import { IPC } from '../shared/ipc'
import {
  resolveArgusHome,
  dbPath,
  caseDir,
  caseArchivePath,
  settingsPath,
  configDir,
  writeRootOverride
} from './services/paths'
import { topicEnabled } from '../shared/agentAccess'
import { openDb } from './services/db'
import { SettingsService } from './services/settings'
import {
  migrateBypassDefault,
  migrateFavoritesRanking,
  migrateDefaultRepoToList,
  migrateRelatedSearchSwitches,
  migrateObservabilityProvider
} from './services/settingsMigrations'
import { devToolsEnabled } from './services/prompts/gate'
import { readDevToolsUnlocked, writeDevToolsUnlocked } from './services/devToolsUnlock'
import { PromptCaptureStore } from './services/prompts/capture'
import { PromptStore } from './services/prompts/store'
import { assertDevTools } from './services/prompts/ipcGate'
import { overrideBootWarnings } from './services/prompts/bootWarnings'
import { buildPromptPreview } from './services/prompts/preview'
import { fillPrompt } from './services/prompts/fill'
import { buildCaptureDetail } from './services/prompts/captureDetail'
import { exportEvalBundle } from './services/distill/evalExport'
import { overrideFromProposalReject } from './services/distill/overrides'
import { lastSessionIdForCase } from './services/distill/attributions'
import { readOrCreateInstanceId } from './services/instanceId'
import {
  toAttributionEvent,
  type AttributionExportResult,
  type AttributionRow
} from '../shared/attribution'
import { exportAttributions } from './services/distill/attributionExport'
import { DefectCorpusService } from './services/defectCorpus/service'
import type { CorpusAdminConfig, CorpusSearchInput } from './services/defectCorpus/client'
import { corpusTokenSecret } from '../shared/defectCorpus'
import { RelatedHistoryService } from './services/relatedHistory'
import { validateRelatedSearchInput } from './services/relatedHistory/input'
import { attachCorpusEvidence } from './services/relatedHistory/attach'
import { pushScaleIfChanged, pushThemeIfChanged, type TitleBarTheme } from './services/titleBar'
import { mainWindowOptions } from './services/windowOptions'
import {
  closeWindow,
  isWindowFullScreen,
  isWindowMaximized,
  minimizeWindow,
  toggleMaximizeWindow
} from './services/windowControls'
import type {
  PromptCatalogPayload,
  PromptPreview,
  SessionPromptCapture,
  PromptCaptureListPayload,
  PromptCaptureDetail
} from '../shared/promptsIpc'
import type { DistillEvalExportResult } from '../shared/distillEval'
import { SecretStore } from './services/secrets'
import { ConnectorRegistry } from './services/connectors'
import { ToolRiskStore } from './services/toolRisk'
import { AgentAccessStore } from './services/agentAccess'
import {
  listTopics,
  readIndex,
  readTopic,
  writeTopicFile,
  deleteTopic,
  readAudit,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_TOPIC_MAX_BYTES
} from './services/memory'
import { archiveTopic, restoreTopic } from './services/memoryHygiene'
import {
  deleteUserSkill,
  readSkill,
  resolveSkills,
  writeUserSkill,
  forkSkill,
  userSkillShadowDiverged
} from './services/agent/skillsResolver'
import { scanClaudeSkills, importSkills } from './services/agent/skillsImport'
import {
  deleteSkillFileReviewed,
  listSkillFiles,
  readSkillFile,
  renameSkillFileReviewed,
  saveSkillFile
} from './services/skillFiles'
import { executableAssetsOf, HivemindService } from './services/hivemind'
import {
  listProposals,
  listArchivedProposals,
  acceptProposal,
  deleteProposal,
  rejectProposal,
  setProposalsChangedNotifier,
  proposalCounts,
  isEditedAccept
} from './services/proposals'
import { identity } from './services/authorship'
import type { ProposalRecord, RejectReason } from '../shared/proposals'
import {
  jobIntents,
  distillJobSeed,
  proposalScoreIntent,
  proposalOutcomeOf
} from './services/observability/distillTelemetry'
import { seedFor } from './services/observability/intent'
import type {
  MemoryTopicsPayload,
  SkillsPayload,
  SkillImportSource,
  SkillImportItem
} from '../shared/memoryIpc'
import { loadPresets, isOpenableUrl } from './services/presets'
import { McpService } from './services/mcp'
import { McpOAuth } from './services/oauth'
import { HealthService } from './services/health'
import { hydratePathFromLoginShell } from './services/shellPath'
import { ghStatus } from './services/sourceControl'
import {
  AtlassianClient,
  AtlassianError,
  atlassianRestConfigured,
  rovoInstanceId,
  resolveAtlassianCreds,
  type AtlassianAuth
} from './services/atlassian'
import { rovoToolCaller, type RovoSessionFactory } from './services/atlassianMcp'
import { JiraCases } from './services/jiraCases'
import { createGithubProvider } from './services/tickets/githubProvider'
import { providerFor, type TicketProviderRegistry } from './services/tickets/provider'
import { createJiraProvider } from './services/tickets/jiraProvider'
import { defaultGhRunner, GH_TIMEOUT_MS } from './services/github'
import { buildJiraScopeResolver } from './services/jiraScopeResolver'
import type { JiraAttachmentInfo, JiraResult } from '../shared/jira'
import {
  connectorConfig,
  destructiveToolKeys,
  type ConnectorsPayload,
  type HttpConnectorConfig
} from '../shared/connectors'
import { buildConnectorClientConfigResolver } from './services/connectorClientConfig'
import {
  createCase,
  listCases,
  deleteCase,
  assertCaseDeletable,
  setCaseStatus,
  setCaseJiraDeselected,
  setCaseJiraLinkDeselected,
  setCaseMode,
  getCase,
  touchCaseOpened,
  type CloseOptions
} from './services/caseService'
import { archiveCase, restoreCase, sweepStaleStagingDirs } from './services/caseArchive'
import { bundleBytes } from './services/deletionAudit'
import { caseLiveWorkReason, busyCaseSlugsOf } from './services/caseLiveWork'
import { OnboardingService, resolveSampleAssetsDir } from './services/onboarding'
import {
  ingestArtifact,
  ingestBytes,
  listEvidence,
  deleteEvidence,
  getEvidenceRecord
} from './services/ingest'
import { extractDerivedText } from './services/extraction'
import { IngestQueue, requeuePendingIndexes } from './services/ingestQueue'
import { runEvidenceIndexMigration } from './services/evidenceIndexMigration'
import { listCaseFiles, readCaseFile, resolveCasePath, assertSlug } from './services/caseFiles'
import { createCaseWatchHub } from './services/caseWatch'
import { createProposalsWatch } from './services/proposalsWatch'
import { scanEvidence } from './services/scan'
import { searchEvidenceWithStatus, readEvidenceText, readEvidenceSnippet } from './services/search'
import { openTextDoc, readTextDocLines } from './services/textdoc'
import { TextDocSearchHub, type TextDocSearchOpts } from './services/textdocSearch'
import type { TextDocSource } from '../shared/textdoc'
import { searchMessages, searchAllMessages } from './services/chatSearch'
import { AgentService } from './services/agent/registry'
import { ReviewDeltaQueue } from './services/agent/reviewDelta'
import { ownerKeyOf } from './services/agent/session'
import { buildReferenceIndex } from './services/agent/referenceIndex'
import { flattenPanelCommands } from './services/agent/panelCommands'
import {
  listSessions,
  createSession,
  setSessionModel,
  setSessionRunOptions,
  setSessionPermissionMode,
  assertPermissionMode,
  renameSession,
  deleteSession,
  sessionProvider,
  reconcilePermissionModeForDriver,
  sessionPermissionMode
} from './services/agent/sessionStore'
import { ModeRefusalRegistry, recordRefusalFor } from './services/agent/modeRefusals'
import { modeContextForCase, demoteIfModeUnavailable } from './services/modeContext'
import { availableModes, MODES, type ModeId } from '../shared/modes'
import type { EvidenceScope } from '../shared/evidenceScope'
import { SessionMirror, readSessionEvents } from './services/agent/mirror'
import {
  getActiveDriver,
  getDriverByKind,
  resolveDriver,
  resolveInstanceDriver
} from './services/agent/driverRegistry'
import { ProviderStatusService } from './services/agent/providerStatus'
import { createNpmVersionLookup } from './services/agent/npmVersion'
import { AuthCache } from './services/agent/authCache'
import {
  linkWorkspace,
  unlinkWorkspace,
  listWorkspaces,
  autoLinkDefaultRepo
} from './services/workspaces'
import {
  recordLink,
  listRecent,
  dismissPromote,
  shouldSuggestDefault,
  assertRepoPath,
  caseCount,
  repoKey
} from './services/repoUsage'
import { getBinding, listBindings } from './services/prBindings'
import { refreshPrStatuses, readPrStatuses } from './services/prStatusService'
import { linkPrForCase, unlinkPrForCase } from './services/prLink'
import {
  caseWorktrees,
  describeWorktrees,
  discardDeletedCaseWorktrees,
  findWorktree,
  listWorktrees,
  planWorktreeSweep,
  releaseWorktrees,
  removeNamedWorktree,
  removeSoleOwnedWorktree,
  runWorktreeSweep,
  worktreeBytes,
  type WorktreeEntry
} from './services/worktreeLifecycle'
import type { WorktreeRemoveOutcome } from '../shared/worktrees'
import { searchPrsForCase } from './services/prSearch'
import { ensurePrWorktree } from './services/prWorktree'
import type { PrMaterializer } from './services/prBindings'

/** The real checkout used by both materialization call sites (mode entry, picker confirm). */
function prMaterializer(argusHome: string, caseSlug: string): PrMaterializer {
  return (b) =>
    b.repoPath ? ensurePrWorktree(argusHome, caseSlug, b.repoPath, b.number) : Promise.resolve(null)
}
import type { PrRef } from '../shared/pr'
import { readRepoSnippet, readRepoText } from './services/workspaceRead'
import { exportCase, importCase, inspectBundle } from './services/bundle'
import {
  activeInstanceConfig,
  defaultModelRef,
  driverConfig,
  resolveDistillProvider,
  type AgentDriverConfig
} from '../shared/drivers'
import { defaultCreateQuery as createClaudeQuery } from './services/agent/drivers/claude'
import { clearCatalogCache, fetchCatalog } from './services/agent/drivers/claude/catalog'
import { migrateModelPrefs } from './services/agent/modelPrefs'
import type { ModelOptionInfo } from '../shared/runOptions'
import { composeReviewRunPrompt } from './services/agent/reviewRunCompose'
import { annotateHistoryOrphaned, driverForSession } from './services/agent/reviewFraming'
import type { BranchDeps } from './services/agent/sessionBranch'
import { registerSessionBranchIpc } from './ipc/sessionBranchIpc'
import { makeEvent } from './services/agent/events'
import { composeReviewActionPrompt } from './services/agent/reviewActionCompose'
import { composeCiTriagePrompt } from './services/agent/ciTriageCompose'
import { prWorktreeHead } from './services/agent/reviewWrites'
import { ReferenceSyncStore } from './services/referenceSyncStore'
import { RefSyncService } from './services/refSync/service'
import { createHeadlessRunner } from './services/agent/headless'
import { createHeadlessAgentRunner } from './services/agent/headlessAgent'
import { resolveFakeRunners } from './services/distill/fakeRunner'
import {
  seedSharedAssets,
  sharedSkillsDir,
  sharedReferencesDir,
  resolveCoreSkillsDir,
  detectSkillCollisions
} from './services/skillsDir'
import { PackRegistry } from './services/packs/registry'
import { createDetection } from './services/packs/detection'
import { capturePanelToEvidence, type CapturePanelEvidence } from './services/agent/capturePanel'
import { seededPacksDir, ensurePacksDir } from './services/packs/paths'
import { BinariesService } from './services/packs/binaries'
import { CodeGraphService, graphsRoot } from './services/codeGraph'
import { createExtractors } from './services/packs/extractors'
import { PacksStateStore } from './services/packs/packsState'
import { installPack, uninstallPack, inspectBundleSource } from './services/packs/install'
import { listInstalledPacks } from './services/packs/packsService'
import { PackUpdatesService, nodeHttpClient } from './services/packs/packUpdates'
import { nodeGhClient } from './services/packs/ghClient'
import { listRepoPacks } from './services/packs/githubInstall'
import { parseGhRef } from './services/packs/githubRef'
import { registerPacksPlanIpc } from './services/packs/planIpc'
import { makeCandidateResolver, downloadCandidate } from './services/packs/depSources'
import type { ApplyUpdateOutcome, PlanResult, RepoPackRow } from '../shared/packs'
import { autoUpdater } from 'electron-updater'
import { CoreUpdaterService, noopBackend } from './services/update/coreUpdater'
import { createElectronUpdaterBackend } from './services/update/electronUpdaterBackend'
import { registerUpdateIpc } from './services/update/updateIpc'
import type { UpdateStatus } from '../shared/updates'
import { CurrencyService } from './services/update/currency/service'
import { CurrencyAnchorStore } from './services/update/currency/anchors'
import { createCoreAdapter } from './services/update/currency/coreAdapter'
import { createPacksAdapter } from './services/update/currency/packsAdapter'
import { createHiveAdapter } from './services/update/currency/hiveAdapter'
import { registerCurrencyIpc } from './services/update/currency/currencyIpc'
import { createAdoptionBroadcastGate } from './services/update/currency/adoptionBroadcastGate'
import { createForgetHooks } from './services/update/currency/forgetHooks'
import { createAutoChangeWatcher } from './services/update/currency/autoChangeWatcher'
import { JsonFileStore } from './services/fileStore'
import { PanelHost } from './services/panels/panelHost'
import { createElectronPanelFactory } from './services/panels/electronPlatform'
import { resolvePanelAsset, buildPanelCsp, type PanelWindowLoc } from './services/panels/protocol'
import { ExternalAppHost } from './services/panels/externalAppHost'
import { createElectronProcessSpawner } from './services/panels/electronProcessSpawner'
import type { OpenPanelRequest, PanelKey, PanelPermission, PanelRect } from '../shared/panels'
import {
  CASE_RESOLUTIONS,
  type ApprovalDecision,
  type CaseRecord,
  type CaseResolution,
  type CaseStatus,
  type DialogAnswer,
  type EvidenceRecord,
  type NewCaseInput,
  type SearchFilters,
  type UnifiedHit,
  type UnifiedSearchResult
} from '../shared/types'
import { globalMetrics, caseMetrics } from './services/observability/metrics'
import { ObservationExporter } from './services/observability/exporter'
import type { ObservationSink } from './services/observability/sink'
import {
  buildObservationExporter,
  checkObservabilityProvider
} from './services/observability/buildExporter'
import { OBSERVABILITY_PROVIDERS } from './services/observability/providers'
import {
  OBSERVABILITY_PROVIDER_IDS,
  isObservabilitySecret,
  type ObservabilityProviderId
} from '../shared/observabilityProviders'
import { usageStats, ensureTrackingStarted } from './services/observability/usage'
import {
  listFindings,
  reviewFinding,
  clearFindings,
  deleteFinding,
  retractFinding,
  updateFinding,
  parseFindingRejectReason
} from './services/findings'
import { parseHumanFindingPatch, describeUpdateRefusal } from '../shared/findingPatch'
import type { FindingRow, MetricsQuery, RetractResult, ReviewState } from '../shared/observability'
import {
  DistillQueue,
  reconcileAndEnqueue,
  needsDistillRun,
  routeCaseClose,
  type JobDbRow
} from './services/distill/queue'
import { runAttributionOnly } from './services/distill/v3/attributionOnly'
import { assembleDistillInput, buildReferencesIndex } from './services/distill/input'
import { runCaseDistillAgent } from './services/distill/caseDistiller'
import { DISTILL_AGENT_TIMEOUT_MS } from './services/distill/worldTools'
import { stageDistillOutput } from './services/distill/staging'
import { searchCaseSummaries } from './services/distill/summaries'
import { caseDistillPromptHash } from './services/distill/promptHash'
import { runCaseDistillPipeline } from './services/distill/v3/pipeline'
import { caseDistillPipelineHash } from './services/distill/v3/promptHash'
import { readRejectDigest } from './services/distill/rejectDigest'
import { readRunDetail } from './services/distill/runDetail'
import { RcaJobs } from './services/rca/jobs'
import { postRcaReport } from './services/rca/post'
import { assembleRcaInput } from './services/rca/input'
import { caseRcaPromptHash } from './services/rca/promptHash'
import {
  renderExecReport,
  renderTechReport,
  templateFromSnapshot,
  toIdSet
} from './services/rca/render'
import { validateRcaDraft } from './services/rca/parse'
import { readReportMarkdown, writeReportMarkdown } from './services/rca/artifacts'
import { handEditedReports } from './services/rca/handEdited'
import type { RoleAssignment, RcaDraft, CaseRcaInput, RcaDroppedSections } from '../shared/rca'
import { draftAsset, improveAsset } from './services/authoring/service'
import type { AuthoringRequest, AuthoringResult } from '../shared/authoringIpc'
import { EditorWindowService } from './services/editorWindow'
import { EditorWindowStore } from './services/editorWindowStore'
import { makeElectronEditorWindowFactory } from './services/electronEditorWindow'
import { DraftStore } from './services/drafts'
import {
  EDITOR_IPC,
  type EditorOpenRequest,
  type DraftChange,
  type DraftRef,
  type DraftAdoptRequest,
  type PersistedTabs,
  type FindReferencesRequest
} from '../shared/editorIpc'
import { EditorCorpusService } from './services/editorCorpus'
import os from 'node:os'
import {
  DiagnosticsService,
  SLOW_INTERVAL_MS,
  type SidecarClientLike
} from './services/diagnostics'
import { SidecarClient, createDisabledSidecarClient } from './services/diagnostics/sidecarClient'
import { createElectronSidecarSpawner } from './services/diagnostics/spawner'
import { resolveSidecarBinary } from './services/diagnostics/sidecarBinary'
import { defaultProcessLabels } from './services/diagnostics/processLabels'
import { Terminator } from './services/diagnostics/terminate'
import type { TerminateResult } from '../shared/diagnostics'
import {
  stdioConnectorCommands,
  type ConnectorCommand,
  type WindowDescriptor
} from './services/diagnostics/labels'
import {
  collectWindowDescriptors,
  type WindowSource
} from './services/diagnostics/windowDescriptors'
import { RoutineStore } from './services/routines/store'
import { RoutinesService } from './services/routines/service'
import { reconcileInterruptedRuns, runningRoutineForSession } from './services/routines/runs'
import { createRoutineTurnRunner } from './services/routines/turnRunner'
import { RoutineScheduler } from './services/routines/scheduler'
import type { ScopeResolver } from './services/routines/scopeResolver'
import { ROUTINE_TEMPLATES } from './services/routines/templates'
import type { RoutinesPayload, RoutineTemplate } from '../shared/routines'

let agentService: AgentService | null = null
let providerStatusService: ProviderStatusService | null = null
let observationExporter: ObservationExporter | null = null
let mainWindow: BrowserWindow | null = null
let editorWindowService: EditorWindowService | null = null
// Module-scope for the same reason as draftStore below: registerIpc() constructs it, but
// `before-quit` lives out here and has to close the config/routines.json directory watcher.
let routineStore: RoutineStore | null = null
// Set when the tray's "N runs to review" item or a run-finished notification click has to create
// the main window: that window's webContents has no renderer listener yet, so a push broadcast
// right then would be silently dropped (the race `routines:focus-inbox` used to lose against
// App.tsx's `useEffect` subscription). Consumed once by `routines:consume-focus-inbox`, which
// App.tsx calls on mount instead of main guessing when the renderer is ready to hear a push.
let pendingFocusInbox = false
// Same reason as routineStore above: `before-quit` lives out here and has to clear the poll
// interval. A timer left running past quit keeps ticking against a closing database.
let routineScheduler: RoutineScheduler | null = null
// Module-scope for the same reason as routineScheduler above: `before-quit` lives out here and
// must destroy the tray. A leaked Tray handle is itself a reason a Windows process refuses to
// exit, which would turn a successful quit into a zombie.
let trayService: TrayService | null = null
// Published from registerIpc()'s local const (same idiom as routineStore): `window-all-closed`
// out here has to read the keep-alive setting, and it fires after registerIpc has long returned.
let appSettings: SettingsService | null = null
// Same reason as routineStore/routineScheduler above: `before-quit` lives out here and has to
// interrupt whatever routine is currently running — a background session never enters
// AgentService's map, so nothing else on the quit path reaches it.
let routinesServiceHandle: RoutinesService | null = null
/**
 * The theme main believes the UI is on. Windows are constructed before any renderer can report
 * one, so the first main window opens on this default and self-corrects the instant uiStore's
 * constructor fires `panels:set-theme` (see the handler that maintains this, Task 3). A light-
 * theme user gets one frame of dark-tinted system buttons; persisting the theme in main to close
 * that gap is more machinery than the flash is worth. An editor window opened later is already
 * correct, because it reads this after the first report has landed.
 */
let lastTheme: TitleBarTheme = 'dark'
/**
 * The UI zoom factor main believes the renderer is at. Same bootstrapping story as `lastTheme`
 * above, and the same default the renderer's `UI_SCALES` uses (`uiStore.ts`): windows are
 * constructed before any renderer can report a scale, so the first window opens unscaled and
 * self-corrects the instant `uiStore`'s constructor fires `ui:set-scale`.
 */
let lastScale = 1
// Module-scope, unlike the store it wraps: `before-quit` lives out here and must be able to
// flush. See the flush calls in createWindow()'s 'closed' handler and in before-quit.
let draftStore: DraftStore | null = null
// Module-scope for the same reason as draftStore above: `before-quit` and the main window's
// 'closed' handler both live outside registerIpc() and need to flush the tab set's debounce
// before the editor renderer is force-closed.
let flushTabs: (() => void) | null = null
let panelHost: PanelHost | null = null
/**
 * DiagnosticsService is constructed long before ConnectorRegistry exists, and its
 * getter is called from the sidecar's stdout handler — which can fire before the
 * `const connectorRegistry` initializer has run. Closing over the const directly
 * would be a temporal-dead-zone ReferenceError on an unlucky first sample, so
 * route through a mutable ref that starts out empty. Same forward-ref shape the
 * panel write sink uses for AgentService.
 */
let connectorCommandsRef: () => ConnectorCommand[] = () => []

/**
 * Window and panel identities for tier-B diagnostics labels.
 *
 * Runs on the sidecar's stdout 'data' handler, so it must not throw: a wedged
 * or half-torn-down window degrades the labels, never the app. getOSProcessId()
 * throws on a destroyed webContents, which is the one call known to do so.
 *
 * There IS a third BrowserWindow besides main and the editor window:
 * electronPlatform.ts's `floatWin`, the panel float-out host. It's safe to
 * leave unhandled here because `floatWin` never calls `loadURL` — the floated
 * content lives in the reparented PanelView, not floatWin's own webContents —
 * so `floatWin.webContents.getOSProcessId()` returns 0 and the `osPid <= 0`
 * guard below filters it out. That guard is load-bearing for this reason; a
 * fourth window kind that DOES navigate its own webContents would need this
 * revisited.
 */
function collectWindowDescriptorsFromElectron(): WindowDescriptor[] {
  const sources: WindowSource[] = []
  try {
    const mainId = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed()) continue
      let osPid: number | null = null
      try {
        osPid = wc.getOSProcessId()
      } catch {
        continue
      }
      sources.push({
        id: wc.id,
        osPid,
        isBrowserWindow: BrowserWindow.fromWebContents(wc) !== null,
        panelTitle: panelHost?.titleForWebContents(wc.id) ?? null,
        isMain: mainId !== null && wc.id === mainId
      })
    }
  } catch (err) {
    console.error('[diagnostics] failed to enumerate webContents', err)
    // Return what was already collected rather than discarding it: windows
    // already resolved keep their names, and whatever wasn't reached yet
    // degrades to a generic "Renderer process" via the label layer's
    // empty-match path instead of vanishing from the page entirely.
  }
  return collectWindowDescriptors(sources)
}
let externalAppHost: ExternalAppHost | null = null
// Module-scope like mainWindow above: registerIpc() constructs this, but createWindow()'s
// 'closed' handler is a separate function scope and needs it too, to unsubscribe a closing
// window so it cannot pin the service to the 1s fast tier forever.
let diagnostics: DiagnosticsService | null = null
// webContents ids that already have diagnostics cleanup listeners wired up (destroyed,
// did-start-navigation, render-process-gone). Prevents piling up listeners per
// subscribe() call from the same sender (StrictMode double-invoke, repeated
// navigation) — at most one listener set is ever attached per id, and every entry
// point removes all three listeners together, so the set and the listeners never
// drift apart.
const diagnosticsDestroyedWired = new Set<number>()

// A shown `Notification` outlives the tick that created it — on Windows the Action Center keeps
// it indefinitely. Its only reference must stay reachable for as long as the OS can still deliver
// a click to it, or V8 is free to collect it (and the click handler with it), silently turning a
// clicked notification into a no-op. Cleared on 'close' too, so a notification the user dismisses
// (or that the OS expires) does not pin memory forever.
const liveNotifications = new Set<Notification>()

// D1 spike instrumentation (exit-check step 7): ARGUS_LOOP_METRICS=1 logs
// main-process event-loop delay percentiles every 30s. Threshold: p99 < 50ms
// with two sessions streaming.
if (process.env.ARGUS_LOOP_METRICS) {
  const h = monitorEventLoopDelay({ resolution: 10 })
  h.enable()
  setInterval(() => {
    console.log(
      `[loop] p50=${(h.percentile(50) / 1e6).toFixed(1)}ms ` +
        `p99=${(h.percentile(99) / 1e6).toFixed(1)}ms max=${(h.max / 1e6).toFixed(1)}ms`
    )
    h.reset()
  }, 30_000)
}

function broadcast(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, payload)
}

// argus-panel:// — a Core-owned, standard, sandboxed scheme giving every panel a
// stable 'self' origin for CSP and denying file:// ambient authority. Must be
// registered before app 'ready'.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'argus-panel',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: false
    }
  },
  {
    // argus-case:// — case-file read protocol (3d-1). Registered on a partition only for
    // readCaseFiles-granted windows. corsEnabled so a panel (origin argus-panel://) can
    // cross-origin fetch() and READ the bytes, not just point <img>/media at it (spec §3
    // lists fetch as a consumer). The handler returns Access-Control-Allow-Origin; access
    // stays gated by the per-(pack,case) partition registration + connect-src CSP.
    scheme: 'argus-case',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
])

function registerIpc(): void {
  const userDataDir = app.getPath('userData')
  const argusHome = resolveArgusHome(userDataDir)
  const db = openDb(dbPath(argusHome))
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath

  diagnostics = (() => {
    const repoRoot = path.resolve(app.getAppPath(), '..')
    const binaryPath = resolveSidecarBinary({ repoRoot, resourcesPath })
    let client: SidecarClientLike
    if (binaryPath) {
      client = new SidecarClient({
        spawner: createElectronSidecarSpawner(),
        binaryPath,
        rootPid: process.pid,
        initialIntervalMs: SLOW_INTERVAL_MS
      })
    } else {
      console.log('[diagnostics] no sidecar binary for this platform; diagnostics unavailable')
      client = createDisabledSidecarClient('no sidecar binary for this platform')
    }
    return new DiagnosticsService({
      client,
      rootPid: process.pid,
      cores: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      getElectronMetrics: () =>
        app.getAppMetrics().map((m) => ({
          pid: m.pid,
          creationTimeMs: m.creationTime,
          type: m.type,
          ...(m.serviceName ? { serviceName: m.serviceName } : {})
        })),
      getWindowDescriptors: collectWindowDescriptorsFromElectron,
      getConnectorCommands: () => connectorCommandsRef(),
      processLabels: defaultProcessLabels,
      // DiagnosticsService is constructed before AgentService and ExternalAppHost, and
      // this getter is called from the sidecar's stdout handler — same forward-ref shape
      // as connectorCommandsRef above, for the same reason (a closed-over const would be
      // a temporal-dead-zone ReferenceError on an unlucky first sample).
      getLiveOwners: () => [
        ...(agentService?.liveOwnerKeys() ?? []),
        ...(externalAppHost?.list().map((a) => a.caseSlug) ?? [])
      ],
      // Same forward-ref shape and reason as getLiveOwners above: this is read from the
      // sidecar's stdout handler, and AgentService is constructed later.
      getBusyOwners: () =>
        (agentService?.states() ?? [])
          .filter((s) => s.activeTurn)
          .map((s) => ownerKeyOf(s.caseSlug, s.sessionId)),
      terminator: new Terminator({
        kill: (pid, signal) => process.kill(pid, signal),
        // NOT process.kill(pid, 0) — that only answers "does SOME process hold this
        // pid", which is exactly what lets a SIGKILL escalation land on an unrelated
        // process the OS recycled the pid to during the 5s grace window. Re-resolve
        // identity against the CURRENT tree snapshot instead: the pid must still be
        // reported, with the SAME startTimeMs. `diagnostics` is a forward ref for the
        // same reason getLiveOwners below is — the Terminator is constructed before the
        // DiagnosticsService whose deps embed it.
        treeStartTimeMs: (pid) =>
          (diagnostics?.latest()?.tree ?? []).find((p) => p.pid === pid)?.startTimeMs ?? null,
        // The fallback for when the tree above can't answer at all — an ancestor also
        // missing from the walk, not just this pid (see terminate.ts Terminator.shouldKill).
        // This is real process.kill(pid, 0), the same "does SOME process hold this pid"
        // check called out above: safe here specifically because it is only ever reached
        // once treeStartTimeMs has already ruled out a live-but-recycled process at pid.
        isAlive: (pid) => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        }
      })
    })
  })()

  diagnostics?.start()
  diagnostics?.onSnapshot((s) => broadcast(IPC.diagnosticsSample, s))

  const seededDir = seededPacksDir(app.getAppPath(), resourcesPath)
  const installedDir = ensurePacksDir(argusHome)
  const packRegistry = PackRegistry.load([seededDir, installedDir])

  // Resolve an argus-panel:// URL to its on-disk asset + the window's per-panel CSP.
  // The pack partition's protocol handler (registered in the factory) calls this — the
  // handler must live on the panel's partition session, not the default session.
  const servePanel = (url: string): { filePath: string; csp: string } | null => {
    // webPanel-only: externalApp windows have uiDir === null and are routed
    // elsewhere (Task 6); including them here would let a crafted
    // argus-panel://<extpack>/<extwin>/... request reach path.join(null, …).
    const decls = packRegistry.windowDecls().filter((w) => w.decl.kind === 'webPanel')
    const locs: PanelWindowLoc[] = decls.map((w) => ({
      packId: w.packId,
      windowId: w.decl.id,
      uiDir: w.uiDir as string,
      entry: w.decl.entry
    }))
    const filePath = resolvePanelAsset(locs, url)
    if (!filePath) return null
    const owner = decls.find((w) => url.startsWith(`argus-panel://${w.packId}/${w.decl.id}/`))
    return {
      filePath,
      csp: buildPanelCsp(owner ? owner.decl.network : [], {
        allowCaseFiles: owner?.decl.permissions.includes('readCaseFiles') ?? false
      })
    }
  }

  const panelWriteSink: import('./services/panels/bridge').PanelWriteSink = {
    sendToAgent: (caseSlug, sessionId, text) =>
      broadcast(IPC.panelsDraft, { caseSlug, sessionId, text }),
    emitFinding: (caseSlug, sessionId, input) =>
      agentService!.emitPanelFinding(caseSlug, sessionId, input),
    cite: (target, relPath, line) => broadcast(IPC.panelsCiteAdded, { ...target, relPath, line }),
    ingestEvidence: async (caseSlug, sessionId, input) => {
      caseWatch.suppress(caseSlug) // pre-write: the ingest lands inside the watched evidence dir
      const res = await agentService!.ingestPanelEvidence(caseSlug, sessionId, input)
      if (res.ok) broadcast(IPC.panelsEvidenceIngested, { caseSlug, evidenceId: res.evidenceId })
      return res
    },
    sendImageToAgent: async (caseSlug, sessionId, input) => {
      caseWatch.suppress(caseSlug) // pre-write: the ingest lands inside the watched evidence dir
      // Reuse the approval-gated PNG→screenshot ingest, then stage a composer draft that
      // points the agent at the saved file (the proven capture_panel evidence+Read route).
      const res = await agentService!.ingestPanelEvidence(caseSlug, sessionId, {
        source: { bytes: input.bytes },
        filename: input.filename
      })
      if (!res.ok) return res
      broadcast(IPC.panelsEvidenceIngested, { caseSlug, evidenceId: res.evidenceId })
      const caption = input.caption?.trim()
      const text =
        (caption ? `${caption}\n\n` : '') +
        fillPrompt(resolvePrompt('synthesized.panel-capture'), { relPath: res.relPath })
      broadcast(IPC.panelsDraft, { caseSlug, sessionId, text })
      return { ok: true, evidenceId: res.evidenceId }
    }
  }

  panelHost = new PanelHost({
    db,
    argusHome,
    factory: createElectronPanelFactory(() => mainWindow, servePanel, argusHome),
    onChange: () => broadcast(IPC.panelsChanged, undefined),
    writeSink: panelWriteSink
  })

  externalAppHost = new ExternalAppHost({
    spawner: createElectronProcessSpawner(),
    logDir: path.join(argusHome, 'logs', 'external-app'),
    onChange: () => broadcast(IPC.panelsChanged, undefined),
    processLabels: defaultProcessLabels
  })

  const packsState = new PacksStateStore(argusHome)
  /**
   * Pack ids written to disk since `packRegistry` was loaded, a few lines above. Every write path
   * (install, install-from-repo, uninstall, applied update) records here, and `listInstalledPacks`
   * turns it into the relaunch prompt. Process-scoped on purpose: a relaunch is exactly what makes
   * it empty again, so there is nothing to persist and nothing to clear.
   */
  const packsTouched = new Set<string>()
  const coreSkillsDir = resolveCoreSkillsDir(app.getAppPath(), resourcesPath)
  const skillSources = [
    ...packRegistry.skillsSources(),
    // Core-shipped skills seed AFTER packs: later-wins means a pack cannot
    // silently replace a core capability. The dev env override stays last.
    coreSkillsDir,
    ...(process.env.ARGUS_SKILLS_DIR ? [process.env.ARGUS_SKILLS_DIR] : [])
  ]
  // Later-wins is deliberate, but the loser disappears before resolveSkills can see it, so
  // two packs claiming one name would otherwise be indistinguishable from one never
  // shipping it. Report before seeding flattens the sources.
  for (const c of detectSkillCollisions(skillSources)) {
    console.warn(
      `[skills] name collision on "${c.name}": ${c.winner} wins; shadowed: ${c.shadowed.join(', ')}`
    )
  }
  seedSharedAssets(argusHome, {
    skills: skillSources,
    references: [
      ...packRegistry.referencesSources(),
      ...(process.env.ARGUS_REFERENCES_DIR ? [process.env.ARGUS_REFERENCES_DIR] : [])
    ]
  })

  // settingsService and binariesService are mutually dependent (settingsService.payload()
  // embeds binariesService.settingsRows(); binariesService reads settingsService.get().tools).
  // Break the cycle with a `let` closed over by the settings callback — it only runs at
  // payload() time, by which point binariesService has been assigned below.
  // eslint-disable-next-line prefer-const -- forward declaration; assigned once below, read only via closure
  let binariesService: BinariesService
  // Single evaluation of the prompt-surface dev gate; `is` is already imported at the top of
  // this file. Everything downstream reads this boolean, never the env directly.
  const devTools = devToolsEnabled({ isDev: is.dev, unlocked: readDevToolsUnlocked(argusHome) })
  const promptStore = new PromptStore({ devTools, argusHome })
  const resolvePrompt = promptStore.resolveFn()
  const promptCaptures = new PromptCaptureStore({ devTools, argusHome })

  // GUARD 2. A terminal-only session — run the app, reproduce something, read stdout — never
  // opens Settings, so the banner cannot reach it. This is the only guard that does. The message
  // text itself lives in bootWarnings.ts, which is unit-tested — this file cannot be, since
  // nothing here calls `registerIpc()` in a test.
  for (const w of overrideBootWarnings({
    ids: promptStore.activeOverrideIds(),
    loadError: promptStore.loadError
  }))
    console.warn(w)

  const settingsService = new SettingsService(argusHome, {
    resolvedTools: () => binariesService.settingsRows(),
    devTools
  })
  appSettings = settingsService

  // Usage-stats epoch: stamped once; anchors the memory-hygiene grace period (spec §2).
  ensureTrackingStarted(settingsService)

  // One-time upgrade: a `bypassPermissions` default set back when it was inert must not
  // silently go live now that it is paired with allowDangerouslySkipPermissions.
  migrateBypassDefault(settingsService)

  // One-time upgrade: fold the legacy single `general.defaultRepo` into the new
  // `general.defaultRepos` list.
  migrateDefaultRepoToList(settingsService)

  // One-time upgrade: split the legacy `general.similarPastCasesEnabled` (local cases only)
  // into the master `relatedSearchOnOpen` plus `relatedIncludeLocalCases`.
  migrateRelatedSearchSwitches(settingsService)

  // One-time upgrade: fold the flat `observability.langfuse` block into
  // `observability.providers.langfuse`.
  migrateObservabilityProvider(settingsService)

  // Capture declared user env BEFORE anything mutates process.env, then let the
  // service export resolved values / prepend pathDirs for spawned children.
  const capturedBinaryEnv = Object.fromEntries(
    packRegistry
      .binaryDecls()
      .filter(({ decl }) => decl.envVar)
      .map(({ decl }) => [decl.envVar as string, process.env[decl.envVar as string]])
  )
  binariesService = new BinariesService({
    registry: packRegistry,
    settingsTools: () => settingsService.get().tools,
    capturedEnv: capturedBinaryEnv
  })

  const codeGraph = new CodeGraphService({
    argusHome,
    pathOf: (id) => binariesService.pathOf(id),
    recompute: () => binariesService.recompute(),
    broadcast,
    processLabels: defaultProcessLabels
  })

  // 1d: pack-driven detection engine replaces the hardcoded detect.ts.
  const detection = createDetection(packRegistry)
  // 1d: extraction commands are resolved from pack detector declarations, not hardcoded ids.
  const extractors = createExtractors(packRegistry, binariesService)

  // — case-dir watcher hub (files explorer staleness hint) —
  const caseWatch = createCaseWatchHub(argusHome, (slug) => broadcast(IPC.filesChanged, slug))
  // every main-side evidence mutation announces itself here; the paired suppress()
  // keeps the watcher's staleness hint from re-lighting on our own writes
  const evidenceChangedB = (slug: string): void => {
    caseWatch.suppress(slug)
    broadcast(IPC.evidenceChanged, slug)
  }

  // The one ingest queue. Every path that registers evidence enqueues here, and this is
  // the only place FTS indexing and pack extraction run — off the ingest call's critical
  // path, one job at a time, with progress published to the renderer.
  //
  // Constructed before jiraService, onboardingService and the evidence IPC handlers,
  // because they all take it as a dependency.
  const ingestQueue: IngestQueue = new IngestQueue({
    db,
    argusHome,
    // Re-reads the row by id rather than closing over a record: by the time the queue
    // reaches this job the row may have been rewritten (or deleted) since it was enqueued.
    extract: async (evidenceId) => {
      const rec = getEvidenceRecord(db, evidenceId)
      if (!rec) return false
      // A derived row is extraction's OUTPUT, so it is never its input. Skipping it is
      // not just an optimisation: ingestDerived enqueues the row it writes, so a pack
      // declaring an extract command for the derived type would otherwise recurse
      // forever, each run producing one more derived file.
      if (rec.meta.derivedFrom !== undefined) return false
      const derived = await extractDerivedText(db, argusHome, ingestQueue, rec, extractors)
      return derived !== null
    },
    onItemProgress: (p) => broadcast(IPC.evidenceProgress, p),
    onQueueProgress: (p) => broadcast(IPC.evidenceQueueProgress, p),
    onEvidenceChanged: (slug) => evidenceChangedB(slug)
  })
  // A crash mid-index leaves rows stuck at 'pending'/'indexing' and silently unsearchable.
  const requeued = requeuePendingIndexes(db, argusHome, ingestQueue)
  if (requeued > 0) console.log(`[ingest] re-queued ${requeued} unfinished index(es) after restart`)

  // Fire-and-forget: the migration yields on a byte cadence, both between rows and within a
  // single huge one, and search reads both generations until it finishes, so nothing waits
  // on it. A quit mid-run loses no completed work — each CHUNK moves in one savepoint and
  // progress is the legacy table itself. It logs its own start/progress/completion (and the
  // one-time VACUUM that follows) to the console, same as the re-queue line above.
  void runEvidenceIndexMigration(db, { shouldStop: () => quitting }).catch((err) => {
    console.warn('[evidence-index] migration paused:', (err as Error).message)
  })

  const secretStore = new SecretStore(argusHome, safeStorage)

  const defectCorpus = new DefectCorpusService({
    sources: () => settingsService.get().defectCorpus.sources,
    token: (id) => secretStore.resolve(corpusTokenSecret(id)) ?? undefined
  })

  // — observability: provider adapters (all off by default; each needs its own required fields) —
  // The install id is created lazily (an unconfigured install costs no disk write at boot); it is
  // declared here so both the exporter factory and the attribution/export paths below share it.
  let installId: string | null = null
  let observabilityRows: { id: ObservabilityProviderId; label: string }[] = []
  let observabilityErrors: Partial<Record<ObservabilityProviderId, string>> = {}
  let observabilitySinks: Partial<Record<ObservabilityProviderId, ObservationSink>> = {}
  const buildExporter = (): void => {
    try {
      const s = settingsService.get()
      const anyEnabled = OBSERVABILITY_PROVIDER_IDS.some(
        (id) => (s.observability?.providers?.[id] as { enabled?: boolean } | undefined)?.enabled
      )
      if (anyEnabled) installId ??= readOrCreateInstanceId(argusHome)
      const built = buildObservationExporter(s, (n) => secretStore.resolve(n), {
        installId: installId ?? '',
        appVersion: app.getVersion()
      })
      observationExporter = built.exporter
      observabilityRows = built.rows
      observabilityErrors = built.errors
      observabilitySinks = built.sinks
    } catch (err) {
      // Never break boot or the settings subscriber over observability: run without export.
      console.error('[observability] exporter not built', err)
      observationExporter = null
      observabilityRows = []
      observabilityErrors = {}
      observabilitySinks = {}
    }
  }
  buildExporter()
  /** Shut the live exporter down and build a fresh one from current settings + secrets. Sinks read
   *  their config and secrets once, at construction, so every input change must come through here:
   *  the settings subscriber and the observability secret handlers both call it. */
  const rebuildExporter = (): void => {
    const old = observationExporter
    void old?.shutdown()
    buildExporter()
  }

  const connectorRegistry = new ConnectorRegistry(argusHome)
  // Late-bound: diagnostics was constructed above, before this registry existed.
  connectorCommandsRef = () => stdioConnectorCommands(connectorRegistry.get())
  const toolRiskStore = new ToolRiskStore(argusHome)
  const agentAccessStore = new AgentAccessStore(argusHome)
  const refSyncStore = new ReferenceSyncStore(argusHome)
  const connectorPresets = loadPresets(argusHome)

  // — editor window (asset editor in its own BrowserWindow) —
  // Constructed here (not in createWindow()) because argusHome is scoped to this function;
  // an app-lifetime singleton like panelHost/externalAppHost above, not paired 1:1 with
  // mainWindow's create/destroy cycle. See mainWindow.on('closed', ...) in createWindow().
  const editorWindowStore = new EditorWindowStore(argusHome)
  // Main owns the debounce, exactly as it does for `editor:draft-changed` (spec §4.2): the
  // renderer sends on every cursor move and never waits on a write. 1s rather than the draft
  // store's ~500ms — losing a cursor position is a smaller harm than losing text.
  //
  // Declared HERE, above the service, rather than beside its `EDITOR_IPC.tabsChanged` handler
  // further down: `EditorWindowService.open` has to settle this before it reads the set back, so
  // the service takes it as a dependency and it must exist by the time the service is built.
  let tabsTimer: NodeJS.Timeout | null = null
  let pendingTabs: PersistedTabs | null = null
  const flushPendingTabs = (): void => {
    if (tabsTimer) {
      clearTimeout(tabsTimer)
      tabsTimer = null
    }
    if (pendingTabs) {
      editorWindowStore.saveTabs(pendingTabs)
      pendingTabs = null
    }
  }
  // Published to the module-scope handle the main-window `closed` and `before-quit` paths use.
  flushTabs = flushPendingTabs
  editorWindowService = new EditorWindowService({
    createWindow: makeElectronEditorWindowFactory(
      join(__dirname, '../preload/index.js'),
      (w) => {
        if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
          w.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/editor.html`)
        } else {
          w.loadFile(join(__dirname, '../renderer/editor.html'))
        }
      },
      () => lastTheme,
      () => lastScale
    ),
    loadBounds: () => editorWindowStore.load(),
    saveBounds: (b) => editorWindowStore.save(b),
    loadTabs: () => editorWindowStore.loadTabs(),
    flushTabs: flushPendingTabs
  })
  draftStore = new DraftStore({ argusHome })
  draftStore.onSaved((rec) => {
    // Persist-before-adopt: this fires after the rename, and it is the only thing that makes
    // the editor show "Draft". Sent to the editor window only — no other window cares.
    editorWindowService?.handle()?.send(EDITOR_IPC.draftSaved, {
      kind: rec.kind,
      name: rec.name,
      ...(rec.file ? { file: rec.file } : {}),
      updatedAt: rec.updatedAt
    })
  })
  const mcpOauth = new McpOAuth(
    secretStore,
    (url) => shell.openExternal(url),
    undefined,
    // Reads mcp-servers.json (via connectorRegistry) fresh on every call, so an edit takes
    // effect on the next Authorize without a restart — see connectorClientConfig.ts for the
    // $secret-resolution and no-clientId behavior, and why it's extracted rather than inline.
    buildConnectorClientConfigResolver({ registry: connectorRegistry, secrets: secretStore })
  )
  const mcpService = new McpService({
    registry: connectorRegistry,
    secrets: secretStore,
    toolRisk: () => toolRiskStore.get(),
    oauth: mcpOauth,
    processLabels: defaultProcessLabels
  })

  // — Atlassian REST (UI-native; the agent uses Rovo MCP) —
  const atlassianCreds = (): AtlassianAuth =>
    resolveAtlassianCreds(connectorRegistry.get(), mcpOauth)
  // Rovo v2 path: one MCP session per AtlassianClient call / RCA post step (spec §3.3).
  const rovoSessions: RovoSessionFactory = (instanceId) => mcpService.session(instanceId)
  // The clone link-type list is passed as a GETTER, matching every other settings-reading
  // service in this file (settingsTools, defectCorpus.sources, agent): a snapshot here would
  // pin the list to whatever was on disk at boot and need a restart to take effect.
  const atlassian = new AtlassianClient(
    atlassianCreds,
    fetch,
    undefined,
    undefined,
    () => settingsService.get().jira.cloneLinkTypes,
    rovoSessions
  )
  const restErrors: Record<string, string> = {} // instanceId → last auth-error message

  // — reference sync (Wave 3 Part 3; UI-native REST + headless distillation) —
  // — headless one-shot runner shared by case distillation and reference sync —
  // Resolves its own provider from settings.distillProvider; deliberately NOT the active
  // chat instance (see the 2026-07-19 "model (auto)" failure).
  // Test seam (spec 2026-10-20 distill-testing): with ARGUS_HEADLESS_FAKE pointing at a fixture
  // dir AND dev tools on, BOTH headless runners below are replaced by canned-output fakes so
  // the distill pipeline can run with no model. Inert (and warns) otherwise.
  const fake = resolveFakeRunners({
    env: process.env,
    devTools,
    warn: (m) => console.warn(m),
    info: (m) => console.log(m)
  })
  const headlessRun =
    fake?.oneShot ??
    createHeadlessRunner({
      settings: () => settingsService.get(),
      argusHome,
      // Batch distillation/refSync prompts inline the full current skill/reference bodies and
      // ask the model to return complete files — far heavier than an interactive turn — so the
      // 180s driver default is too tight. Give background jobs a 10-minute budget.
      timeoutMs: 600_000
    })
  // — agentic headless runner for distillation v2's case distiller (Task 12). Same provider
  // resolution as `headlessRun` (settings.distillProvider), but threads MCP/tools/iterations
  // through to `runHeadlessAgent` and gets its own, much longer timeout — a tool-using run
  // that reads a whole case's transcripts is not comparable to a single batch prompt.
  const distillAgentRun =
    fake?.agent ??
    createHeadlessAgentRunner({
      settings: () => settingsService.get(),
      argusHome,
      timeoutMs: DISTILL_AGENT_TIMEOUT_MS // 30 min — quality-first backstop, tuned later from §8 data
    })
  // Forward ref: `hivemind` cannot be built until far below, but `refSync` (constructed here)
  // needs to tell it when a claimed reference is deleted, so a hive pin can be tombstoned. Same
  // forward-ref shape as `currency`/`withUpdateLock` above.
  let notifyHiveReferenceDeleted: ((file: string) => void) | null = null
  const refSync = new RefSyncService({
    argusHome,
    store: refSyncStore,
    reader: atlassian,
    run: headlessRun,
    resolvePrompt,
    onDeleted: (file) => notifyHiveReferenceDeleted?.(file)
  })
  /**
   * The one "references changed" signal.
   *
   * Regenerating INDEX.md is tied to the broadcast because the broadcast is the thing no writer
   * can forget — skip it and the Library list goes stale in front of the user. Regeneration used
   * to live in two of the seven writers, so a reference authored in the editor stayed absent from
   * the agent-facing router indefinitely. regenerateIndex is content-guarded, so calling it on a
   * path that changed nothing writes nothing.
   */
  const referencesChanged = (): void => {
    refSync.regenerateIndex()
    broadcast(IPC.refsyncChanged, refSync.payload())
  }
  refSyncStore.subscribe(() => referencesChanged())
  // Heal the router once at boot, after seedSharedAssets has laid down pack references.
  // Existing installs carry an INDEX.md last written by whenever their final Confluence sync
  // apply ran — on this machine, five days and one hand-authored reference out of date — and
  // without this it stays wrong until something happens to mutate a reference. No broadcast:
  // no window exists yet, and regenerateIndex writes nothing when the content already matches.
  refSync.regenerateIndex()

  // — case-close distillation (part 3a): mirrors the resolveSkills(...) call used by
  // skillsPayload() below, filtered to enabled and mapped to the {name, description, content}
  // shape the distiller's prompt expects. `content` is the tier-winning SKILL.md verbatim —
  // the same file currentContent() diffs a skill-edit against — so the distiller can return
  // the whole file with its change merged in (a skill-edit's content is the complete file).
  // One resolution feeds both the skills index and the inventory's tier map at enqueue time.
  const resolvedSkillsForDistill = (): ReturnType<typeof resolveSkills> =>
    resolveSkills(argusHome, agentAccessStore.get())
  const skillsIndexForDistill = (
    resolved: ReturnType<typeof resolveSkills> = resolvedSkillsForDistill()
  ): { name: string; description: string; content: string }[] =>
    resolved
      .filter((s) => s.enabled)
      .map((s) => {
        let content = ''
        try {
          content = fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8')
        } catch {
          /* a skill dir with no readable SKILL.md can't be edited; leave content empty */
        }
        return { name: s.name, description: s.description, content }
      })
  const editorCorpus = new EditorCorpusService({
    argusHome,
    listSkills: () =>
      resolveSkills(argusHome, agentAccessStore.get()).map((s) => ({
        name: s.name,
        dir: s.dir,
        description: s.description,
        tier: s.tier
      }))
  })
  // Vendor-neutral attribution emission (spec §4.9): verdict rows → `asset.contribution` scores
  // on the case's latest session trace. Resolved lazily so an install with no enabled provider
  // pays no disk write at boot; never throws — it is called from the queue, the reject IPC and a tool handler.
  function emitAttributions(rows: AttributionRow[]): void {
    if (!observationExporter || rows.length === 0) return
    try {
      installId ??= readOrCreateInstanceId(argusHome)
      const appVersion = app.getVersion()
      const bySlug = new Map<string, AttributionRow[]>()
      for (const r of rows) bySlug.set(r.caseSlug, [...(bySlug.get(r.caseSlug) ?? []), r])
      for (const [slug, group] of bySlug) {
        const sessionId = lastSessionIdForCase(db, slug)
        if (sessionId === null) {
          console.debug(`[attribution] no session for case ${slug}; not emitting`)
          continue
        }
        observationExporter.scoreAttributions(
          sessionId,
          group.map((r) => toAttributionEvent(r, { installId: installId!, appVersion }))
        )
      }
    } catch (err) {
      console.error('[attribution] emission failed', err)
    }
  }
  /** The case slug a finding row belongs to (FindingRow carries caseId only). */
  function caseSlugById(caseId: number): string | undefined {
    return (
      db.prepare(`SELECT slug FROM cases WHERE id = ?`).get(caseId) as { slug: string } | undefined
    )?.slug
  }
  function onFindingReviewed(row: FindingRow): void {
    observationExporter?.scoreFinding(row, { caseSlug: caseSlugById(row.caseId) })
  }
  // Human reviews the agent has not been told about yet; each session drains its own mode's
  // share into its next driver send (spec 2026-10-26 §5.3).
  const reviewDelta = new ReviewDeltaQueue()
  // Reused by the queue dep and the distill telemetry: the distill provider's model, per call
  // (it can change between jobs).
  const judgeModel = (): string => {
    const r = resolveDistillProvider(settingsService.get())
    return r.ok ? (r.model ?? 'default') : 'unconfigured'
  }
  // One trace per finished distill job (spec 2026-10-24 distillation-health). Resolved lazily
  // like emitAttributions; never throws — it is called from the queue's terminal transition.
  function emitDistillJob(row: JobDbRow): void {
    if (!observationExporter) return
    try {
      installId ??= readOrCreateInstanceId(argusHome)
      observationExporter.traceDistillJob(
        jobIntents(row, {
          installId,
          appVersion: app.getVersion(),
          judgeModel,
          captureContent: observationExporter.opts.captureContent
        })
      )
    } catch (err) {
      console.error('[distill] telemetry emission failed', err)
    }
  }
  // Proposal decisions as `proposal.outcome` scores. Attachment: a `job:`-stamped proposal whose
  // row still exists FOR THE SAME CASE -> that job's trace; otherwise the case's latest session;
  // none -> dropped. The job seed is per attempt (`distillJobSeed(id, finished_at)`), derived
  // here from the row exactly as `jobIntents` derives it: a proposal only ever belongs to the
  // row's latest attempt (a failed run stages nothing and a done job cannot be retried).
  // Never throws — it is called from the proposal IPC handlers after the archive has landed.
  function emitProposalOutcome(
    p: ProposalRecord,
    decision: 'accept' | 'reject',
    opts: { edited?: boolean; reason?: RejectReason }
  ): void {
    if (!observationExporter) return
    try {
      installId ??= readOrCreateInstanceId(argusHome)
      const jobId = p.jobId != null ? Number(p.jobId) : NaN
      const jobRow = Number.isInteger(jobId)
        ? (db.prepare(`SELECT finished_at, case_slug FROM distill_jobs WHERE id = ?`).get(jobId) as
            { finished_at: string | null; case_slug: string } | undefined)
        : undefined
      // A row with this id for ANOTHER case (DB recreated while the proposals dir survived) is
      // not the producing job: fall back to the session path rather than score an unrelated trace.
      const jobExists = jobRow !== undefined && jobRow.case_slug === p.caseSlug
      let seed: string
      if (jobExists) seed = distillJobSeed(jobId, jobRow.finished_at)
      else {
        const sessionId = lastSessionIdForCase(db, p.caseSlug)
        if (sessionId === null) {
          console.debug(`[proposals] no job or session for ${p.file}; outcome not emitted`)
          return
        }
        seed = seedFor(installId, sessionId)
      }
      const note = opts.reason?.note
        ?.split(/\r\n|\r|\n/)
        .find((l) => l.trim())
        ?.trim()
        .slice(0, 200)
      observationExporter.scoreProposal(
        proposalScoreIntent(
          {
            file: p.file,
            date: p.date,
            type: p.type,
            target: p.target,
            caseSlug: p.caseSlug,
            jobId: jobExists ? jobId : null,
            outcome: proposalOutcomeOf(opts.edited === true, opts.reason, decision),
            ...(opts.reason ? { rejectReason: opts.reason.tag } : {}),
            ...(note ? { rejectNote: note } : {})
          },
          seed,
          { installId, appVersion: app.getVersion() }
        )
      )
    } catch (err) {
      console.error('[proposals] outcome emission failed', err)
    }
  }
  const distillQueue = new DistillQueue({
    db,
    assembleInput: (slug, opts) => {
      const resolved = resolvedSkillsForDistill()
      return assembleDistillInput(db, argusHome, slug, skillsIndexForDistill(resolved), {
        operatorGuidance: settingsService.get().distill.guidance,
        ...(opts?.ignorePriorProposals ? { ignorePriorProposals: true } : {}),
        ...(opts?.attribution !== undefined ? { attribution: opts.attribution } : {}),
        skillTiers: new Map(resolved.map((s) => [s.name, s.tier]))
      })
    },
    // Read `settings.distill.pipeline` per CALL, not once at construction: the queue is built at
    // boot and lives for the process lifetime, so capturing the flag here would make the setting
    // require a restart. The pipeline needs BOTH runners — `distillAgentRun` for the tool-using
    // dossier stage, `headlessRun` for the one-shot stages.
    distill: (input, signal, onProgress) =>
      settingsService.get().distill.pipeline === 'v3'
        ? runCaseDistillPipeline(
            input,
            { agent: distillAgentRun, oneShot: headlessRun },
            resolvePrompt,
            signal,
            { onProgress }
          )
        : runCaseDistillAgent(input, distillAgentRun, resolvePrompt, signal, onProgress),
    stage: (slug, jobId, output) => stageDistillOutput(db, argusHome, slug, jobId, output),
    broadcast: (p) => broadcast(IPC.distillChanged, p),
    broadcastProgress: (p) => broadcast(IPC.distillProgress, p),
    // Same flag, same per-call read: a v3 job must be stamped with the v3 hash (which covers all
    // four stage prompts) or every eval/replay read would attribute it to the v2 prompt version.
    promptHash: () =>
      settingsService.get().distill.pipeline === 'v3'
        ? caseDistillPipelineHash(resolvePrompt)
        : caseDistillPromptHash(resolvePrompt),
    pipelineId: () => settingsService.get().distill.pipeline,
    argusHome,
    listArchivedProposalsFn: () => listArchivedProposals(argusHome),
    // The digest LLM step is one batch prompt, not a tool-using agent run — Task 10's one-shot
    // runner (same one refSync uses), deliberately NOT `distillAgentRun` above.
    runOneShot: headlessRun,
    // The escape-hatch job (spec §4.5): lite dossier on the agentic runner, attribution stage on
    // the one-shot runner — the same two runners the v3 pipeline uses.
    attributeOnly: (input, signal, onProgress) =>
      runAttributionOnly(
        input,
        { agent: distillAgentRun, oneShot: headlessRun },
        resolvePrompt,
        signal,
        { onProgress }
      ),
    // Read per write: the distill provider/model can change between jobs.
    judgeModel,
    onAttributions: emitAttributions,
    onJobFinished: emitDistillJob
  })
  distillQueue.recoverOnBoot()
  const onCaseClosed = (rec: CaseRecord, opts: CloseOptions): void => {
    // Spec 2026-10-26 §5.3: unsent review notes are dropped when the case closes.
    reviewDelta.clear(rec.id)
    try {
      // The four-row checkbox table lives in routeCaseClose (queue.ts). The case branch goes
      // through reconcileAndEnqueue: an in-flight job for this case (started while it was open)
      // must be cancelled before the close-time snapshot is enqueued, or both jobs run and the
      // newest one shadows the older, still-running one from every renderer read — see
      // reconcileAndEnqueue's doc comment in queue.ts.
      // An unchosen attribution (the agent's update_case_status close, or any caller that
      // never showed the checkbox) resolves to the setting's default HERE, at the one hook
      // every close path reaches — never a hard-coded `true` upstream.
      routeCaseClose(
        {
          distill: opts.distill,
          attribution: opts.attribution ?? settingsService.get().distill.attribution.default
        },
        {
          enqueueCase: (slug, o) => reconcileAndEnqueue(distillQueue, slug, o),
          enqueueAttribution: (slug) => distillQueue.enqueueAttribution(slug)
        },
        rec.slug
      )
    } catch (err) {
      console.error('[distill] enqueue failed', err)
    }
  }

  // — case RCA reports (part 3a-N): same headless runner as distillation, own job table —
  const rcaJobs = new RcaJobs({
    db,
    argusHome,
    assembleInput: (slug, prior) => assembleRcaInput(db, argusHome, slug, prior),
    run: headlessRun,
    resolvePrompt,
    broadcast: (p) => broadcast(IPC.rcaChanged, p),
    promptHash: () => caseRcaPromptHash(resolvePrompt, settingsService.get().rca.template),
    settings: () => settingsService.get()
  })
  rcaJobs.recoverOnBoot()

  const connectorsPayload = (): ConnectorsPayload => ({
    connectors: connectorRegistry.get(),
    runtime: mcpService.runtimeStates(),
    oauth: Object.fromEntries(
      Object.keys(connectorRegistry.get()).map((id) => [id, mcpOauth.status(id)])
    ),
    rest: { ...restErrors },
    loadError: connectorRegistry.loadError(),
    secretsAvailable: secretStore.available(),
    secretsLoadError: secretStore.loadError(),
    presets: connectorPresets
  })

  connectorRegistry.subscribe(() => broadcast(IPC.connectorsChanged, connectorsPayload()))

  const memoryTopicsPayload = (): MemoryTopicsPayload => {
    const access = agentAccessStore.get()
    const indexLines = readIndex(argusHome)
      .split('\n')
      .filter((l) => l.trim()).length
    return {
      topics: listTopics(argusHome).map((t) => ({ ...t, enabled: topicEnabled(access, t.name) })),
      indexLines,
      capLines: MEMORY_INDEX_MAX_LINES,
      capBytes: MEMORY_TOPIC_MAX_BYTES
    }
  }

  agentAccessStore.subscribe(() => broadcast(IPC.accessChanged, agentAccessStore.payload()))

  // shared with the agent:auth-status handler below (see AuthCache's docblock for the
  // invalidation contract)
  const authCache = new AuthCache(
    async () => {
      const settings = settingsService.get()
      const { driver, unknownSlug } = resolveDriver(settings.agent)
      // Unknown driver slug (e.g. a provider instance naming a not-yet-registered driver
      // kind): report the mismatch directly instead of silently probing the Claude
      // fallback, which would misreport an unrelated account as this instance's status.
      if (unknownSlug) {
        return { ok: false, verified: false, detail: `Unknown agent driver: ${unknownSlug}` }
      }
      const result = await driver.probeAuth({
        timeoutMs: settings.agent.probeTimeoutMs,
        cliPath: activeInstanceConfig(settings).cliPath
      })
      // A probe alone never proves credentials work (see driver.ts's ProbeAuthResult
      // docblock) — verified is always false here; AuthCache promotes it once a real
      // turn succeeds. `fixHint` rides along so every consumer (settings card, onboarding
      // step, health row) renders the ACTIVE driver's remediation rather than Claude's.
      return { ...result, verified: false, fixHint: driver.authFixHint }
    },
    (event) => {
      // Credentials that failed and now work may be a different account, entitled to different
      // models; the cached catalog was read under the old ones. Drop it and tell the renderer to
      // refetch. Not on every change: a session's first verified turn would otherwise respawn the
      // CLI for a catalog nothing has invalidated.
      if (event === 'recovered') {
        clearCatalogCache()
        broadcast(IPC.modelsChanged, undefined)
      }
      broadcast(IPC.agentAuthChanged, undefined)
    }
  )

  // Fired whenever the provider-status list changes, so the settings page re-reads without
  // waiting for its own poll. Shared between ProviderStatusService (after a probe lands) and
  // modeRefusals (after a NEW refusal is recorded) — same channel, same payload, so there's
  // no second notion of "providers changed" to keep in sync.
  const notifyProvidersChanged = (): void => broadcast(IPC.providersChanged, undefined)

  // Per-instance record of permission modes the CLI has refused to adopt this app session
  // (e.g. an org policy blocking bypassPermissions, so the CLI silently falls back to
  // `default`). In-memory only, never persisted — a policy can change between launches, and
  // a stale disable surviving a restart is worse than one that clears and gets re-observed.
  // Recorded from the interactive agent event sink below; read here so the settings page can
  // show it per instance. Only cleared by the user-initiated IPC.providerRefresh handler
  // below — never by a periodic or settings-triggered refreshAll(), which would make a still-
  // true refusal evaporate on a timer.
  const modeRefusals = new ModeRefusalRegistry({ notify: notifyProvidersChanged })

  // Per-instance provider status for the settings page (every enabled provider at once),
  // as opposed to authCache's single default-provider verdict.
  const latestNpmVersion = createNpmVersionLookup()
  providerStatusService = new ProviderStatusService({
    settings: () => settingsService.get().agent,
    driverFor: (instanceId) =>
      resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
    notify: notifyProvidersChanged,
    latestVersion: async (driverKind) => {
      const pkg = getDriverByKind(driverKind).npmPackage
      return pkg ? latestNpmVersion(pkg) : null
    },
    modeRefusals
  })
  providerStatusService.start()

  settingsService.subscribe(() => {
    binariesService.recompute()
    authCache.invalidate()
    // Editing a provider's config (CLI path, credentials) invalidates its probe too.
    providerStatusService?.onSettingsChanged()
    rebuildExporter()
    broadcast(IPC.settingsChanged, settingsService.payload())
  })

  // — wave 0 handlers unchanged —
  ipcMain.handle(IPC.casesCreate, async (_e, input: NewCaseInput) => {
    const rec = createCase(db, argusHome, input, resolvePrompt)
    await autoLinkDefaultRepo(db, argusHome, rec.slug, settingsService.get().general.defaultRepos)
    return rec
  })
  const sampleAssetsDir = resolveSampleAssetsDir(app.getAppPath(), resourcesPath)
  const onboardingService = new OnboardingService({
    db,
    argusHome,
    detection,
    queue: ingestQueue,
    sampleAssetsDir,
    listCaseSlugs: () => listCases(db).map((c) => c.slug),
    resolvePrompt
  })
  ipcMain.handle(IPC.onboardingSeedSample, () => onboardingService.seedSampleCase())
  ipcMain.handle(IPC.casesList, () => listCases(db))
  ipcMain.handle(
    IPC.casesSetStatus,
    (
      _e,
      slug: string,
      status: CaseStatus,
      resolution: CaseResolution | null,
      distill = true,
      attribution?: boolean
    ) =>
      setCaseStatus(db, argusHome, slug, status, resolution, onCaseClosed, {
        distill,
        // Not runtime-validated by the IPC layer: anything but a boolean means "not chosen",
        // and onCaseClosed resolves it from distill.attribution.default.
        attribution: typeof attribution === 'boolean' ? attribution : undefined
      })
  )
  ipcMain.handle(IPC.evidenceIngest, async (_e, caseSlug: string, absPaths: string[]) => {
    caseWatch.suppress(caseSlug) // pre-write: our own copies must not light the staleness dot
    // A drop carries only a case slug, not a session — file it into the case's own mode.
    const kase = getCase(db, caseSlug)
    if (!kase) throw new Error(`Unknown case: ${caseSlug}`)
    // Sequential, not Promise.all: collisionFreeName probes the destination directory, so two
    // concurrent copies of same-named files could pick the same free name.
    const records: EvidenceRecord[] = []
    // The suppression window is 1500ms and the watcher debounce 300ms. While the copy
    // was synchronous the blocked event loop could not deliver a watcher event at all,
    // so one window plus a trailing re-arm covered the whole drop. copyAndHash yields,
    // so the window can now expire mid-drop and the debounce fire on the user's own
    // writes. Re-arm per file AND on a timer, because the file this project exists for
    // is a single multi-GB one whose copy alone outlives any fixed window.
    const rearm = setInterval(() => caseWatch.suppress(caseSlug), 1000)
    try {
      for (const p of absPaths) {
        caseWatch.suppress(caseSlug)
        records.push(
          await ingestArtifact(
            db,
            argusHome,
            detection,
            ingestQueue,
            caseSlug,
            p,
            'upload',
            {},
            kase.activeMode
          )
        )
      }
    } finally {
      clearInterval(rearm)
      // final re-arm: the last file's sidecar writes land after its copy returns
      caseWatch.suppress(caseSlug)
    }
    // indexing + derived text are the queue's job now; progress reaches the renderer via the
    // ingest queue's own onItemProgress/onQueueProgress broadcasts (IPC.evidenceProgress /
    // IPC.evidenceQueueProgress), not through this handler
    return records
  })
  ipcMain.handle(
    IPC.evidenceIngestContent,
    (_e, caseSlug: string, fileName: string, bytes: Uint8Array) => {
      assertSlug(caseSlug)
      caseWatch.suppress(caseSlug) // our own write must not light the staleness dot
      // A paste carries only a case slug, not a session — file it into the case's own mode.
      const kase = getCase(db, caseSlug)
      if (!kase) throw new Error(`Unknown case: ${caseSlug}`)
      const { record, deduped } = ingestBytes(
        db,
        argusHome,
        detection,
        ingestQueue,
        caseSlug,
        path.basename(fileName), // defence in depth: no traversal out of the mode's directory
        Buffer.from(bytes),
        'paste',
        {},
        kase.activeMode
      )
      // indexing + derived text are the queue's job now (a dedupe hit enqueues nothing)
      // no re-arm suppress() here: evidenceChangedB() below already suppresses
      // internally, and suppress() is monotonic — a second call here is a no-op
      evidenceChangedB(caseSlug)
      return { record, deduped }
    }
  )
  ipcMain.handle(IPC.evidenceList, (_e, caseSlug: string, scope?: EvidenceScope) => {
    if (scope !== undefined && scope !== 'investigation' && scope !== 'review' && scope !== 'all')
      throw new Error(`Invalid evidence scope: ${JSON.stringify(scope)}`)
    // start the staleness watcher on first listing; unknown slugs stay unwatched
    if (getCase(db, caseSlug)) caseWatch.watch(caseSlug)
    return listEvidence(db, caseSlug, scope)
  })
  ipcMain.handle(IPC.evidenceRead, (_e, evidenceId: number, focusLine?: number) =>
    readEvidenceText(db, argusHome, evidenceId, focusLine)
  )
  ipcMain.handle(
    IPC.evidenceReadSnippet,
    (_e, caseSlug: string, relPath: string, line: number, end?: number) => {
      assertSlug(caseSlug)
      return readEvidenceSnippet(db, argusHome, caseSlug, relPath, line, end ?? line)
    }
  )
  const textdocHub = new TextDocSearchHub(
    db,
    argusHome,
    (payload) => broadcast(IPC.textdocSearchHits, payload),
    (p) => broadcast(IPC.textdocIndexProgress, p)
  )
  ipcMain.handle(IPC.textdocOpen, (_e, source: TextDocSource) =>
    openTextDoc(db, argusHome, source, (key, fraction) =>
      broadcast(IPC.textdocIndexProgress, { key, fraction })
    )
  )
  ipcMain.handle(IPC.textdocLines, (_e, source: TextDocSource, from: number, to: number) =>
    readTextDocLines(db, argusHome, source, from, to)
  )
  ipcMain.handle(
    IPC.textdocSearch,
    (_e, searchId: string, source: TextDocSource, query: string, opts: TextDocSearchOpts) =>
      void textdocHub.start(searchId, source, query, opts)
  )
  ipcMain.handle(IPC.textdocCancelSearch, (_e, searchId: string) => textdocHub.cancel(searchId))
  ipcMain.handle(IPC.evidenceDelete, (_e, caseSlug: string, evidenceId: number) => {
    assertSlug(caseSlug)
    if (!Number.isInteger(evidenceId)) throw new Error(`Invalid evidence id: ${evidenceId}`)
    const r = deleteEvidence(db, argusHome, ingestQueue, caseSlug, evidenceId)
    evidenceChangedB(caseSlug)
    return r
  })
  ipcMain.handle(IPC.evidenceScan, (_e, caseSlug: string, mode?: ModeId) => {
    assertSlug(caseSlug)
    if (mode !== undefined && mode !== 'investigation' && mode !== 'review')
      throw new Error(`Invalid mode: ${JSON.stringify(mode)}`)
    caseWatch.suppress(caseSlug, 5000) // hashing a large folder outlives the default window
    return scanEvidence(
      db,
      argusHome,
      detection,
      { evidenceChanged: evidenceChangedB, queue: ingestQueue },
      caseSlug,
      mode
    )
  })
  ipcMain.handle(IPC.searchQuery, (_e, q: string, filters?: SearchFilters): UnifiedSearchResult => {
    const f = filters ?? {}
    const sources = f.sources ?? ['evidence']
    const hits: UnifiedHit[] = []
    // pendingIndexCount only ever comes from the evidence backend — chat/summary search
    // have no background index — so it stays 0 when 'evidence' wasn't asked for.
    let pendingIndexCount = 0
    if (sources.includes('evidence')) {
      const evidence = searchEvidenceWithStatus(db, argusHome, q, f)
      hits.push(...evidence.hits.map((h) => ({ kind: 'evidence' as const, ...h })))
      pendingIndexCount = evidence.pendingIndexCount
    }
    if (sources.includes('chat')) hits.push(...searchAllMessages(db, q, f.caseSlug))
    if (sources.includes('summaries'))
      hits.push(
        ...searchCaseSummaries(db, q, { limit: 5 }).map((h) => ({ kind: 'summary' as const, ...h }))
      )
    return { hits, pendingIndexCount }
  })
  ipcMain.handle(IPC.chatSearch, (_e, caseSlug: string, q: string) =>
    searchMessages(db, caseSlug, q)
  )
  // 1d: renderer artifact type/analyze-skill metadata sourced from pack detectors + generics.
  ipcMain.handle(IPC.packsArtifactMeta, () => detection.artifactMeta())
  // 1e: reference-sync routing seeds sourced from pack manifests.
  ipcMain.handle(IPC.packsReferenceRouting, () => packRegistry.referenceRouting())

  // — packs (install/uninstall/list; 2c) —
  // Checked only when the Packs page asks, never on boot: a fan-out to every vendor origin at
  // startup is exactly the traffic a locked-down environment notices.
  const packUpdates = new PackUpdatesService({
    argusHome,
    state: packsState,
    http: nodeHttpClient,
    gh: nodeGhClient
  })
  let packUpdateStatuses: Record<string, UpdateStatus> = {}
  ipcMain.handle(IPC.packsList, () =>
    listInstalledPacks({
      state: packsState,
      registry: packRegistry,
      binaries: binariesService,
      updates: packUpdateStatuses,
      touched: packsTouched
    })
  )
  ipcMain.handle(IPC.packsPickBundle, async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Argus pack bundle', extensions: ['zip'] }]
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.packsInspect, (_e, source: string) =>
    inspectBundleSource(source, { installed: packsState.list() })
  )
  // `packsPlanBundle`/`packsApplyPlan` are registered by `registerPacksPlanIpc` rather than inline:
  // `handle` is injected there so the apply handler's capture-and-clear race fix (see planIpc.ts)
  // is directly testable without importing `electron`.
  const planStager = registerPacksPlanIpc(
    (channel, fn) => ipcMain.handle(channel, (e, ...args) => fn(e, ...args)),
    {
      resolver: makeCandidateResolver({ http: nodeHttpClient, gh: nodeGhClient }),
      download: (candidate, destPath) =>
        downloadCandidate(candidate, destPath, nodeGhClient, nodeHttpClient),
      gh: nodeGhClient,
      packsState,
      argusHome,
      tempRoot: app.getPath('temp'),
      onApplied: (res) => {
        for (const p of res.installed) packsTouched.add(p.id)
        if (res.installed.length > 0) {
          broadcast(IPC.packsChanged, undefined)
          referencesChanged()
        }
      }
    }
  )
  ipcMain.handle(
    IPC.packsInspectRepo,
    async (
      _e,
      ref: string
    ): Promise<{ ok: true; packs: RepoPackRow[] } | { ok: false; error: string }> => {
      const parsed = parseGhRef(ref)
      if (!parsed) return { ok: false, error: 'Enter a repository as owner/repo.' }
      try {
        return { ok: true, packs: await listRepoPacks({ gh: nodeGhClient }, parsed) }
      } catch (err) {
        // GhError already carries a user-facing sentence (missing gh, signed out, 404). A
        // ZodError's #message is a multi-line JSON blob — fine for a log, not a settings alert —
        // so pull out the first issue's message the same way packUpdates.ts's findFeedUpdate does.
        const message =
          err instanceof ZodError
            ? (err.issues[0]?.message ?? 'repository response did not match the expected shape')
            : (err as Error).message
        return { ok: false, error: message }
      }
    }
  )
  ipcMain.handle(IPC.packsInstall, async (_e, source: string) => {
    const res = await installPack(source, { argusHome, state: packsState })
    if (res.ok) {
      packsTouched.add(res.id)
      // `Candidate.key` for a pack is the bare pack id (see packsAdapter.ts's `key: id`) — this is
      // the one path the app itself tells a user with an `origin-pin` hold to take ("download it
      // from your vendor and use Install from file"), so without this the badge, the Sources nav
      // dot and the reason line would all stay for up to 6h after they followed that exact
      // guidance (Important 3, whole-branch review).
      forgetHooks.packInstalled(res.id)
      broadcast(IPC.packsChanged, undefined)
      referencesChanged()
    }
    return res
  })
  ipcMain.handle(IPC.packsUninstall, (_e, id: string) => {
    const res = uninstallPack(id, { argusHome, state: packsState, coreSkillsDir })
    if (res.ok) {
      packsTouched.add(id)
      // Uninstalling a held-back pack must clear its hold too — otherwise the badge keeps
      // counting an item with no row anywhere left to render its reason (Important 3).
      forgetHooks.packUninstalled(id)
      broadcast(IPC.packsChanged, undefined)
      referencesChanged()
    }
    return res
  })
  ipcMain.handle(IPC.packsRelaunch, () => {
    app.relaunch()
    app.quit()
  })
  ipcMain.handle(IPC.packsCheckUpdates, async () => {
    packUpdateStatuses = await packUpdates.checkAll()
    broadcast(IPC.packsChanged, undefined)
    return packUpdateStatuses
  })
  // Forward ref: the currency service cannot be built until `hivemind` exists (far below), but
  // the manual pack/hive update handlers registered above it must share its apply lock. Same
  // forward-ref shape as `agentService`/`diagnostics` elsewhere in this file.
  let currency: CurrencyService | null = null
  // Same forward-ref shape as `currency` itself: this closure only reads `currency` when a
  // handler actually fires, by which point the assignment far below has already run.
  const forgetHooks = createForgetHooks({ forget: (key) => currency?.forget(key) })
  /**
   * Run a manual PACK or HIVE update behind the auto-updater's lock, so an auto-apply and a
   * manual one can never interleave and race on the same install paths.
   *
   * Deliberately NOT wrapped around the manual CORE path (`registerUpdateIpc`, below): a core
   * download/install writes only into electron-updater's own cache, never a path `applyPending`
   * touches, so it has nothing to race with and no reason to wait on this lock.
   */
  const withUpdateLock = <T>(fn: () => Promise<T>): Promise<T> =>
    currency ? currency.withApplyLock(fn) : fn()
  ipcMain.handle(IPC.packsApplyUpdate, async (_e, id: string): Promise<ApplyUpdateOutcome> =>
    withUpdateLock(async () => {
      // The manual Update button has a user to approve a plan, so an update needing a new
      // dependency stages one instead of being refused. `plan` stays null on every other path,
      // which is what keeps this handler's answer a plain status.
      let plan: PlanResult | null = null
      const status = await packUpdates.apply(id, {
        planUnsatisfied: async (root) => {
          plan = await planStager.stageFromBundle(root)
          return plan
        }
      })
      // 'ready' is the only phase that got as far as installPack — see packUpdates.apply.
      if (status.phase === 'ready') {
        packsTouched.add(id)
        // `this.blocked` is otherwise rewritten only by a survey, which this manual path never
        // triggers — without this, a hold the user just resolved by hand (e.g. Update after an
        // origin-pin refusal) keeps reading as held back until the next scheduled survey, up to
        // 6h later (Finding 2, whole-branch review).
        forgetHooks.packUpdated(id)
      }
      packUpdateStatuses = { ...packUpdateStatuses, [id]: status }
      broadcast(IPC.packsChanged, undefined)
      return plan ? { planned: true, plan } : { planned: false, status }
    })
  )

  // — app auto-update (notify first; spec §3) —
  // The backend is only constructed when packaged: electron-updater reads app metadata that
  // does not exist in an unpackaged build, and the service reports `unsupported` there anyway.
  const coreUpdater = new CoreUpdaterService({
    backend: app.isPackaged ? createElectronUpdaterBackend(autoUpdater) : noopBackend,
    currentVersion: app.getVersion(),
    supported: app.isPackaged,
    channel: settingsService.get().updates.channel
  })
  // Disposer intentionally discarded: this registration lives for the process lifetime and
  // there is nothing that ever tears it down.
  registerUpdateIpc({
    handle: (channel, fn) => ipcMain.handle(channel, () => fn()),
    broadcast,
    service: coreUpdater
  })
  // The toggle writes a setting; the service is what actually holds a channel. A second
  // subscriber rather than a branch inside the one at the top of this function: that one runs
  // long before `coreUpdater` exists. Re-checks immediately so flipping the toggle produces a
  // visible answer instead of silence until the user asks again.
  settingsService.subscribe(() => {
    const want = settingsService.get().updates.channel
    if (want === coreUpdater.payload().channel) return
    // A switch is refused while bytes are staged (and in an unpackaged build). Checking the
    // outcome rather than assuming it keeps a refusal from triggering a pointless check.
    if (coreUpdater.setChannel(want).channel !== want) return
    void coreUpdater.check({ manual: true })
  })
  // Deferred past window creation so it does not contend with startup, and silent on failure —
  // an offline user must not meet a failure banner on every launch.
  setTimeout(() => void coreUpdater.check({ manual: false }), 5_000).unref()

  // — panels (webPanel host; 3a-2) —
  const panelWindow = (
    packId: string,
    windowId: string
  ): ReturnType<typeof packRegistry.windowDecls>[number] | null =>
    packRegistry.windowDecls().find((w) => w.packId === packId && w.decl.id === windowId) ?? null

  // Shared by the panelsOpen IPC handler and the agent's open_panel native tool (3b-2).
  const openPanelFor = (
    caseSlug: string,
    sessionId: number,
    packId: string,
    windowId: string,
    evidenceId?: number
  ): { ok: boolean; reason?: string; panel?: unknown } => {
    const w = panelWindow(packId, windowId)
    if (!w) return { ok: false, reason: `unknown panel: ${packId}/${windowId}` }
    if (w.decl.kind === 'externalApp') {
      const info = externalAppHost!.open({
        caseSlug,
        packId,
        windowId,
        title: w.decl.title,
        entry: path.join(w.packDir, ...w.decl.entry.split('/')),
        cwd: w.packDir,
        runtime: w.decl.runtime
      })
      broadcast(IPC.panelsChanged, undefined)
      return { ok: true, panel: info }
    }
    const info = panelHost!.open({
      caseSlug,
      packId,
      windowId,
      title: w.decl.title,
      entry: w.decl.entry,
      uiDir: w.uiDir as string,
      network: w.decl.network,
      permissions: w.decl.permissions as PanelPermission[],
      focus: evidenceId != null ? { evidenceId } : undefined,
      sessionId
    })
    broadcast(IPC.panelsChanged, undefined)
    // Agent-initiated opens (the only caller of this webPanel branch) don't run the
    // renderer-side setActiveTab that user opens do, so tell the renderer to select it —
    // otherwise the native view shows but the tab strip stays on Chat (desynced).
    broadcast(IPC.panelsActivate, { caseSlug, packId, windowId })
    return { ok: true, panel: info }
  }

  // Shared capture path for the agent's capture_panel tool (mirrors openPanelFor).
  const capturePanelFor = (
    caseSlug: string,
    packId: string,
    windowId: string,
    mode: ModeId
  ): Promise<CapturePanelEvidence> => {
    caseWatch.suppress(caseSlug) // pre-write: capture writes a screenshot into evidence/ or artifacts/, per mode
    return capturePanelToEvidence(
      { panelHost: panelHost!, db, argusHome, detection, queue: ingestQueue, mode },
      caseSlug,
      packId,
      windowId
    )
  }

  ipcMain.handle(IPC.panelsList, (_e, caseSlug?: string) => panelHost!.list(caseSlug))
  ipcMain.handle(IPC.panelsOpen, (_e, req: OpenPanelRequest) => {
    const w = panelWindow(req.packId, req.windowId)
    if (!w) throw new Error(`unknown panel: ${req.packId}/${req.windowId}`)
    // webPanel-only by design; external apps use their own IPC (external-apps:open)
    if (w.decl.kind !== 'webPanel') throw new Error(`not a webPanel: ${req.packId}/${req.windowId}`)
    const info = panelHost!.open({
      caseSlug: req.caseSlug,
      packId: req.packId,
      windowId: req.windowId,
      title: w.decl.title,
      entry: w.decl.entry,
      // webPanel-only; Task 6 routes externalApp before this
      uiDir: w.uiDir as string,
      network: w.decl.network,
      permissions: w.decl.permissions as PanelPermission[],
      focus: req.focus,
      sessionId: req.sessionId ?? null
    })
    broadcast(IPC.panelsChanged, undefined)
    return info
  })
  ipcMain.handle(IPC.panelsClose, (_e, key: PanelKey) => {
    panelHost!.close(key)
    broadcast(IPC.panelsChanged, undefined)
  })
  ipcMain.handle(IPC.panelsFocus, (_e, key: PanelKey) => panelHost!.focus(key))
  ipcMain.handle(IPC.panelsPopOut, (_e, key: PanelKey) => {
    panelHost!.popOut(key)
    broadcast(IPC.panelsChanged, undefined)
  })
  ipcMain.handle(IPC.panelsDockBack, (_e, key: PanelKey) => {
    panelHost!.dockBack(key)
    broadcast(IPC.panelsChanged, undefined)
  })
  ipcMain.handle(IPC.panelsSetTheme, (_e, theme: 'dark' | 'light') => {
    // Assigned first, before panelHost.setTheme/broadcast below can throw: a panel-subsystem
    // throw must not leave `lastTheme` — and therefore the native chrome — stale. This is also
    // where main learns the theme at all: `lastTheme` is what a window opened later is
    // constructed with, and pushThemeIfChanged needs the PREVIOUS value to detect a no-op.
    const prevTheme = lastTheme
    lastTheme = theme
    // Skip everything below when the value hasn't actually changed. Without this, main re-pushes
    // `setTitleBarOverlay` on every renderer load — including the very first, where the value is
    // identical to the construction-time default, and every HMR reload under `electron-vite
    // dev`. The redundant-push defect this guard exists for was first observed on the MAIN
    // window's overlay — an HMR reload re-firing the identical theme was the in-diff suspect for
    // it coming up zero-width — back before the main window stopped having a native overlay at
    // all (its caption buttons are DOM now, see `pushThemeIfChanged`'s doc comment). The guard
    // stays because the editor window's overlay is subject to the identical redundant re-push.
    if (!pushThemeIfChanged(editorWindowService, theme, prevTheme)) return
    panelHost!.setTheme(theme)
    // Every BrowserWindow runs its own UiStore and reads the theme only at load, so a change
    // made in one window is invisible to the others until they reload. Fan it out here: this
    // handler already sees every theme change, including the one fired at construction.
    broadcast(IPC.uiThemeChanged, theme)
  })
  ipcMain.handle(IPC.uiSetScale, (_e, scale: number) => {
    // Same ordering rationale as panelsSetTheme above: assign before anything that could throw,
    // and skip the redundant native-overlay re-push when the value hasn't changed (e.g. an HMR
    // reload re-reporting the same persisted scale).
    const prevScale = lastScale
    lastScale = scale
    pushScaleIfChanged(editorWindowService, scale, prevScale)
  })
  // The sender's own window, not a captured `mainWindow` — see the IPC channel comments.
  const senderWindow = (e: Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(e.sender)
  ipcMain.handle(IPC.windowMinimize, (e) => minimizeWindow(senderWindow(e)))
  ipcMain.handle(IPC.windowToggleMaximize, (e) => toggleMaximizeWindow(senderWindow(e)))
  ipcMain.handle(IPC.windowClose, (e) => closeWindow(senderWindow(e)))
  ipcMain.handle(IPC.windowIsMaximized, (e) => isWindowMaximized(senderWindow(e)))
  ipcMain.handle(IPC.windowIsFullScreen, (e) => isWindowFullScreen(senderWindow(e)))
  ipcMain.handle(IPC.panelsDecls, () =>
    packRegistry.windowDecls().map((w) => ({
      packId: w.packId,
      windowId: w.decl.id,
      title: w.decl.title,
      handles: w.decl.handles,
      kind: w.decl.kind
    }))
  )
  ipcMain.handle(IPC.panelsSetBounds, (_e, key: PanelKey, rect: PanelRect) =>
    panelHost!.setBounds(key, rect)
  )
  ipcMain.handle(IPC.panelsSetVisible, (_e, key: PanelKey, visible: boolean) =>
    panelHost!.setVisible(key, visible)
  )
  ipcMain.handle(IPC.panelsCloseCase, (_e, caseSlug: string) => {
    panelHost!.closeCase(caseSlug)
    externalAppHost!.closeCase(caseSlug)
    broadcast(IPC.panelsChanged, undefined)
  })

  // — external apps (3c) —
  ipcMain.handle(IPC.externalAppsList, (_e, caseSlug?: string) => externalAppHost!.list(caseSlug))
  ipcMain.handle(
    IPC.externalAppsOpen,
    (_e, req: { caseSlug: string; sessionId: number | null; packId: string; windowId: string }) =>
      openPanelFor(req.caseSlug, req.sessionId ?? 0, req.packId, req.windowId)
  )
  ipcMain.handle(IPC.externalAppsStop, (_e, key: PanelKey) => {
    externalAppHost!.stop(key)
    broadcast(IPC.panelsChanged, undefined)
  })

  // Read bridge — routed by e.sender.id (authoritative), never by renderer-supplied identity.
  ipcMain.handle(IPC.panelsGetCaseContext, (e) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.getCaseContext) throw new Error('panel bridge: getCaseContext not granted')
    return b.getCaseContext()
  })
  ipcMain.handle(IPC.panelsRequestEvidence, (e, query: string) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.requestEvidence) throw new Error('panel bridge: requestEvidence not granted')
    return b.requestEvidence(query)
  })
  ipcMain.handle(IPC.panelsReadEvidence, (e, evidenceId: number, focusLine?: number) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.readEvidence) throw new Error('panel bridge: readEvidence not granted')
    return b.readEvidence(evidenceId, focusLine)
  })
  ipcMain.handle(IPC.panelsListCaseEvidence, (e) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.listCaseEvidence) throw new Error('panel bridge: listCaseEvidence not granted')
    return b.listCaseEvidence()
  })

  // Write bridge (3b) — routed by e.sender.id; each throws when the verb is ungranted or unbound.
  ipcMain.handle(IPC.panelsSendToAgent, (e, text: string) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.sendToAgent) throw new Error('panel bridge: sendToAgent not granted')
    return b.sendToAgent(text)
  })
  ipcMain.handle(IPC.panelsEmitFinding, (e, input: { title: string; markdown: string }) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.emitFinding) throw new Error('panel bridge: emitFinding not granted')
    return b.emitFinding(input)
  })
  ipcMain.handle(IPC.panelsCite, (e, relPath: string, line: number) => {
    const b = panelHost!.bridgeForWebContents(e.sender.id)
    if (!b?.cite) throw new Error('panel bridge: cite not granted')
    return b.cite(relPath, line)
  })
  ipcMain.handle(
    IPC.panelsIngestEvidence,
    (
      e,
      input: { source: { url: string } | { bytes: ArrayBuffer | Uint8Array }; filename: string }
    ) => {
      const b = panelHost!.bridgeForWebContents(e.sender.id)
      if (!b?.ingestEvidence) throw new Error('panel bridge: ingestEvidence not granted')
      return b.ingestEvidence(input)
    }
  )
  ipcMain.handle(
    IPC.panelsSendImageToAgent,
    (e, input: { bytes: ArrayBuffer | Uint8Array; filename: string; caption?: string }) => {
      const b = panelHost!.bridgeForWebContents(e.sender.id)
      if (!b?.sendImageToAgent) throw new Error('panel bridge: sendImageToAgent not granted')
      return b.sendImageToAgent(input)
    }
  )
  ipcMain.on(
    IPC.panelsCommandResult,
    (_e, p: { requestId: string; ok: boolean; result?: unknown; error?: string }) =>
      panelHost!.resolveCommand(p.requestId, p)
  )

  // — agent —
  // Hoisted out of the AgentService literal below because the routines engine's background
  // turns are bound from the SAME values (see createRoutineTurnRunner further down): sharing
  // one binding is what keeps the two session shapes from drifting, instead of a comment asking
  // two literals to agree.
  //
  // WHAT AN UNATTENDED RUN SHARES WITH AN INTERACTIVE ONE, precisely — the shapes are close but
  // deliberately NOT identical:
  //  - shared: `skillsRoots` and `mirrorFactory` (below), plus the live agentAccess / toolRisk /
  //    packCliNames / resolvePrompt / defectCorpus sources and the same skill resolution
  //    (materializeSessionSkills + assembleMode). So a routine sees the same skills, obeys the
  //    same memory-topic and tool-risk settings, can search the same known-defects sources, and
  //    writes its transcript to the same `sessions/<id>.jsonl` mirror.
  //  - NOT shared, by decision: the persona. `assembleMode`'s persona half and the pack persona
  //    fragments are discarded for background turns, because a persona for helping a human triage
  //    a defect is not a persona for unattended automation; the automation identity comes from the
  //    unattended preamble RoutinesService prepends. See turnRunner.ts.
  //  - NOT shared, by containment: connectors (`extraMcpServers` is omitted entirely), any
  //    `permissionMode`, and `unattended: true` — see the TRUST BOUNDARY note in
  //    agent/background.ts. A background session also never enters AgentService's live map.
  //  - NOT shared, still: `referenceIndex`. Out of scope for this fix wave and left as future
  //    work — a routine is not told which team references exist.
  const skillsRoots = [
    sharedSkillsDir(argusHome),
    sharedReferencesDir(argusHome),
    graphsRoot(argusHome)
  ]
  const mirrorFactory = (caseSlug: string, sessionId: number): SessionMirror =>
    new SessionMirror(
      db,
      path.join(caseDir(argusHome, caseSlug), 'sessions', `${sessionId}.jsonl`),
      {
        caseId: listCases(db).find((c) => c.slug === caseSlug)?.id ?? 0,
        sessionId,
        caseSlug
      }
    )
  agentService = new AgentService({
    db,
    argusHome,
    detection,
    queue: ingestQueue,
    skillsRoots,
    personaFragments: () => packRegistry.personaFragments(),
    referenceIndex: () =>
      buildReferenceIndex(sharedReferencesDir(argusHome), refSyncStore.get(), resolvePrompt),
    packCliNames: () => packRegistry.binaryDecls().flatMap(({ decl }) => decl.names),
    resolvePrompt,
    activeOverrides: () => promptStore.activeOverrideIds(),
    // Undefined, not a no-op: with the gate off CaseSession must not even assemble a record.
    ...(promptCaptures.enabled
      ? { recordPromptCapture: (c: SessionPromptCapture) => promptCaptures.record(c) }
      : {}),
    onEvent: (e) => {
      // Compare what the CLI actually adopted against what Argus asked for, and record a
      // mismatch as a refusal on the session's provider instance. Extracted to
      // modeRefusals.ts's recordRefusalFor (instance lookup + the requested-mode fallback
      // shared with registry.ts, see that function's doc) so this comparison has a unit test
      // reaching it directly rather than only through the whole app's event wiring.
      //
      // Deliberately NOT wired at the routines (unattended) sink below: an unattended run's
      // mode is downgraded to `default` before it ever starts (Task 2), so it can never
      // legitimately observe a refusal there — recording from it would only add noise.
      if (e.type === 'session.started' && e.payload.effectivePermissionMode != null) {
        recordRefusalFor(
          {
            db,
            registry: modeRefusals,
            defaultPermissionMode: settingsService.get().agent.defaultPermissionMode
          },
          { sessionId: e.sessionId, effectivePermissionMode: e.payload.effectivePermissionMode }
        )
      }
      observationExporter?.handle(e)
      broadcast(IPC.agentEventChannel, e)
    },
    agentAccess: () => agentAccessStore.get(),
    agentSettings: () => settingsService.get().agent,
    // Thunk, not a resolved value: AgentService re-invokes this at every getOrCreate, so
    // switching the active provider in settings takes effect on the NEXT session without
    // an app restart (Phase 3 checkpoint item 5).
    driver: () => getActiveDriver(settingsService.get().agent),
    driverForInstance: (instanceId) =>
      resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
    composeMcp: () => mcpService.composeForSession(),
    onAuthFailure: () => authCache.onAuthFailure(),
    onAuthVerified: () => authCache.onAuthVerified(),
    toolRisk: () => toolRiskStore.get(),
    destructiveTools: () => destructiveToolKeys(connectorRegistry.get()),
    // Thunk, not a resolved value: editing the watermark in Settings takes effect on the next
    // post without restarting the session.
    githubWatermark: () => settingsService.get().watermark.github,
    openPanel: openPanelFor,
    capturePanel: capturePanelFor,
    panelCommandDecls: () => flattenPanelCommands(packRegistry.windowDecls()),
    onCaseClosed,
    emitAttributions,
    onFindingReviewed,
    reviewDelta,
    onWorktreeChanged: (slug) => broadcast(IPC.workspacesChanged, slug),
    defectCorpus,
    processLabels: defaultProcessLabels,
    // A routine's background session is streamed into the normal case UI but is NOT in
    // AgentService's live map, so an attach would build a second, fully-permissioned session on
    // the same row. Refuse instead, with a reason the renderer can show.
    sessionUnavailable: (sessionId) => {
      const routineId = runningRoutineForSession(db, sessionId)
      return routineId
        ? `This chat is running the routine "${routineId}" unattended right now. Wait for the run to finish before sending a message.`
        : null
    },
    dispatchPanelCommand: (caseSlug, packId, windowId, cmd, args) => {
      const w = panelWindow(packId, windowId)
      return w?.decl.kind === 'externalApp'
        ? externalAppHost!.dispatchToProcess({ caseSlug, packId, windowId }, cmd, args)
        : panelHost!.dispatchToPanel({ caseSlug, packId, windowId }, cmd, args)
    },
    mirrorFactory
  })
  // Rebuilt on every call, not captured once — settingsService.get() and agentService.states()
  // both need to read the CURRENT state, not what was true when registerIpc() ran (a re-pinned
  // provider instance or a live turn that started since must both be visible immediately).
  const branchDeps = (): BranchDeps => ({
    db,
    argusHome,
    driverFor: (sessionId) =>
      driverForSession(
        {
          db,
          driverForInstance: (instanceId) =>
            resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
          resolveDriver: () => getActiveDriver(settingsService.get().agent)
        },
        sessionId
      ),
    cliPathFor: (sessionId) => {
      const pinned = sessionProvider(db, sessionId)
      const inst = pinned?.instanceId
        ? settingsService.get().agent.providerInstances[pinned.instanceId]
        : undefined
      return inst ? driverConfig<AgentDriverConfig>(inst.driver, inst.config).cliPath : undefined
    },
    isTurnActive: (caseSlug, sessionId) =>
      (agentService?.states() ?? []).some(
        (s) => s.caseSlug === caseSlug && s.sessionId === sessionId && s.activeTurn
      ),
    evictLive: (caseSlug, sessionId) => agentService!.stopSession(caseSlug, sessionId),
    emitFindingUpdated: (ctx, findingId) =>
      broadcast(
        IPC.agentEventChannel,
        makeEvent({ ...ctx, turnId: null }, 'case.finding.updated', { findingId })
      ),
    sessionsChanged: (caseSlug) => broadcast(IPC.sessionsChanged, caseSlug)
  })
  registerSessionBranchIpc({
    handle: (channel, fn) => ipcMain.handle(channel, (_e, ...args) => fn(...args)),
    branchDeps
  })
  ipcMain.handle(
    IPC.agentSend,
    (_e, caseSlug: string, sessionId: number, text: string, composed?: boolean) => {
      return agentService!.send(caseSlug, sessionId, text, { composed: composed === true })
    }
  )
  ipcMain.handle(IPC.agentInterrupt, (_e, caseSlug: string, sessionId: number) => {
    return agentService!.interrupt(caseSlug, sessionId)
  })
  ipcMain.handle(
    IPC.agentRespond,
    (_e, caseSlug: string, sessionId: number, d: ApprovalDecision) => {
      return agentService!.respond(caseSlug, sessionId, d)
    }
  )
  ipcMain.handle(
    IPC.agentAnswerDialog,
    (_e, caseSlug: string, sessionId: number, a: DialogAnswer) => {
      return agentService!.answerDialog(caseSlug, sessionId, a)
    }
  )
  ipcMain.handle(IPC.agentAuthStatus, (_e, force?: boolean) => authCache.get(force ?? false))
  ipcMain.handle(IPC.providerStatuses, () => providerStatusService?.list() ?? [])
  ipcMain.handle(IPC.providerRefresh, async () => {
    // The one user gesture the design treats as "policy may have changed, go find out": clear
    // recorded refusals before probing, so a user who just had an org policy lifted gets the
    // permission-mode option back without restarting. Contrast with the periodic/settings-
    // triggered refreshAll() below, which deliberately leaves the registry alone.
    modeRefusals.clear()
    await providerStatusService?.refreshAll()
    return providerStatusService?.list() ?? []
  })
  ipcMain.handle(IPC.agentPreflight, () => binariesService.preflight())
  ipcMain.handle(IPC.agentHistory, (_e, caseSlug: string, sessionId: number) => {
    assertSlug(caseSlug)
    if (!Number.isInteger(sessionId)) throw new Error(`Invalid session id: ${sessionId}`)
    return readSessionEvents(caseDir(argusHome, caseSlug), sessionId)
  })
  // The composer needs each model's option descriptors (effort levels, 1M context,
  // adaptive thinking) before any session/query exists. Only the Claude driver has a
  // runtime catalog; every other instance returns [] rather than something speculative,
  // so option controls never appear on a model that cannot honour them.
  // One resolver for "this instance's runtime catalog", shared by the IPC handler below and the
  // boot-time preference migration — they must agree on which CLI is asked, or the migration
  // would rewrite preferences against a catalog the composer never sees.
  const claudeCatalogFor = async (instanceId: string): Promise<ModelOptionInfo[]> => {
    const settings = settingsService.get()
    const inst = settings.agent.providerInstances[instanceId]
    if (!inst?.enabled) return []
    const resolved = resolveInstanceDriver(settings.agent, instanceId)
    if (resolved.driver.kind !== 'claude-agent-sdk') return []
    const cfg = driverConfig<AgentDriverConfig>(resolved.driver.kind, inst.config)
    return fetchCatalog(createClaudeQuery, cfg.cliPath ? { cliPath: cfg.cliPath } : {})
  }
  ipcMain.handle(IPC.modelsCatalog, (_e, instanceId: string) => claudeCatalogFor(instanceId))
  ipcMain.handle(IPC.modelsRefresh, (_e, instanceId: string) => {
    clearCatalogCache()
    return claudeCatalogFor(instanceId)
  })
  // A stored preference keyed by a CLI ALIAS (`opus[1m]`) is invisible to `defaultModelRef`,
  // which seeds every new case off the STATIC model list — so a favourited Opus 5 was silently
  // dropped and the seed fell through to whatever sorted first. Only a fetched catalog can say
  // what an alias stands for, so the rewrite cannot be a settings-load migration; it runs here,
  // once per boot, gated on there actually being an unresolvable slug (no spawn otherwise).
  // Deliberately not awaited: nothing below depends on it, and a slow CLI must not delay boot.
  //
  // Chained, not run alongside: `migrateFavoritesRanking` ranks favourites by looking up each
  // stored slug in the STATIC model list, and an alias is not in it. Run first, it would strand
  // `opus[1m]` at the bottom of the list — permanently, since it stamps and never runs again.
  // It has its own gate for the case where the catalog never arrives (it declines to stamp), so
  // this ordering is belt-and-braces rather than the only thing keeping them apart.
  void migrateModelPrefs(settingsService, claudeCatalogFor).then(() =>
    migrateFavoritesRanking(settingsService)
  )
  // A new chat is seeded with the DEFAULT provider instance and its default model, pinned
  // at creation. The user can re-pin it from the composer's model picker afterwards.
  const newSessionProvider = (): {
    driverKind: string
    instanceId: string | null
    model: string | null
  } => {
    const settings = settingsService.get()
    const ref = defaultModelRef(settings)
    return {
      driverKind: getActiveDriver(settings.agent).kind,
      instanceId: ref?.instanceId ?? null,
      model: ref?.slug ?? null
    }
  }
  ipcMain.handle(IPC.sessionsList, (_e, caseSlug: string) =>
    annotateHistoryOrphaned(
      {
        db,
        driverForInstance: (instanceId) =>
          resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
        resolveDriver: () => getActiveDriver(settingsService.get().agent)
      },
      listSessions(db, caseSlug, newSessionProvider(), getCase(db, caseSlug)?.activeMode)
    )
  )
  ipcMain.handle(IPC.sessionsCreate, (_e, caseSlug: string) =>
    createSession(db, caseSlug, {
      ...newSessionProvider(),
      mode: getCase(db, caseSlug)?.activeMode
    })
  )
  ipcMain.handle(
    IPC.sessionsSetModel,
    (_e, sessionId: number, instanceId: string, model: string) => {
      if (!Number.isInteger(sessionId)) throw new Error(`Invalid session id: ${sessionId}`)
      const settings = settingsService.get()
      const inst = settings.agent.providerInstances[instanceId]
      // Reject an unknown/disabled instance rather than silently pinning to it: the picker
      // only ever offers enabled instances, so this is a malformed request, and pinning a
      // session to a provider that cannot run would strand the chat.
      if (!inst?.enabled) throw new Error(`Unknown or disabled provider instance: ${instanceId}`)
      const previousInstanceId = sessionProvider(db, sessionId)?.instanceId ?? null
      const changed = setSessionModel(db, sessionId, {
        driverKind: resolveInstanceDriver(settings.agent, instanceId).driver.kind,
        instanceId,
        model
      })
      // A session's permission_mode is only ever validated against the global PERMISSION_MODES
      // (assertPermissionMode), not the driver actually in play — this branch is the first
      // place a re-pin can move a session onto a driver whose own permissionModes doesn't
      // include the mode it's already pinned to (e.g. 'auto' onto Copilot/Codex/ACP, none of
      // which offer it). Reset to 'default' rather than leave the DB naming a mode the new
      // driver has no menu entry for; see reconcilePermissionModeForDriver's doc for the full
      // failure mode this avoids.
      //
      // Gated on the instance actually changing, so a re-pin to the SAME instance whose driver
      // was swapped out from under it in settings does NOT reconcile here — `previousInstanceId
      // !== instanceId` is false in that case. That gap is real but out of scope for this pass;
      // the session keeps a stale pin until it moves to a different instance.
      if (previousInstanceId !== instanceId) {
        reconcilePermissionModeForDriver(
          db,
          sessionId,
          resolveInstanceDriver(settings.agent, instanceId).driver.capabilities.permissionModes
        )
      }
      // The live CaseSession has the old model frozen at query() construction; AgentService
      // compares modelKey on the next send and rebuilds. Nothing to do here.
      //
      // permissionMode is read back (rather than derived by the caller) so the renderer learns
      // the RECONCILED value in one round trip: reconcilePermissionModeForDriver may just have
      // reset it server-side, and the renderer's cached session row has no way to know that on
      // its own — see sessionsStore.patch in CaseWorkspace.tsx's handleModelChange.
      return { changed, permissionMode: sessionPermissionMode(db, sessionId) }
    }
  )
  ipcMain.handle(
    IPC.sessionsSetRunOptions,
    (_e, sessionId: number, sel: { id: string; value: string | boolean }[]) => {
      if (!Number.isInteger(sessionId)) throw new Error(`Invalid session id: ${sessionId}`)
      if (!Array.isArray(sel))
        throw new Error(`Run options must be an array, received ${typeof sel}`)
      // Shape-only guard: the renderer has already pruned selections against the
      // current model's descriptors, and the model catalog is not reachable from
      // this layer. Persisting here does NOT retune a live CaseSession — its options
      // are still frozen at query() construction — but registry.ts now folds
      // sessionRunOptions/sessionPermissionMode into optionsKey and compares it on the
      // next send, so the running session is torn down and rebuilt instead of the
      // change being silently ignored. The rebuild DOES make the new selections take
      // effect: the Claude driver now reads ctx.runOptions (queryOptions.ts) when the
      // rebuilt session's query() is constructed, resolving each selection against that
      // session's model catalog entry (catalog.ts).
      return setSessionRunOptions(db, sessionId, sel)
    }
  )
  ipcMain.handle(IPC.sessionsSetPermissionMode, (_e, sessionId: number, mode: unknown) => {
    if (!Number.isInteger(sessionId)) throw new Error(`Invalid session id: ${sessionId}`)
    assertPermissionMode(mode)
    return setSessionPermissionMode(db, sessionId, mode)
  })
  ipcMain.handle(IPC.sessionsRename, (_e, sessionId: number, title: string) =>
    renameSession(db, sessionId, title)
  )
  ipcMain.handle(IPC.sessionsDelete, async (_e, caseSlug: string, sessionId: number) => {
    assertSlug(caseSlug)
    if (!Number.isInteger(sessionId)) throw new Error(`Invalid session id: ${sessionId}`)
    // stop any live session first: stop() closes the mirror synchronously, flushing
    // its write-behind buffer before we rmSync the .jsonl below — otherwise the
    // pending 250ms flush timer would recreate the file after deletion
    await agentService!.stopSession(caseSlug, sessionId)
    deleteSession(db, argusHome, caseSlug, sessionId)
  })
  ipcMain.handle(IPC.casesSetMode, async (_e, caseSlug: string, mode: ModeId) => {
    assertSlug(caseSlug)
    // Reject a mode that isn't a real MODES key rather than persisting it: an arbitrary
    // string in the mode column makes MODES[mode] undefined, which throws on every later
    // send (assembleMode) and on every render (ModeSwitcher) — and it's persisted, so it
    // would survive a restart with no recovery path.
    if (!(mode in MODES)) throw new Error(`Unknown mode: ${mode}`)
    // Reject a mode the case cannot run right now: the switcher only ever offers available
    // modes, so this is a malformed request, and switching a case into a mode that cannot
    // run would strand the chat — same rationale as the sessionsSetModel guard above.
    const available = availableModes(modeContextForCase(db, caseSlug))
    if (!available.includes(mode)) {
      throw new Error(`Mode not available for this case: ${mode}`)
    }
    const { sessionId, materialized } = await setCaseMode(
      db,
      argusHome,
      caseSlug,
      mode,
      newSessionProvider(),
      { materialize: prMaterializer(argusHome, caseSlug) }
    )
    // Repo chips read worktree state, so a freshly checked-out PR must announce itself.
    // The session's own sandbox needs no refresh: workspaceSandboxRoots covers the whole
    // worktreesRoot and is computed once at session construction (agent/registry.ts:224),
    // and a mode switch always lands on a different session — do not "optimize" a mode
    // switch into reusing the live one.
    //
    // Twice, for the same reason as prLink's pair: once now, so the rail reacts to the mode
    // it is actually in, and once when the checkout lands, because THAT is when the worktree
    // the chips report on comes into existence. `materialized` never rejects, so the second
    // one cannot become an unhandled rejection in main. Only `sessionId` is returned —
    // `materialized` is a Promise and does not survive structured clone.
    if (mode === 'review') {
      broadcast(IPC.workspacesChanged, caseSlug)
      void materialized.then(() => broadcast(IPC.workspacesChanged, caseSlug))
    }
    return { sessionId }
  })

  // — routines (saved prompt + trigger, run unattended) —
  //
  // This is the ONLY place Electron and the routines engine meet. `services/routines/*` and
  // `agent/background.ts` import no electron at all, so a future headless server can host them;
  // everything window-shaped enters through the two callbacks bound below.
  //
  // BOTH CALLBACKS MUST BE NON-THROWING, and that is load-bearing rather than defensive.
  // `broadcast` really can throw: `webContents.send` on a window destroyed mid-iteration —
  // app quit, or a window closing while a routine streams — raises "Object has been
  // destroyed". Each of the three call sites turns that into a different, worse failure:
  //  - `notify` right after `insertRoutineRun` (service.ts) sits OUTSIDE the try/catch that
  //    records a run's outcome. A throw there escapes `execute()` to startRun's `.catch()`,
  //    which only logs — leaving the freshly-opened row `running` for the rest of the session,
  //    the one state the service is built to make impossible. Nothing is actually blocked: the
  //    busy check reads the in-memory `running` flag, which the `.finally()` still clears, so
  //    later runs start normally. The damage is the row itself, which the UI renders as a
  //    routine executing forever — until the next launch, where reconcileInterruptedRuns
  //    (wired below) closes it out as failed.
  //  - `notify` after `attachRunSession` is INSIDE that try, so a throw is recorded as a
  //    FAILED run: a perfectly good routine reported as broken because a window closed.
  //  - `notify` in the `.finally()` runs after `this.running = null`, so the flag is safe,
  //    but the throw rejects the promise `whenIdle()` hands to every test that awaits it, and
  //    nothing follows the `.finally()` to catch it — an unhandled rejection.
  // `onEvent` is the first statement of runBackgroundTurn's `emit`, ahead of the switch that
  // decides the turn's outcome, so a throw would skip `settle()` for that event entirely: no
  // result, no teardown, and the turn only ends when its timeout eventually fires.
  const routinesBroadcast = (channel: string, payload: unknown): void => {
    try {
      broadcast(channel, payload)
    } catch (err) {
      // Logged, never rethrown: losing one UI refresh is strictly better than losing the run.
      console.error(`[routines] broadcast on ${channel} failed:`, err)
    }
  }
  // showMainWindow(), then land on the run inbox — the tray's "N runs to review" item and a
  // clicked run-finished notification both mean this (both wired further down, still inside this
  // function).
  //
  // The tray-resident case (no window open) is the PRIMARY case for both callers, and that is
  // exactly the case where a broadcast sent right after `showMainWindow()` returns would be sent
  // into a `webContents` that has only just started `loadFile`/`loadURL` — no renderer listener
  // registered yet, message silently dropped. A prior fix deferred the broadcast to that window's
  // `did-finish-load`, but that traded one race for another: App.tsx subscribes to
  // routines:focus-inbox from a `useEffect`, and React does not guarantee that effect has flushed
  // by the time `did-finish-load` fires. Inverted instead — set `pendingFocusInbox` here and let
  // the renderer ask for it on mount (`routines:consume-focus-inbox`, handled below), which has no
  // timing question at all. When the window already existed, push immediately as before; that path
  // has a live listener and no race.
  const showMainWindowAndFocusInbox = (): void => {
    const created = showMainWindow()
    if (created) {
      pendingFocusInbox = true
      return
    }
    routinesBroadcast(IPC.routinesFocusInbox, null)
  }
  // Local const published to the module-scope handle (same idiom as `flushTabs` above), so the
  // handlers below can use it without a non-null assertion on a `let` that quit-time sets aside.
  const routines = new RoutineStore(argusHome)
  routineStore = routines
  // Startup reconciliation, and this is the only correct moment for it. The service's "no run is
  // ever left `running`" guarantee holds within a process; a crash or a quit mid-run breaks it
  // across processes, and nothing else ever revisits those rows. Placed HERE — before the
  // `ipcMain.handle` calls below — because `routinesRunNow` is the only way to reach `startRun`,
  // so no run of this process can be in flight yet and the `status='running'` predicate can only
  // match rows left by a previous one. Deliberately not in RoutinesService's constructor: see the
  // contract on reconcileInterruptedRuns.
  const strandedRuns = reconcileInterruptedRuns(db)
  if (strandedRuns > 0) {
    console.warn(
      `[routines] marked ${strandedRuns} run(s) failed: still 'running' from a previous session`
    )
  }
  // Startup housekeeping of the OTHER thing a crash strands: the dot-prefixed staging directories
  // archive/restore/import extract into. Each removes its own on success and in its catch, so
  // anything still here was killed hard — and nothing in the UI, no database row and no other
  // cleanup path has ever referred to them, so a killed archive of a large case left a full
  // duplicate of its bulk under `archive/.staging-*` for the life of the installation. Placed
  // beside `reconcileInterruptedRuns` and before the `ipcMain.handle` calls below for exactly the
  // same reason it is: `cases:archive` / `cases:restore` / the import handler are the only ways to
  // create one, so no operation of this process can be in flight yet and every match is debris.
  const sweptStaging = sweepStaleStagingDirs(argusHome)
  if (sweptStaging > 0) {
    console.warn(`[archive] swept ${sweptStaging} stale staging director(ies) from a killed run`)
  }

  // The same housekeeping for repository checkouts, in two phases. LISTING happens here, inside
  // this synchronous function and above every handler that can start a removal, so before any
  // of them can run: a `worktrees/.trash-*` directory is a checkout whose removal was cut
  // short, and it is debris by construction only while no removal of THIS process can have
  // started. Nothing is deleted on the startup path. The removal itself runs later, off it:
  // deleting a large tree must never hold the window back. Orphans (checkouts no case row
  // accounts for) leave only if they are clean, and ownership is re-checked per directory
  // inside the repo lock, so a PR linked again in the meantime keeps its checkout.
  const worktreeSweep = planWorktreeSweep(db, argusHome)
  if (worktreeSweep.trash.length > 0 || worktreeSweep.orphans.length > 0) {
    setTimeout(() => {
      void runWorktreeSweep(db, argusHome, worktreeSweep)
        .then((r) =>
          console.warn(
            `[worktrees] boot sweep: removed ${r.trashRemoved} leftover and ${r.orphansRemoved} unowned checkout(s), left ${r.orphansKept} that hold work`
          )
        )
        .catch((err) => console.warn('[worktrees] boot sweep failed:', err))
    }, 10_000).unref()
  }

  /**
   * Whether a case has work in flight that may be standing in one of its checkouts: an agent
   * turn, a routine run, or an external app. The SAME predicate `cases:archive` refuses on,
   * read only as yes/no here (its sentences are worded for archiving).
   */
  const caseIsBusy = (slug: string): boolean =>
    caseLiveWorkReason(db, slug, {
      busyCaseSlugs: () => busyCaseSlugsOf(agentService!),
      openExternalApps: () =>
        (externalAppHost?.list(slug) ?? []).filter((a) => a.status === 'running')
    }) !== null

  /** For a checkout whose row was just dropped: leaves only if nothing owns it now and it is
   *  clean. See `LinkPrForCaseDeps.release`. */
  const releaseUnowned =
    (caseSlug: string) =>
    (entry: WorktreeEntry): Promise<WorktreeRemoveOutcome> =>
      releaseWorktrees(db, argusHome, [entry], {
        ifUnowned: true,
        isBusy: () => caseIsBusy(caseSlug)
      }).then(([r]) => r.outcome)

  // `jiraCases` is constructed HERE — hoisted up from its old spot near the rest of the "jira
  // case lifecycle" handlers below — specifically so `buildJiraScopeResolver` (right after) can
  // take it as a plain, already-built argument instead of closing over a `const` declared further
  // down in this same function. The earlier version of this file DID close over a later `const`,
  // justified by a comment claiming `registerIpc()` always finishes building every one of its
  // `const`s before either resolver method could run. That claim was false as a general
  // guarantee — the scheduler's `start()` call a bit further down fires its first tick
  // SYNCHRONOUSLY, and that tick sits well before the old `jiraCases` declaration. It happened
  // not to matter only because the synchronous path to a jira-scoped item always crosses an
  // `await` on a real network call first (`atlassian.searchIssues`) — true today, but incidental
  // and easy to invalidate with a caching layer or a synchronous first-page short-circuit.
  // Hoisting removes the ordering dependency entirely rather than re-documenting it.
  //
  // Shared by both dependents below (was copy-pasted at each call site, which let them
  // drift): read only after a successful client call (getIssue) already warmed the
  // discovery cache for this instance, so the sync cache read is safe here —
  // resolveSiteUrl's async discovery path is not needed on this hot path.
  const jiraSiteUrl = (): string =>
    atlassian.cachedSiteUrl(rovoInstanceId(connectorRegistry.get()) ?? '') ?? ''
  const ticketProviders: TicketProviderRegistry = {
    jira: createJiraProvider({
      client: atlassian,
      site: jiraSiteUrl,
      postComment: async () => {
        // Jira comment posting lives in rca/post.ts, above this seam. This provider's
        // postComment is unreachable for Jira today and must fail loudly rather than
        // silently succeed if a future caller reaches for it.
        throw new Error('Jira comments are posted through the Rovo connector, not this seam.')
      }
    }),
    github: createGithubProvider({})
  }

  const jiraCases = new JiraCases({
    db,
    argusHome,
    detection,
    client: atlassian,
    site: jiraSiteUrl,
    queue: ingestQueue,
    emitProgress: (p) => broadcast(IPC.jiraAttachmentProgress, p),
    evidenceChanged: evidenceChangedB,
    resolvePrompt,
    providers: ticketProviders
  })

  // The jira half of ScopeResolver. Lives HERE, not in services/routines/, because it needs the
  // Atlassian client and the ingest path — neither of which the engine may import. The actual
  // JQL-building and adopt/create logic lives in jiraScopeResolver.ts (electron-free, so it is
  // directly unit-testable), and this is just its Electron-adjacent binding: `db` and `atlassian`
  // are already constructed above, `jiraCases` immediately above.
  const scopeResolver: ScopeResolver = buildJiraScopeResolver({ db, atlassian, jiraCases })

  const routinesService = new RoutinesService({
    db,
    argusHome,
    store: routines,
    scopeResolver,
    // The binding itself lives in services/routines/turnRunner.ts — electron-free, so it is
    // reachable by a runtime test, unlike anything written inline here. It also owns the
    // driver-kind mismatch guard: getDriverByKind falls back to Claude for any unregistered
    // kind, which would execute a run on a provider the session row does not name.
    runTurn: createRoutineTurnRunner({
      db,
      argusHome,
      detection,
      queue: ingestQueue,
      skillsRoots,
      driverFor: getDriverByKind,
      // The same live sources AgentService is given above. Skipping any of them does not make
      // an unattended run "smaller" — it makes it differently-shaped: no skills at all, pack
      // CLIs denied, and (agentAccess) memory topics the user disabled injected anyway.
      agentAccess: () => agentAccessStore.get(),
      toolRisk: () => toolRiskStore.get(),
      destructiveTools: () => destructiveToolKeys(connectorRegistry.get()),
      packCliNames: () => packRegistry.binaryDecls().flatMap(({ decl }) => decl.names),
      resolvePrompt,
      // Same value AgentService is given above (line ~1631) — not a second corpus service, so
      // both session shapes search the same configured sources.
      defectCorpus,
      githubWatermark: () => settingsService.get().watermark.github,
      // Same channel as an interactive turn, so a routine's transcript streams into the
      // normal session UI while it runs; `mirrorFactory` is what makes it replayable after.
      // Deliberately does NOT record mode refusals (contrast the interactive sink above,
      // ~line 1648): an unattended run's permission mode is downgraded to `default` before
      // it ever starts (Task 2), so it can never legitimately observe a refusal — wiring
      // this sink to modeRefusals would only add noise.
      onEvent: (e) => routinesBroadcast(IPC.agentEventChannel, e),
      mirrorFactory
    }),
    notify: () => {
      routinesBroadcast(IPC.routinesChanged, null)
      trayService?.refresh()
    },
    onRunFinished: (info) => {
      // The rule is one input: was there a window the user can actually see right now? A
      // scheduled run finishing while the user watches needs no notification — the inbox
      // already updated through routines:changed. A MANUAL run whose window was closed
      // mid-flight does need one, which is why this asks about the window rather than about
      // info.trigger. A minimized window still reports isVisible() === true, so that has to be
      // excluded explicitly — don't simplify this back down to isVisible() alone.
      const visible =
        !!mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized()
      if (visible || !Notification.isSupported()) return
      const n = new Notification({
        title: info.routineName,
        body:
          info.status === 'ok'
            ? info.summary?.split('\n')[0] || 'Run finished'
            : (info.error ?? `Run ${info.status}`)
      })
      liveNotifications.add(n)
      n.on('click', () => {
        liveNotifications.delete(n)
        showMainWindowAndFocusInbox()
      })
      n.on('close', () => {
        liveNotifications.delete(n)
      })
      n.show()
    }
  })
  routinesServiceHandle = routinesService
  // File-level changes (an edit through the IPC handlers below, or someone editing
  // config/routines.json by hand) announce through the store's own watcher; run-level changes
  // announce through `notify`. Both land on the same channel, and listeners re-read rather than
  // trusting the payload, so a double announce is harmless.
  routines.subscribe(() => {
    routinesBroadcast(IPC.routinesChanged, null)
    trayService?.refresh()
  })

  ipcMain.handle(IPC.routinesList, (): RoutinesPayload => routinesService.payload())
  // Static data, imported straight from services/routines/templates.ts — no store, no db, no
  // broadcast. The list never changes at runtime, so there is nothing to keep in sync.
  ipcMain.handle(IPC.routinesTemplates, (): readonly RoutineTemplate[] => ROUTINE_TEMPLATES)
  ipcMain.handle(IPC.routinesSave, (_e, routine: unknown): RoutinesPayload => {
    // `unknown`, deliberately: IPC arguments are untyped at runtime and the store zod-validates.
    routines.upsert(routine)
    return routinesService.payload()
  })
  ipcMain.handle(IPC.routinesDelete, (_e, id: string): RoutinesPayload => {
    routines.remove(id)
    // The store owns config/routines.json; the engine owns db rows keyed by the same id. Ids are
    // derived from the routine's name, so recreating a deleted routine lands on the same id —
    // and a surviving schedule anchor would make it overdue the instant it was saved.
    routinesService.forgetRoutine(id)
    return routinesService.payload()
  })
  ipcMain.handle(IPC.routinesRunNow, (_e, id: string): RoutinesPayload => {
    // Throws (unknown / disabled) straight back to the renderer; a busy engine no longer throws —
    // the id is queued instead. The payload returned on success already carries `runningId` and
    // `queued`, so the caller needs no second read.
    routinesService.startRun(id)
    return routinesService.payload()
  })

  // The service notifies on both, which fans out as `routines:changed`. Returning the payload
  // as well is not redundant: the caller gets its own answer synchronously with the click, and
  // every OTHER window (and the Settings page in this one) converges on the broadcast. A
  // renderer store refreshed only by its own invoke reply is the multi-window bug this product
  // has already shipped twice.
  ipcMain.handle(IPC.routinesMarkReviewed, (_e, runId: number): RoutinesPayload => {
    routinesService.markReviewed(runId)
    return routinesService.payload()
  })
  ipcMain.handle(IPC.routinesMarkAllReviewed, (): RoutinesPayload => {
    routinesService.markAllReviewed()
    return routinesService.payload()
  })
  ipcMain.handle(IPC.routinesAcceptItem, (_e, itemId: number): RoutinesPayload => {
    routinesService.acceptItem(itemId)
    return routinesService.payload()
  })
  ipcMain.handle(
    IPC.routinesDismissItem,
    (_e, itemId: number, resolution: CaseResolution): RoutinesPayload => {
      // A missing OR bogus resolution must reject rather than close a case with no (real)
      // explanation attached. IPC arguments are untyped at runtime — `resolution` is only
      // `CaseResolution` by annotation, not by anything the renderer is prevented from sending —
      // so a truthiness check alone lets an arbitrary non-empty string through.
      if (!resolution || !CASE_RESOLUTIONS.includes(resolution)) {
        throw new Error('Dismissing a draft requires a resolution reason')
      }
      routinesService.dismissItem(itemId, resolution)
      return routinesService.payload()
    }
  )

  // Consume-once read: App.tsx calls this on every mount (including the very first, freshly
  // created window) so it can land on the inbox without waiting on a push it might not be
  // listening for yet. Clearing the flag on read means a second window, or a later remount of the
  // same window, correctly sees nothing pending.
  ipcMain.handle(IPC.routinesConsumeFocusInbox, (): boolean => {
    const pending = pendingFocusInbox
    pendingFocusInbox = false
    return pending
  })

  // Scheduling, and this is the only correct moment to start it. `start()` runs its first tick
  // SYNCHRONOUSLY — that tick is the launch catch-up — so a run can begin on this very line.
  // It must therefore come after `reconcileInterruptedRuns` above (a catch-up run inserting a
  // `running` row before the reconcile would have that row rewritten as failed underneath it)
  // and after the handlers above (a run beginning against a half-registered host).
  //
  // A routine that has never run is anchored on the persisted `routine_anchors` row written the
  // first time it is seen with a live schedule (anchors.ts), NOT on this process's start — so a
  // routine saved hours into a session fires at its next natural occurrence rather than being
  // already overdue, and a long-interval one converges instead of receding on every launch.
  routineScheduler = new RoutineScheduler({
    store: routines,
    service: routinesService
  })
  routineScheduler.start()

  // After the scheduler, so the first menu it builds already reflects any catch-up run that the
  // synchronous first tick just queued.
  trayService = new TrayService({
    createTray: (image) => new Tray(image as Electron.NativeImage),
    buildMenu: (template) =>
      Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    icon: () => {
      // macOS wants a monochrome template image so the menu bar can invert it with the theme;
      // everywhere else renders the image as given.
      if (process.platform === 'darwin') {
        const img = nativeImage.createFromPath(trayTemplatePng)
        img.setTemplateImage(true)
        return img
      }
      return nativeImage.createFromPath(trayIconPng)
    },
    unreviewedCount: () => routinesService.payload().unreviewedCount,
    showWindow: () => showMainWindow(),
    showWindowAndFocusInbox: () => showMainWindowAndFocusInbox(),
    quit: () => app.quit()
  })
  trayService.start()

  // — modes —
  ipcMain.handle(IPC.modesAvailable, (_e, caseSlug: string) => {
    assertSlug(caseSlug)
    return availableModes(modeContextForCase(db, caseSlug))
  })

  // — review —
  // Composes here rather than in the renderer because the PR binding, the worktree path and
  // the session's provider all live in main. The composed text then goes out through the
  // ordinary agent send path, so a review run queues, cancels and mirrors like a typed message.
  // The handler body lives in reviewRunCompose.ts (thin wrapper here) so it is testable without
  // booting Electron; the driver resolution inside it mirrors AgentService's own exactly
  // (reviewFraming.ts's driverForSession — same `driverForInstance`/`resolveDriver` shape
  // AgentService is constructed with below).
  ipcMain.handle(
    IPC.reviewComposeRunPrompt,
    (_e, caseSlug: string, sessionId: number, layerIds: string[]) =>
      composeReviewRunPrompt(
        {
          db,
          getBinding,
          materialize: prMaterializer(argusHome, caseSlug),
          resolvePrompt,
          driverForInstance: (instanceId) =>
            resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
          resolveDriver: () => getActiveDriver(settingsService.get().agent)
        },
        caseSlug,
        sessionId,
        layerIds
      )
  )

  // Composes the two finding write-action turns (post a comment, apply + push) the same way —
  // main owns the binding and worktree path, and the composed text goes out through the
  // ordinary agent send path.
  ipcMain.handle(
    IPC.reviewComposeActionPrompt,
    (_e, caseSlug: string, sessionId: number, findingIds: number[], action: string) =>
      composeReviewActionPrompt(
        {
          db,
          argusHome,
          resolvePrompt,
          // ReviewWriteDeps.resolve is the seam findingForCase/resolveCommentTarget use for
          // their throw text; resolvePrompt is the one buildReviewActionPrompt uses. Both are
          // the same registry — pass both or half the strings ignore the user's overrides.
          resolve: resolvePrompt,
          driverForInstance: (instanceId) =>
            resolveInstanceDriver(settingsService.get().agent, instanceId).driver,
          resolveDriver: () => getActiveDriver(settingsService.get().agent)
        },
        caseSlug,
        sessionId,
        findingIds,
        action
      )
  )

  // Button-initiated comment post (Plan 6 §1, Task 4): main-owned mechanism, no model turn.
  ipcMain.handle(
    IPC.reviewPostFindingComment,
    (_e, slug: string, sessionId: number, findingId: number) => {
      assertSlug(slug)
      return agentService!.postFindingComment(slug, sessionId, findingId)
    }
  )

  // The PR worktree's current head, for the findings pane's stale-finding chip (Task 7b): a
  // finding's citation preview is pinned to `head_sha`, and this tells the renderer when that
  // no longer matches what's actually checked out.
  ipcMain.handle(IPC.reviewWorktreeHead, (_e, slug: string) => {
    assertSlug(slug)
    return prWorktreeHead({ db, argusHome }, slug)
  })

  // The companion's Analyze button. Same posture as the two above — main owns the binding and
  // the worktree path — but no framing deps: a CI triage turn is single-pass, so it never asks
  // which driver the session runs on.
  ipcMain.handle(
    IPC.reviewComposeCiPrompt,
    (_e, caseSlug: string, sessionId: number, checkName: string) =>
      composeCiTriagePrompt(
        { db, argusHome, resolvePrompt, resolve: resolvePrompt },
        caseSlug,
        sessionId,
        checkName
      )
  )

  // — case extras —
  ipcMain.handle(IPC.caseCost, (_e, caseSlug: string) => {
    return db
      .prepare(
        `SELECT COALESCE(SUM(t.input_tokens),0) AS inputTokens,
                COALESCE(SUM(t.output_tokens),0) AS outputTokens,
                COALESCE(SUM(t.cost_usd),0) AS costUsd
         FROM turns t JOIN cases c ON c.id = t.case_id WHERE c.slug = ?`
      )
      .get(caseSlug)
  })
  ipcMain.handle(IPC.caseReadFindings, (_e, caseSlug: string) => {
    const f = path.join(caseDir(argusHome, caseSlug), 'findings.md')
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
  })

  // — observability: metrics + findings —
  ipcMain.handle(IPC.metricsGlobal, (_e, q?: MetricsQuery) => globalMetrics(db, q))
  ipcMain.handle(IPC.metricsCase, (_e, caseSlug: string, q?: MetricsQuery) =>
    caseMetrics(db, caseSlug, q)
  )
  ipcMain.handle(IPC.usageStats, (_e, q?: { since?: string }) =>
    usageStats({
      db,
      argusHome,
      access: agentAccessStore.get(),
      hygiene: settingsService.get().memoryHygiene,
      since: q?.since
    })
  )
  ipcMain.handle(IPC.findingsList, (_e, caseSlug: string) => listFindings(db, argusHome, caseSlug))
  ipcMain.handle(IPC.findingsReview, (_e, id: number, state: ReviewState, reason?: unknown) => {
    // IPC arguments are untrusted: validate BEFORE the write so a malformed reason leaves the
    // finding in its previous state (spec 2026-10-25 §4.3). parseFindingRejectReason throws.
    if (!Number.isInteger(id)) throw new Error('findings:review: id must be an integer')
    const parsed = parseFindingRejectReason(reason)
    const row = reviewFinding(db, id, state, parsed, {
      onOverride: (r) => emitAttributions([r])
    })
    if (row) {
      // The review is already committed: a throwing hook must not turn it into an IPC failure.
      try {
        onFindingReviewed(row)
        reviewDelta.note(row)
      } catch (err) {
        console.error('[findings] post-review hooks failed', err)
      }
    }
    return row
  })
  ipcMain.handle(IPC.findingsUpdate, (_e, id: number, patch: unknown) => {
    // Untrusted args: validate BEFORE the write; parseHumanFindingPatch throws on any key but
    // role / causedBy (status is the agent's claim — no human editor). A refusal from
    // updateFinding is a one-line card message, never a stack.
    if (!Number.isInteger(id)) throw new Error('findings:update: id must be an integer')
    const parsed = parseHumanFindingPatch(patch)
    const res = updateFinding(db, argusHome, id, parsed, { actor: 'human' })
    if (!res.ok) throw new Error(describeUpdateRefusal(res.reason, res.existingRoot))
    // Spec §5.3: a human chain edit reaches the agent like a review does.
    try {
      reviewDelta.note(res.row, 'edit')
    } catch (err) {
      console.error('[findings] post-update hooks failed', err)
    }
    return res.row
  })
  ipcMain.handle(IPC.findingsClear, (_e, caseSlug: string, mode?: ModeId) => {
    assertSlug(caseSlug)
    // IPC args are untrusted: an unknown mode must not silently no-op or clear everything.
    if (mode !== undefined && mode !== 'investigation' && mode !== 'review')
      throw new Error(`Invalid mode: ${JSON.stringify(mode)}`)
    const kase = getCase(db, caseSlug)
    const res = clearFindings(db, argusHome, caseSlug, mode)
    if (kase) reviewDelta.clear(kase.id, mode)
    return res
  })
  ipcMain.handle(IPC.findingsDelete, (_e, id: number) => {
    const owner = db.prepare('SELECT case_id FROM findings WHERE id = ?').get(id) as
      { case_id: number } | undefined
    const res = deleteFinding(db, argusHome, id)
    if (owner) reviewDelta.forget(owner.case_id, id)
    return res
  })

  // — workspaces —
  ipcMain.handle(IPC.workspacesPick, async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  // Both link paths broadcast: linking/unlinking a repo changes which MODES are available
  // (review needs one), and the mode switcher caches that list — without a signal it keeps
  // offering a Review button the handler below then rejects. Same broadcast the repo chips
  // already consume.
  ipcMain.handle(IPC.workspacesLink, async (_e, caseSlug: string, repoPath: string) => {
    assertSlug(caseSlug)
    assertRepoPath(repoPath)
    const workspace = await linkWorkspace(db, argusHome, caseSlug, repoPath)
    // Counting lives HERE, not in linkWorkspace: `autoLinkDefaultRepo` calls that function
    // directly and must never count toward the promote threshold, or a repo that is already
    // a default would trip a prompt asking it to become one.
    recordLink(db, repoPath, caseSlug)
    broadcast(IPC.workspacesChanged, caseSlug)
    return {
      workspace,
      suggestDefault: shouldSuggestDefault(
        db,
        repoPath,
        settingsService.get().general.defaultRepos
      ),
      caseCount: caseCount(db, repoPath)
    }
  })
  ipcMain.handle(IPC.workspacesRecent, () => listRecent(db))
  ipcMain.handle(IPC.workspacesDismissPromote, (_e, repoPath: string) => {
    assertRepoPath(repoPath)
    dismissPromote(db, repoPath)
  })
  ipcMain.handle(IPC.workspacesSetDefault, (_e, repoPath: string) => {
    assertRepoPath(repoPath)
    const current = settingsService.get().general.defaultRepos
    const key = repoKey(repoPath)
    if (current.some((d) => repoKey(d) === key)) return
    settingsService.patch({ general: { defaultRepos: [...current, repoPath] } })
  })
  ipcMain.handle(
    IPC.workspacesUnlink,
    async (_e, caseSlug: string, repoPath: string, opts?: { force?: boolean }) => {
      // The checkout goes before the link does. A refusal (it holds work, the case is busy, the
      // tree is held open) comes back as a VALUE with the repository still linked: the repo
      // chip asks the user and calls again with `force`.
      // Validated first: the slug is joined onto a path below, and a forced call removes.
      assertSlug(caseSlug)
      assertRepoPath(repoPath)
      const res = await unlinkWorkspace(
        db,
        argusHome,
        caseSlug,
        repoPath,
        {
          isBusy: () => caseIsBusy(caseSlug),
          // Busy is asked again inside the repo lock: the wait for it can be long.
          remove: (dir, o) =>
            removeSoleOwnedWorktree(db, argusHome, caseSlug, dir, {
              ...o,
              isBusy: () => caseIsBusy(caseSlug)
            })
        },
        { force: opts?.force === true }
      )
      if (!res.unlinked) return res
      // Unlinking the last repo takes review mode away; a case left sitting in it would be
      // stranded with an unclickable switcher.
      await demoteIfModeUnavailable(db, argusHome, caseSlug, newSessionProvider())
      broadcast(IPC.workspacesChanged, caseSlug)
      return res
    }
  )
  ipcMain.handle(IPC.workspacesList, (_e, caseSlug: string) =>
    listWorkspaces(db, argusHome, caseSlug)
  )
  // — pull requests —
  // Unlike the workspaces:* handlers above (a known gap), every pr:* handler validates
  // the slug before it reaches the DB or the filesystem.
  // The handler body lives in prLink.ts (thin wrapper here) so the picker/manual parsing
  // split and the shared materialize+broadcast side effect are testable without booting
  // Electron. (Both paths run the same side effect now — see linkPrForCase's doc comment.)
  //
  // Only `binding` crosses the wire. `materialized` is a live Promise — not structured-
  // cloneable — and deliberately un-awaited: the checkout it stands for is a `git fetch` +
  // `worktree add` that the caller must not sit on. It re-broadcasts on its own (see
  // linkPrForCase), so nothing here has to chain onto it.
  ipcMain.handle(IPC.prLink, async (_e, caseSlug: string, input: string | PrRef) => {
    const { binding } = await linkPrForCase(
      {
        db,
        argusHome,
        materialize: prMaterializer(argusHome, caseSlug),
        release: releaseUnowned(caseSlug),
        broadcast: (slug) => broadcast(IPC.workspacesChanged, slug)
      },
      caseSlug,
      input
    )
    return binding
  })
  ipcMain.handle(IPC.prList, (_e, caseSlug: string) => {
    assertSlug(caseSlug)
    return listBindings(db, caseSlug)
  })
  ipcMain.handle(IPC.prStatusList, (_e, caseSlugs: string[]) =>
    readPrStatuses(db, Array.isArray(caseSlugs) ? caseSlugs : [])
  )
  ipcMain.handle(IPC.prStatusRefresh, async (_e, caseSlugs: string[]) => {
    const slugs = Array.isArray(caseSlugs) ? caseSlugs : []
    const out = await refreshPrStatuses({ db }, slugs)
    // Broadcast the slugs that actually changed, so a second window's dashboard repaints
    // without re-fetching. The payload is slugs, not statuses: every listener reads the cache.
    if (Object.keys(out).length > 0) broadcast(IPC.prStatusChanged, Object.keys(out))
    return out
  })
  // Body in prLink.ts, like pr:link. It validates the slug, drops the binding, then asks the
  // PR's checkout to leave, and RETURNS what happened to it: a checkout holding work is kept,
  // and the PR section has to be able to say so.
  ipcMain.handle(IPC.prUnlink, (_e, caseSlug: string, bindingId: number) =>
    unlinkPrForCase(
      {
        db,
        argusHome,
        release: releaseUnowned(caseSlug),
        broadcast: (slug) => broadcast(IPC.workspacesChanged, slug)
      },
      caseSlug,
      bindingId
    )
  )
  ipcMain.handle(IPC.prSearch, (_e, caseSlug: string) => {
    assertSlug(caseSlug)
    return searchPrsForCase({ db, providers: ticketProviders }, caseSlug)
  })
  ipcMain.handle(IPC.workspacesRefs, (_e, caseSlug: string) => {
    const cj = path.join(caseDir(argusHome, caseSlug), 'case.json')
    try {
      const data = JSON.parse(fs.readFileSync(cj, 'utf8')) as { workspaceRefs?: unknown }
      return Array.isArray(data.workspaceRefs) ? data.workspaceRefs : []
    } catch {
      return []
    }
  })
  ipcMain.handle(
    IPC.workspacesReadSnippet,
    (
      _e,
      caseSlug: string,
      repoName: string,
      relPath: string,
      start: number,
      end?: number,
      atSha?: string
    ) => {
      assertSlug(caseSlug)
      return readRepoSnippet(db, argusHome, caseSlug, repoName, relPath, start, end ?? start, atSha)
    }
  )
  ipcMain.handle(
    IPC.workspacesReadText,
    (_e, caseSlug: string, repoName: string, relPath: string, focusStart: number) => {
      assertSlug(caseSlug)
      return readRepoText(db, argusHome, caseSlug, repoName, relPath, focusStart)
    }
  )
  ipcMain.handle(IPC.graphBuild, (_e, repoPath: string, scope: string | null) =>
    codeGraph.build(repoPath, scope)
  )
  ipcMain.handle(IPC.graphStatus, (_e, repoPath: string) => codeGraph.status(repoPath))
  ipcMain.handle(IPC.graphInstall, () => codeGraph.installTool())

  // — case bundles (.arguscase) —
  ipcMain.handle(IPC.bundleExport, async (_e, caseSlug: string, includeTranscripts: boolean) => {
    const r = await dialog.showSaveDialog({
      defaultPath: `${caseSlug}.arguscase`,
      filters: [{ name: 'Argus case bundle', extensions: ['arguscase'] }]
    })
    if (r.canceled || !r.filePath) return null
    try {
      const manifest = await exportCase(
        db,
        argusHome,
        caseSlug,
        r.filePath,
        { includeTranscripts },
        { argusVersion: app.getVersion() }
      )
      return { ok: true as const, path: r.filePath, fileCount: manifest.files.length }
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  })
  ipcMain.handle(IPC.bundleInspect, async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Argus case bundle', extensions: ['arguscase'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    try {
      return { ok: true as const, inspection: await inspectBundle(db, argusHome, r.filePaths[0]) }
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  })
  ipcMain.handle(IPC.bundleImport, async (_e, zipPath: string, slug: string) => {
    try {
      return { ok: true as const, record: await importCase(db, argusHome, zipPath, slug) }
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  })

  // — files (case-dir explorer) —
  ipcMain.handle(IPC.filesList, (_e, slug: string) => {
    // Validate via listCaseFiles (unknown/invalid slugs throw) before a watcher
    // is ever started — an unknown or malicious slug must not leave one behind.
    const out = listCaseFiles(db, argusHome, slug)
    caseWatch.watch(slug)
    return out
  })
  ipcMain.handle(IPC.filesRead, (_e, slug: string, relPath: string) =>
    readCaseFile(argusHome, slug, relPath)
  )
  ipcMain.handle(IPC.filesOpen, (_e, slug: string, relPath: string) =>
    shell.openPath(resolveCasePath(argusHome, slug, relPath))
  )
  ipcMain.handle(IPC.filesReveal, (_e, slug: string, relPath?: string) => {
    if (relPath) shell.showItemInFolder(resolveCasePath(argusHome, slug, relPath))
    else {
      assertSlug(slug)
      void shell.openPath(caseDir(argusHome, slug))
    }
  })

  ipcMain.handle(IPC.casesDelete, async (_e, slug: string, opts?: { deleteArchive?: boolean }) => {
    assertSlug(slug)
    // BEFORE any side effect. `deleteCase` refuses a case that is mid-archive, but the two
    // steps below are irreversible: stopping the case's chats and tearing down its watcher and
    // then refusing would leave the user with dead sessions, no watcher, and no delete. Same
    // exported rule `deleteCase` itself enforces (caseService.ts), not a second copy of it.
    assertCaseDeletable(slug)
    // strict order: live sessions → watcher → DB/audit/filesystem (in deleteCase)
    await agentService!.stopAllForCase(slug)
    caseWatch.unwatch(slug)
    // `opts ?? {}` rather than `opts!`: every caller that predates archiving passes nothing, and
    // `deleteArchive` defaults to false there — deleting a case must not silently destroy an
    // archive bundle nobody asked about. deleteCase also REFUSES a case that is currently frozen
    // (mid-archive); that throw travels back through this handler's rejection to the delete
    // dialog's existing catch, which is where the user is already shown why a delete failed.
    // Read BEFORE deleteCase: afterwards no row says what this case owned, and the same
    // directories would read as orphans, which only ever leave when clean.
    const ownedWorktrees = caseWorktrees(db, argusHome, slug)
    deleteCase(db, argusHome, slug, opts ?? {})
    panelHost?.closeCase(slug)
    externalAppHost?.closeCase(slug)
    // Every window, not just the initiator: the delete dialog's `onDeleted()` callback reaches
    // only the window that opened it, and a second window showing this case must stop offering
    // it. See IPC.casesChanged.
    broadcast(IPC.casesChanged, slug)
    // LAST, once the sessions are stopped and the panels and external apps closed, so nothing of
    // the app's own still holds a tree. Forced: nothing owns these checkouts any more, and the
    // dialog named the ones that held work before the user confirmed. Never throws; a checkout
    // that would not leave is recorded in the audit and becomes an orphan for the boot sweep.
    await discardDeletedCaseWorktrees(db, argusHome, slug, ownedWorktrees)
  })

  // — archive / restore (a case's bulk moves to a verified bundle; its knowledge stays live) —
  //
  // Deliberately NOT the `stopAllForCase` that cases:delete opens with. Archiving works only on
  // a STABLE case: `liveWorkReason` REFUSES a case with work in progress rather than stopping that
  // work behind the user's back and sealing a bundle underneath it. See caseLiveWork.ts for why
  // the routine half of that check cannot be read off AgentService's session map. It is
  // check-then-act and does not pretend otherwise — the freeze `archiveCase` takes immediately
  // afterwards (caseFreeze.ts) is the actual safety property; this check is what turns the
  // common case into a sentence the user can act on instead of a race.
  ipcMain.handle(IPC.casesArchive, async (_e, slug: string) => {
    assertSlug(slug)
    const res = await archiveCase(
      db,
      argusHome,
      slug,
      { argusVersion: app.getVersion() },
      {
        liveWorkReason: () =>
          caseLiveWorkReason(db, slug, {
            // `busyCaseSlugsOf`, NOT a bare map over states(): an entry stays in the session
            // map long after its turn ends (there is no idle timer), so an unfiltered map would
            // refuse every case whose chat has ever been opened. Same `activeTurn` vocabulary
            // as getBusyOwners and the updater's isQuiet, defined once in caseLiveWork.ts.
            busyCaseSlugs: () => busyCaseSlugsOf(agentService!),
            // An external editor/terminal spawned into the case dir writes files with no
            // database handle, so neither assertCaseWritable nor the freeze can see it.
            openExternalApps: () =>
              (externalAppHost?.list(slug) ?? []).filter((a) => a.status === 'running')
          }),
        // WITHOUT force: only clean checkouts leave. One that holds work stays, still owned by
        // the archived case, and the result names it.
        releaseWorktrees: (s) =>
          releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, s), { measure: true })
      }
    )
    // Deliberately NO `caseWatch.unwatch(slug)` here, unlike cases:delete. A deleted case stops
    // existing, so its watcher is watching nothing; an ARCHIVED case keeps its directory,
    // `case.json`, `summary.md` and its RCA report, and stays open and viewable — so it keeps a
    // watcher for the writes that come AFTER this call — a scan, a drop, a restore.
    //
    // The watcher is NOT what shows the evidence and session trees disappearing: `suppress()`
    // inside `evidenceChangedB` below deliberately swallows exactly those removal events,
    // because they were our own writes and the staleness dot means "someone else changed the
    // folder". The renderer learns from the `evidence:changed` broadcast instead — `CaseFiles`
    // does a full reload of its list on it.
    //
    // Which is why that broadcast is not optional here. Archiving is the LARGEST evidence
    // mutation in the app — every evidence row for the case is gone — and `evidence:delete`, a
    // single-row delete, already announces itself. An archived case stays open and viewable, so
    // without this the evidence pane in this window and in every other one keeps rendering rows
    // whose files and database rows no longer exist.
    evidenceChangedB(slug)
    // And the `archived_at` flag itself, which no evidence event carries: the archived badge
    // and the write affordances a second window must stop offering.
    broadcast(IPC.casesChanged, slug)
    // Repo chips read worktree state, and a checkout may just have left.
    if (res.worktreesRemoved > 0) broadcast(IPC.workspacesChanged, slug)
    return res
  })

  ipcMain.handle(IPC.casesRestore, async (_e, slug: string) => {
    assertSlug(slug)
    // The real ingest queue, not a fresh one: restore hands back the evidence rows whose
    // extraction has to be re-run, and they must land in the same background queue whose
    // progress the renderer is already subscribed to.
    const res = await restoreCase(db, argusHome, slug, ingestQueue)
    // The mirror image of archive's announcement above: every evidence row is BACK, and the
    // case is writable again. Same two channels, for the same two reasons.
    evidenceChangedB(slug)
    broadcast(IPC.casesChanged, slug)
    return res
  })

  /**
   * Size of the case's archive bundle on disk, in bytes, or null when there is no bundle there.
   *
   * Exists for the delete confirmation (spec §7: a confirmation that does not name what it
   * destroys is not a confirmation — the checkbox/choice "states the bundle's actual size").
   * `CaseRecord` carries `archivePath` but no size, and a size stored on the row would be a
   * second representation of a fact that lives on the filesystem and can change under us.
   *
   * `bundleBytes` is the SAME helper `deleteCase` derives the deletion audit's `archiveBytes`
   * from, and the path comes from the same `caseArchivePath(argusHome, slug)` that call uses —
   * so the number the dialog names and the number the audit records cannot drift. Null covers
   * every "no honest number" case (never archived, bundle moved or deleted behind our back, stat
   * failure); the renderer degrades to copy that names no size rather than rendering "undefined".
   */
  ipcMain.handle(IPC.casesArchiveSize, (_e, slug: string) => {
    assertSlug(slug)
    return bundleBytes(caseArchivePath(argusHome, slug))
  })

  // — repository checkouts (<argusHome>/worktrees) —
  // A checkout is always addressed by its directory NAME, and `findWorktree` only ever compares
  // that name with what it read off the directory, so nothing a renderer sends becomes a path.
  ipcMain.handle(IPC.worktreesList, () =>
    describeWorktrees(listWorktrees(db, argusHome), { isCaseBusy: caseIsBusy })
  )
  ipcMain.handle(IPC.worktreesForCase, (_e, slug: string) => {
    assertSlug(slug)
    return describeWorktrees(caseWorktrees(db, argusHome, slug), { isCaseBusy: caseIsBusy })
  })
  ipcMain.handle(IPC.worktreesSize, (_e, name: string) => {
    const entry = findWorktree(db, argusHome, name)
    return entry ? worktreeBytes(entry.dir) : null
  })
  ipcMain.handle(IPC.worktreesRemove, async (_e, name: string, opts?: { force?: boolean }) => {
    const owners = findWorktree(db, argusHome, name)?.owners ?? []
    const outcome = await removeNamedWorktree(db, argusHome, name, {
      force: opts?.force === true,
      isCaseBusy: caseIsBusy
    })
    // Repo chips read worktree state; tell the cases whose checkout just left.
    if (outcome.result === 'removed') {
      for (const slug of new Set(owners.map((o) => o.caseSlug))) {
        broadcast(IPC.workspacesChanged, slug)
      }
    }
    return outcome
  })
  ipcMain.handle(IPC.worktreesReveal, (_e, name: string) => {
    const entry = findWorktree(db, argusHome, name)
    if (entry) void shell.openPath(entry.dir)
  })

  // Fire-and-forget telemetry from a UI event, and silent on an unknown slug BY DESIGN (see
  // touchCaseOpened): a stamp on `last_opened_at` is not something to interrupt the user about,
  // so this must never become an error dialog in the renderer. `assertSlug` still runs — a
  // malformed slug is a bug on the calling side, not a missing row.
  ipcMain.handle(IPC.casesTouchOpened, (_e, slug: string) => {
    assertSlug(slug)
    touchCaseOpened(db, slug)
  })

  // — case-close distillation (part 3a) —
  ipcMain.handle(IPC.distillStatus, (_e, slug: string) => distillQueue.statusFor(slug))
  ipcMain.handle(IPC.distillNeedsRun, (_e, slug: string) => needsDistillRun(db, distillQueue, slug))
  ipcMain.handle(IPC.distillRetry, (_e, jobId: number) => distillQueue.retry(jobId))
  // Routed through reconcileAndEnqueue, not a bare enqueue() call: redistilling from the
  // case-actions menu can race a stale renderer row (see CaseAnchor's epoch guard) or a
  // swallowed broadcast, either of which could otherwise reach here for a slug that already has
  // an in-flight job — see reconcileAndEnqueue's doc comment in queue.ts. (The guard now lives
  // inside DistillQueue.enqueue() itself, so this call would be safe either way, but the named
  // wrapper documents the intent at this call site the same way it does at onCaseClosed.)
  ipcMain.handle(IPC.distillRedistill, (_e, slug: string) =>
    reconcileAndEnqueue(distillQueue, slug, {
      attribution: settingsService.get().distill.attribution.default
    })
  )
  ipcMain.handle(IPC.distillCancel, (_e, jobId: number) => distillQueue.cancel(jobId))
  // Read channels are dev-only: their only consumers are the dev runs browser and the dev
  // Prompts page. The preload is reachable from the devtools console regardless of what the
  // renderer renders, so main refuses rather than trusting it (same posture as devPrompts*).
  ipcMain.handle(IPC.distillRuns, (_e, slug: string) => {
    assertDevTools(devTools)
    return distillQueue.listRuns(slug)
  })
  ipcMain.handle(IPC.distillRun, (_e, jobId: number) => {
    assertDevTools(devTools)
    return readRunDetail(db, jobId, {
      currentTarget: (type, name) =>
        type === 'reference-edit'
          ? (buildReferencesIndex(argusHome).find((x) => x.name === name)?.content ?? null)
          : (skillsIndexForDistill().find((s) => s.name === name)?.content ?? null)
    })
  })
  ipcMain.handle(IPC.distillRunsAll, (_e, limit?: number) => {
    assertDevTools(devTools)
    return distillQueue.listAllRuns(limit)
  })
  ipcMain.handle(IPC.distillDryRun, (_e, slug: string, ignorePriorProposals: boolean) => {
    // Spend-incurring like a real run (see queue.ts's dry-run finish comment), and both its
    // callers (the case-menu row, the runs view popover) are already dev-only — refuse the same
    // way the read channels above do, so the preload can't be used to trigger spend from outside
    // dev tools.
    assertDevTools(devTools)
    return distillQueue.enqueueDryRun(slug, { ignorePriorProposals })
  })

  // — defect corpus —
  ipcMain.handle(IPC.defectsSearch, (_e, req: CorpusSearchInput) => defectCorpus.searchAll(req))
  ipcMain.handle(IPC.defectsTest, (_e, id: string) => defectCorpus.test(id))
  ipcMain.handle(IPC.defectsSyncNow, (_e, id: string) => defectCorpus.syncNow(id))
  ipcMain.handle(IPC.defectsSyncStatus, (_e, id: string) => defectCorpus.syncStatus(id))
  ipcMain.handle(IPC.defectsGetConfig, (_e, id: string) => defectCorpus.getConfig(id))
  ipcMain.handle(IPC.defectsPutConfig, (_e, id: string, cfg: CorpusAdminConfig) =>
    defectCorpus.putConfig(id, cfg)
  )
  ipcMain.handle(IPC.defectsJqlPreview, (_e, id: string, jql: string) =>
    defectCorpus.jqlPreview(id, jql)
  )

  // — unified related history —
  const relatedHistory = new RelatedHistoryService({
    db,
    defectCorpus,
    localCasesEnabled: () => settingsService.get().general.relatedIncludeLocalCases
  })
  ipcMain.handle(IPC.relatedSearch, (_e, input: unknown) =>
    // IPC args are untrusted: one chokepoint validates and normalizes the whole
    // payload (slug, limit clamp, mode enum, filter shape) before it can reach a
    // SQL path or a corpus request body — see relatedHistory/input.ts.
    relatedHistory.search(validateRelatedSearchInput(input))
  )
  ipcMain.handle(IPC.relatedDefect, (_e, sourceId: string, key: string) => {
    // Same posture: an IPC arg is untrusted input, not a typed guarantee.
    if (typeof sourceId !== 'string' || sourceId.length === 0) {
      throw new Error(`Invalid source id: ${JSON.stringify(sourceId)}`)
    }
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error(`Invalid defect key: ${JSON.stringify(key)}`)
    }
    return defectCorpus.getDefect(sourceId, key)
  })
  // No arguments to validate — a pure read of configured-source capabilities.
  ipcMain.handle(IPC.relatedSources, () => relatedHistory.sources())
  ipcMain.handle(
    IPC.relatedAttachEvidence,
    async (_e, caseSlug: string, sourceId: string, key: string) => {
      // Same posture as relatedDefect: an IPC arg is untrusted input. `key` gets a
      // second, stricter check inside attachCorpusEvidence, because it reaches a
      // filename there — this one only rejects the obviously malformed.
      assertSlug(caseSlug)
      if (typeof sourceId !== 'string' || sourceId.length === 0) {
        throw new Error(`Invalid source id: ${JSON.stringify(sourceId)}`)
      }
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error(`Invalid defect key: ${JSON.stringify(key)}`)
      }
      caseWatch.suppress(caseSlug) // our own write must not light the staleness dot
      const res = await attachCorpusEvidence(
        { db, argusHome, detection, queue: ingestQueue, defectCorpus },
        caseSlug,
        sourceId,
        key
      )
      // Refresh the case's evidence list only when something actually landed.
      if (res.ok && !res.deduped) evidenceChangedB(caseSlug)
      return res
    }
  )

  // — case RCA reports (part 3a-N) —
  ipcMain.handle(IPC.rcaGenerate, (_e, slug: string) => {
    assertSlug(slug)
    return rcaJobs.generate(slug)
  })
  ipcMain.handle(IPC.rcaStatus, (_e, slug: string) => rcaJobs.statusFor(slug))
  ipcMain.handle(
    IPC.rcaConfirm,
    (
      _e,
      slug: string,
      jobId: number,
      assignments: RoleAssignment[],
      edited: RcaDraft,
      dropped?: RcaDroppedSections
    ) => {
      // Validate BEFORE rcaJobs.confirm touches any state (role writes, artifact files) —
      // a malformed/stale renderer payload must never reach applyReportRoles. `dropped` needs
      // no gate of its own: `confirm` coerces each report's list with `toIdSet`, exactly as the
      // preview handler does, so a malformed value renders as "nothing dropped".
      const validated = validateRcaDraft(edited)
      return rcaJobs.confirm(slug, jobId, assignments, validated, dropped)
    }
  )
  ipcMain.handle(IPC.rcaPost, (_e, slug: string) =>
    postRcaReport(
      {
        db,
        argusHome,
        settings: () => settingsService.get(),
        callTool: (instanceId, name, args) => mcpService.callTool(instanceId, name, args),
        uploadAttachment: (key, filename, content) =>
          atlassian.uploadAttachment(key, filename, content),
        resolveRovoInstanceId: () => {
          const id = rovoInstanceId(connectorRegistry.get())
          if (!id)
            throw new AtlassianError(
              'not-configured',
              'No Atlassian connector configured — add the Atlassian Rovo preset in Settings → Connectors.'
            )
          return id
        },
        siteUrl: () => {
          const id = rovoInstanceId(connectorRegistry.get())
          return id ? atlassian.resolveSiteUrl(id) : Promise.resolve(null)
        },
        // Read per post, after resolveRovoInstanceId (post.ts orders it so a missing connector
        // reports not-configured first). Re-authorizing onto v2 switches with no restart.
        transport: () => atlassianCreds().transport ?? 'rest',
        rovoTool: rovoToolCaller(rovoSessions),
        providers: ticketProviders
      },
      slug
    )
  )
  // Pure render, no persistence: the panel calls this on every draft edit to keep the
  // Exec/Tech preview tabs live before the user confirms anything. Mirrors the meta shape
  // `RcaJobs.confirm` builds from `getCase` (see jobs.ts) — kept in sync by hand since this
  // is the one other call site that needs it.
  //
  // Renders under the newest job's SNAPSHOTTED template, matching what `confirm` will write.
  // Reading live settings here would make the preview disagree with the artifact whenever the
  // user edited the template after generating.
  //
  // `dropped` is keyed per report ({ exec?, tech? }), not shared. The default ids are globally
  // unique (`exec-impact` vs `tech-impact`), but nothing stops a user template from reusing an
  // id across the two lists, and a shared set would then strip a section from one report because
  // the user dropped its same-named counterpart in the other.
  ipcMain.handle(
    IPC.rcaRenderPreview,
    (_e, slug: string, edited: RcaDraft, dropped?: RcaDroppedSections) => {
      const validated = validateRcaDraft(edited)
      const kase = getCase(db, slug)
      if (!kase) throw new Error(`Unknown case: ${slug}`)
      const meta: CaseRcaInput['caseMeta'] = {
        slug: kase.slug,
        title: kase.title,
        jiraKey: kase.jiraKey,
        resolution: kase.resolution,
        tags: kase.tags,
        createdAt: kase.createdAt,
        ticketProvider: kase.ticketProvider
      }
      const row = db
        .prepare(
          `SELECT template_snapshot FROM rca_jobs WHERE case_slug = ? ORDER BY id DESC LIMIT 1`
        )
        .get(slug) as { template_snapshot: string | null } | undefined
      const template = templateFromSnapshot(row?.template_snapshot)
      const execOpts = { template, dropped: toIdSet(dropped?.exec) }
      const techOpts = { template, dropped: toIdSet(dropped?.tech) }
      return {
        exec: renderExecReport(validated, meta, execOpts),
        tech: renderTechReport(validated, meta, techOpts)
      }
    }
  )
  ipcMain.handle(IPC.rcaReadMarkdown, (_e, slug: string) => {
    if (!getCase(db, slug)) throw new Error(`Unknown case: ${slug}`)
    return readReportMarkdown(argusHome, slug)
  })

  // `kind` is narrowed to the two literals before it reaches `artifacts.ts`, which maps them to
  // a closed set of filenames — no value from the renderer can name a path.
  ipcMain.handle(IPC.rcaSaveMarkdown, (_e, slug: string, kind: unknown, body: unknown) => {
    if (!getCase(db, slug)) throw new Error(`Unknown case: ${slug}`)
    if (kind !== 'exec' && kind !== 'tech') throw new Error(`invalid report kind: ${String(kind)}`)
    if (typeof body !== 'string') throw new Error('report body must be a string')
    writeReportMarkdown(db, argusHome, slug, kind, body)
  })

  ipcMain.handle(IPC.rcaHandEdited, (_e, slug: string) => {
    if (!getCase(db, slug)) throw new Error(`Unknown case: ${slug}`)
    return handEditedReports({ db, argusHome }, slug)
  })

  // Public-repo warning probe for the RCA post confirm dialog. null for anything that isn't a
  // github-provider case with a linked issue — the renderer falls back to the Jira confirm copy.
  ipcMain.handle(IPC.ticketVisibility, async (_e, slug: string) => {
    const kase = getCase(db, slug)
    if (!kase?.jiraKey || kase.ticketProvider !== 'github') return null
    const [ownerRepo] = kase.jiraKey.split('#')
    try {
      const out = await defaultGhRunner('gh', ['repo', 'view', ownerRepo, '--json', 'visibility'], {
        timeoutMs: GH_TIMEOUT_MS
      })
      return (JSON.parse(out) as { visibility: string }).visibility
    } catch {
      // Unknown visibility must read as "cannot confirm this is private", never as private.
      return 'UNKNOWN'
    }
  })

  // — skills —
  const skillsPayload = (): SkillsPayload => ({
    skills: resolveSkills(argusHome, agentAccessStore.get()).map((s) => ({
      name: s.name,
      tier: s.tier,
      description: s.description,
      enabled: s.enabled,
      shadows: s.shadows,
      shadowDiverged:
        s.tier === 'user' && s.shadows.includes('hivemind')
          ? userSkillShadowDiverged(argusHome, s.name)
          : false,
      author: s.author
    }))
  })
  ipcMain.handle(IPC.skillsList, () => skillsPayload())
  ipcMain.handle(IPC.skillsDeleteUser, (_e, name: string) => {
    deleteUserSkill(argusHome, name, { db })
    return skillsPayload()
  })
  ipcMain.handle(IPC.skillsRead, (_e, name: string) => readSkill(argusHome, name))
  ipcMain.handle(
    IPC.skillsWrite,
    async (_e, name: string, content: string, baseHash: string | null) => {
      const hash = writeUserSkill(argusHome, name, content, baseHash, await identity())
      const payload = skillsPayload()
      // the writer may be the editor window; every other window learns the list changed here
      broadcast(IPC.skillsChanged, payload)
      return { ...payload, hash }
    }
  )
  // Sibling files (spec §6). Each handler re-derives the skill's tier from disk inside the
  // service — the editor's disabled buttons are an affordance, this is the boundary. Every
  // mutating handler re-broadcasts `skills:changed` for the same reason `skillsWrite` does: a
  // stale tier map in another window leaves a tab wrongly read-only.
  ipcMain.handle(IPC.skillsListFiles, (_e, name: string) => listSkillFiles(argusHome, name))
  ipcMain.handle(IPC.skillsReadFile, (_e, name: string, relPath: string) =>
    readSkillFile(argusHome, name, relPath)
  )
  ipcMain.handle(
    IPC.skillsWriteFile,
    async (_e, name: string, relPath: string, content: string, baseHash: string | null) => {
      const id = await identity()
      const result = saveSkillFile(
        { argusHome, db, reviewedBy: id?.name ?? null },
        name,
        relPath,
        content,
        baseHash
      )
      broadcast(IPC.skillsChanged, skillsPayload())
      return result
    }
  )
  ipcMain.handle(IPC.skillsDeleteFile, (_e, name: string, relPath: string) => {
    deleteSkillFileReviewed({ argusHome, db }, name, relPath)
    broadcast(IPC.skillsChanged, skillsPayload())
  })
  ipcMain.handle(IPC.skillsRenameFile, (_e, name: string, from: string, to: string) => {
    renameSkillFileReviewed({ argusHome, db }, name, from, to)
    broadcast(IPC.skillsChanged, skillsPayload())
  })

  ipcMain.handle(IPC.skillsFork, async (_e, name: string, newName?: string) => {
    const created = forkSkill(argusHome, name, newName, await identity(), { db })
    const payload = skillsPayload()
    // Mirrors `skillsWrite` above, and `hivemindClaimReference`'s `refsyncChanged` below: a fork
    // changes the tier of a skill OTHER windows are showing, and the editor window decides
    // read-only from that tier. Without this the editor's tier map stays stale, so a
    // fork-in-place (the dialog's default — same name) leaves the user's own new copy mounted
    // READ-ONLY until the app restarts: they can make a copy and then cannot edit it.
    broadcast(IPC.skillsChanged, payload)
    return { name: created, skills: payload.skills }
  })
  ipcMain.handle(IPC.skillsImportScan, (_e, source: SkillImportSource) =>
    scanClaudeSkills(argusHome, source)
  )
  ipcMain.handle(IPC.skillsImportApply, async (_e, items: SkillImportItem[]) => {
    const results = importSkills(argusHome, items, await identity())
    const payload = skillsPayload()
    broadcast(IPC.skillsChanged, payload)
    return { results, payload }
  })

  // — authoring assist (skill/reference editor Draft + Improve) —
  ipcMain.handle(
    IPC.authoringDraft,
    async (_e, req: AuthoringRequest): Promise<AuthoringResult> => ({
      content: await draftAsset(req, headlessRun, resolvePrompt)
    })
  )
  ipcMain.handle(
    IPC.authoringImprove,
    async (_e, req: AuthoringRequest): Promise<AuthoringResult> => ({
      content: await improveAsset(req, headlessRun, resolvePrompt)
    })
  )

  // — editor window —
  ipcMain.handle(EDITOR_IPC.open, (_e, req: EditorOpenRequest) => {
    editorWindowService?.open(req)
  })
  ipcMain.on(EDITOR_IPC.dirtyState, (_e, count: number) => {
    editorWindowService?.setDirtyCount(count)
  })
  ipcMain.on(EDITOR_IPC.closeResponse, (_e, allow: boolean) => {
    editorWindowService?.resolveClose(allow)
  })
  ipcMain.on(EDITOR_IPC.draftChanged, (_e, change: DraftChange) => {
    draftStore?.queue(change)
  })
  ipcMain.handle(EDITOR_IPC.draftRead, (_e, ref: DraftRef) => draftStore?.read(ref) ?? null)
  ipcMain.handle(EDITOR_IPC.draftDiscard, (_e, ref: DraftRef) => {
    draftStore?.discard(ref)
  })
  ipcMain.handle(EDITOR_IPC.draftList, () => draftStore?.list() ?? [])
  ipcMain.handle(EDITOR_IPC.draftAdopt, (_e, req: DraftAdoptRequest) => {
    return draftStore?.adopt(req.legacy, req.change) ?? false
  })

  ipcMain.on(EDITOR_IPC.tabsChanged, (_e, tabs: PersistedTabs) => {
    pendingTabs = tabs
    if (tabsTimer) clearTimeout(tabsTimer)
    tabsTimer = setTimeout(() => flushTabs?.(), 1000)
  })

  ipcMain.handle(EDITOR_IPC.corpus, () => editorCorpus.list())
  ipcMain.handle(EDITOR_IPC.findReferences, (_e, req: FindReferencesRequest) =>
    editorCorpus.findReferences(req)
  )

  // — hivemind (spec §2.3) —
  const hivemind = new HivemindService({
    argusHome,
    repo: () => settingsService.get().hivemind.repo
  })
  notifyHiveReferenceDeleted = (file) => hivemind.noteReferenceDeleted(file)
  ipcMain.handle(IPC.hivemindGet, () => hivemind.payload())
  ipcMain.handle(IPC.hivemindCheck, () => hivemind.check())
  ipcMain.handle(IPC.hivemindSync, () => hivemind.sync())
  ipcMain.handle(
    IPC.hivemindInstall,
    async (
      _e,
      kind: 'skill' | 'reference',
      name: string,
      opts?: { overwriteLocalEdits?: boolean }
    ) =>
      withUpdateLock(async () => {
        const p = await hivemind.install(kind, name, opts)
        // Every failure path in `hivemind.install` throws (see Task 8's dead-branch removal), so
        // reaching here means the write landed — same "manual path never triggers a survey" gap
        // as the pack apply handler above (Finding 2, whole-branch review).
        forgetHooks.hiveInstalled(kind, name)
        if (kind === 'skill') {
          // install implies intent → clear any lingering disable override (sparse store keeps only false)
          agentAccessStore.patch({ skills: { [`hivemind/${name}`]: true } })
          broadcast(IPC.skillsChanged, skillsPayload())
        } else {
          // Downloading a reference writes into the references dir, exactly as uninstalling one
          // deletes from it — and the Library's list is a renderer-side mirror that fetches ONCE
          // and is only updated by this broadcast (referenceSyncStore.start() is idempotent). Its
          // absence is why a reference removed here and then re-downloaded never came back until
          // the window reloaded: the remove broadcast, the download did not.
          referencesChanged()
        }
        return p
      })
  )
  ipcMain.handle(IPC.hivemindUninstallSkill, async (_e, name: string) => {
    const p = await hivemind.uninstallSkill(name)
    // drop the enablement override entirely; a future re-install starts enabled again
    agentAccessStore.patch({ skills: { [`hivemind/${name}`]: null } })
    // Uninstalling a held-back skill must clear its hold too, or the badge keeps counting an item
    // with no row anywhere left to render its reason (Important 3, whole-branch review). Same key
    // format `hiveAdapter.ts`'s `survey()` builds (`declineKey(it.kind, it.name)`).
    forgetHooks.hiveUninstalled('skill', name)
    broadcast(IPC.skillsChanged, skillsPayload())
    return p
  })
  ipcMain.handle(IPC.hivemindUninstallReference, async (_e, name: string) => {
    const p = await hivemind.uninstallReference(name)
    forgetHooks.hiveUninstalled('reference', name)
    referencesChanged()
    return p
  })
  ipcMain.handle(IPC.hivemindClaimReference, async (_e, name: string) => {
    const p = await hivemind.claimReference(name, await identity())
    referencesChanged()
    return p
  })
  ipcMain.handle(IPC.hivemindDiff, (_e, kind: 'skill' | 'reference', name: string) =>
    hivemind.diff(kind, name)
  )
  ipcMain.handle(IPC.hivemindLocalDivergence, (_e, name: string) => hivemind.localDivergence(name))
  ipcMain.handle(IPC.hivemindPushPreview, (_e, kind: 'skill' | 'reference', name: string) =>
    hivemind.pushPreview(kind, name)
  )
  ipcMain.handle(
    IPC.hivemindPush,
    async (_e, kind: 'skill' | 'reference', name: string, title: string) =>
      hivemind.push(kind, name, title, await identity())
  )
  ipcMain.handle(IPC.hivemindPushStatus, async (_e, kind: 'skill' | 'reference', name: string) =>
    hivemind.pushStatus(kind, name, await identity())
  )
  ipcMain.handle(IPC.hivemindPushExecutables, (_e, name: string) =>
    executableAssetsOf(argusHome, name)
  )
  ipcMain.handle(IPC.hivemindInitPreview, () => hivemind.initPreview())
  ipcMain.handle(IPC.hivemindInit, () => hivemind.init())

  // — keep everything up to date (spec 2026-08-20) —
  // Hoisted into a named const, rather than inlined at each of its two call sites below, so the
  // service and `registerCurrencyIpc` share the SAME instance: two separate `CurrencyAnchorStore`
  // objects over the same file would mean the first-run notice's flag is written to one and read
  // from the other, and the notice would never actually stop reappearing.
  const anchorsStore = new CurrencyAnchorStore(
    new JsonFileStore(path.join(configDir(argusHome), 'currency.json'))
  )
  // Wraps `anchorsStore` with an in-memory "broadcast sent, awaiting ack" latch (Fix wave 1):
  // the persisted flag alone is set asynchronously, by the renderer's ack IPC round trip, so two
  // `applyPending` batches finishing back-to-back can both read it as unset and both broadcast.
  // See adoptionBroadcastGate.ts.
  const adoptionGate = createAdoptionBroadcastGate({
    anchors: anchorsStore,
    broadcast: (count) => broadcast(IPC.currencyAdopted, count)
  })
  currency = new CurrencyService({
    adapters: [
      createCoreAdapter({ service: coreUpdater }),
      createPacksAdapter({
        updates: packUpdates,
        // Deliberately NOT `listInstalledPacks`: that is async purely because it awaits
        // `binaries.probe()` for the Packs page's binary chips, which this adapter does not
        // need — and `installed()` is a synchronous dep. This reproduces its id-union over the
        // two sync sources, minus that function's `.sort()` — harmless here, since `survey()`
        // folds the result into a `Map` and order never survives that.
        installed: () => {
          const versions = packsState.list()
          const loaded = new Map(packRegistry.packs().map((p) => [p.id, p]))
          return [...new Set([...Object.keys(versions), ...loaded.keys()])].map((id) => ({
            id,
            displayName: loaded.get(id)?.manifest.displayName ?? id,
            installedVersion: versions[id] ?? null
          }))
        },
        // Mirrors the `packsCheckUpdates` IPC handler exactly: without this, `survey()`'s own
        // `checkAll()` (run on every Settings→Packs mount via `surveyNow('packs')`) is a dead
        // end — `packUpdateStatuses` never changes and the "update available" badge never lights
        // up on its own.
        onSurveyed: (statuses) => {
          packUpdateStatuses = statuses
          broadcast(IPC.packsChanged, undefined)
        },
        // Mirrors what the manual `packsApplyUpdate` handler does with `packsTouched` after a
        // `ready` apply (see `withUpdateLock`'s handler above) — without this, an install this
        // adapter performs (auto, or the Packs page's "Check for pack updates" button routed
        // through `currency.surveyNow('packs', true)`) writes to disk and flips the row to
        // up-to-date with no "relaunch to finish" prompt, since `relaunchRequired` is driven
        // entirely by `packsTouched.size` (Important 5, whole-branch review).
        //
        // Also broadcasts `packsChanged`, matching the hive adapter's `onInstalled` below — without
        // it, a background-tick install (no caller left to `await currency.surveyNow(...)` and
        // `refresh()` afterwards, unlike the manual paths) leaves the Packs page showing the old
        // `installedVersion` and no relaunch banner until the user navigates away and back.
        onInstalled: (id) => {
          packsTouched.add(id)
          broadcast(IPC.packsChanged, undefined)
        }
      }),
      createHiveAdapter({
        service: hivemind,
        // Mirrors the broadcasts `hivemindInstall` performs after a successful manual install —
        // but deliberately NOT its `agentAccessStore.patch(...)` clear. That patch exists because
        // a person clicking Install is unambiguous intent to have the skill enabled. An automatic
        // mirror adoption running unattended at 3am carries no such intent: it is "keep bytes
        // current", not "the user asked for this skill". Silently re-enabling a skill someone
        // explicitly disabled — as a side effect of the background poll picking up an upstream
        // update to it — would be a surprising, security-relevant override of a deliberate choice.
        // So the auto path only makes the new/updated content visible; it never touches the
        // enablement override.
        onInstalled: (kind) => {
          if (kind === 'skill') {
            broadcast(IPC.skillsChanged, skillsPayload())
          } else {
            referencesChanged()
          }
        },
        // `hivemind.sync()` (called at the top of survey()) writes `lastSynced` — and, on a repo
        // change, wipes the clone and pins — into the same state file `install()` read-modify-
        // writes. Route it through the same lock the manual Update/Install handlers use, so an
        // auto-survey's write can never land between a manual install's read and write and drop
        // the pin it just set. `withUpdateLock` is safe to close over here even though `currency`
        // (its forward ref) is still null at this point in construction: `sync()` only runs later,
        // on a tick, by which time the assignment below has completed.
        withLock: withUpdateLock
      })
    ],
    anchors: anchorsStore,
    // Read live, never captured: the user can flip the switch at any moment.
    autoEnabled: () => settingsService.get().updates.auto,
    // Gates DISK WRITES only, and only for packs/hive: `CurrencyService.applyPending` drains core
    // candidates unconditionally, never through this function, because a core download writes
    // only into electron-updater's cache — nothing the running app reads.
    //
    // `agentService` is a nullable forward ref in this file, so an app that has not built it yet
    // reads as quiet — correct: with no agent service there is no turn in flight.
    isQuiet: () =>
      (agentService?.states() ?? []).every((s) => !s.activeTurn) &&
      !routinesService.isRunning() &&
      ingestQueue.isIdle(),
    // Broadcast only; the flag is set by the RENDERER once it has actually shown the notice.
    // `noticeStore` renders only inside the case header, so a notice pushed with no case open is
    // silently dropped — setting the flag here would consume the one chance to show it. Routed
    // through `adoptionGate` rather than checking `anchorsStore.firstMirrorNoticeShown()`
    // directly, so two batches completing before the renderer's ack lands still produce one
    // broadcast, not two.
    onAdopted: adoptionGate.onAdopted
  })
  registerCurrencyIpc({
    handle: (channel, fn) =>
      ipcMain.handle(channel, (_e, ...args) => (fn as (...a: unknown[]) => unknown)(...args)),
    broadcast,
    service: currency,
    // The wrapped anchors, not `anchorsStore` directly: `currencyAckAdopted`'s handler calls
    // `markFirstMirrorNoticeShown()` through this, which is what clears `adoptionGate`'s
    // in-memory latch in addition to persisting the flag.
    anchors: adoptionGate.anchors,
    pendingAdopted: adoptionGate.pendingCount
  })
  // Beside the `updates.channel` subscriber above: without this, flipping "Keep everything up to
  // date" off produced silence rather than a visible answer (Critical 1, whole-branch review) —
  // `payload().auto` only ever reached a subscriber via a survey or an apply, and turning auto OFF
  // stops surveys, so the TopBar badge and the Settings nav dots kept showing the LAST payload's
  // (stale) `auto: true` for the rest of the session. `createAutoChangeWatcher` is the tested half
  // (`main/index.ts` has no test harness); this closure just wires it to the live setting and to
  // `currency.republish()`.
  const autoWatcher = createAutoChangeWatcher({
    getAuto: () => settingsService.get().updates.auto,
    onChange: () => currency?.republish()
  })
  settingsService.subscribe(() => autoWatcher.check())
  // 45s: late enough to keep boot cheap and to avoid racing the core boot check.
  setTimeout(() => currency?.start(), 45_000).unref()

  // — proposals (spec §2.4) —
  ipcMain.handle(IPC.proposalsList, () => ({ proposals: listProposals(argusHome) }))
  ipcMain.handle(
    IPC.proposalsAccept,
    async (_e, file: string, editedContent?: string, editedFiles?: Record<string, string>) => {
      // Resolve identity FIRST, then read the record and accept with no await in between: the
      // record the score describes is then the one acceptProposal's own listProposals sees in the
      // same tick (an await between the two would let a re-distill rewrite the file under us).
      // The score is emitted only after the accept succeeded (a throw from acceptProposal
      // propagates and nothing is emitted).
      const who = await identity()
      const p = listProposals(argusHome).find((x) => x.file === file)
      const accepted = acceptProposal(argusHome, file, {
        db,
        editedContent,
        editedFiles,
        identity: who
      })
      if (p) emitProposalOutcome(p, 'accept', { edited: isEditedAccept(p.content, editedContent) })
      // A reference-edit proposal WRITES a reference — it is how an agent's durable knowledge
      // gets into the library — but this handler never signalled it, so both the Library list and
      // INDEX.md stayed as they were until something else happened to fire.
      if (accepted.kind === 'reference') referencesChanged()
      return { proposals: listProposals(argusHome), accepted }
    }
  )
  ipcMain.handle(IPC.proposalsReject, (_e, file: string, reason?: RejectReason) => {
    // Read the record BEFORE rejectProposal archives it (spec §4.7 implicit override).
    const p = listProposals(argusHome).find((x) => x.file === file)
    rejectProposal(argusHome, file, reason)
    if (p) {
      try {
        const row = overrideFromProposalReject(
          db,
          { caseSlug: p.caseSlug, type: p.type, target: p.target },
          reason
        )
        if (row) emitAttributions([row])
      } catch (err) {
        console.error('[attribution] proposal-reject override failed', err)
      }
      emitProposalOutcome(p, 'reject', { reason })
    }
    return { proposals: listProposals(argusHome) }
  })
  // Spec 2026-09-07: pending-only hard delete. No archive row, so — unlike reject — nothing
  // downstream (already-captured, index notes, prior-reject stamps, digest, eval export) sees it.
  ipcMain.handle(IPC.proposalsDelete, (_e, file: string, expectedDate?: string) => {
    deleteProposal(argusHome, file, expectedDate)
    return { proposals: listProposals(argusHome) }
  })
  // Read-only digest viewer (spec §5): `null` when no digest has ever been built, which the
  // renderer treats as "hide the section entirely" rather than an empty state to explain.
  ipcMain.handle(IPC.proposalsRejectDigest, () => readRejectDigest(argusHome))
  const announceProposals = (): void => broadcast(IPC.proposalsChanged, proposalCounts(argusHome))
  setProposalsChangedNotifier(announceProposals)
  // Files dropped into proposals/ externally (manual seeding, external tools) never
  // route through the in-process notifier above, so badge/banners/page would go stale
  // until restart — watch the dir too. Using the same callback means an in-app write can
  // announce twice (notifier + watcher), but that's harmless: identical counts, and the
  // renderer coalesces naturally.
  // Not closed on quit: nothing in this file's shutdown path closes caseWatch either
  // (process exit tears down fs.watch handles), so this follows the existing convention.
  createProposalsWatch(argusHome, announceProposals)

  // — agent access + memory —
  ipcMain.handle(IPC.accessGet, () => agentAccessStore.payload())
  ipcMain.handle(IPC.accessPatch, (_e, p: unknown) => {
    agentAccessStore.patch(p)
    return agentAccessStore.payload()
  })
  ipcMain.handle(IPC.memoryTopics, () => memoryTopicsPayload())
  ipcMain.handle(IPC.memoryRead, (_e, name: string) => readTopic(argusHome, name))
  ipcMain.handle(IPC.memoryWrite, (_e, name: string, content: string) => {
    writeTopicFile(argusHome, name, content)
    return memoryTopicsPayload()
  })
  ipcMain.handle(IPC.memoryDelete, (_e, name: string) => {
    deleteTopic(argusHome, name)
    return memoryTopicsPayload()
  })
  ipcMain.handle(IPC.memoryAudit, () => readAudit(argusHome, 50))
  ipcMain.handle(IPC.memoryArchive, (_e, name: string) => {
    archiveTopic(argusHome, name)
    return memoryTopicsPayload()
  })
  ipcMain.handle(IPC.memoryRestore, (_e, name: string) => {
    restoreTopic(argusHome, name)
    return memoryTopicsPayload()
  })

  // — dev-only prompt surface —
  // Both handlers re-check the gate: the preload bridge is reachable from the devtools console
  // regardless of what the renderer chooses to render, so main must refuse rather than trust it.
  ipcMain.handle(IPC.devPromptsCatalog, (): PromptCatalogPayload => {
    assertDevTools(devTools)
    return promptStore.catalogPayload(Object.keys(MODES))
  })

  ipcMain.handle(IPC.devPromptsPreview, (_e, mode: string): PromptPreview => {
    assertDevTools(devTools)
    // `buildPromptPreview` validates the mode itself — IPC arguments are untyped at runtime, so
    // typecheck cannot police this boundary. Cast only after that guard exists.
    // Live inputs, so the preview reflects this install's packs and settings rather than
    // a synthetic default.
    return buildPromptPreview({
      mode: mode as ModeId,
      resolve: resolvePrompt,
      packFragments: packRegistry.personaFragments(),
      contributeBack: resolveSkills(argusHome, agentAccessStore.get()).some(
        (s) => s.name === 'contribute-back' && s.enabled
      ),
      personaAppend: settingsService.get().agent.personaAppend || undefined
    })
  })

  /** Every mutation returns the refreshed payload and announces the change, so the page and the
   *  Settings banner can never disagree about what is overridden. */
  const promptsChanged = (): PromptCatalogPayload => {
    broadcast(IPC.devPromptsChanged, promptStore.activeOverrideIds())
    return promptStore.catalogPayload(Object.keys(MODES))
  }

  ipcMain.handle(IPC.devPromptsSetOverride, (_e, id: string, text: string) => {
    assertDevTools(devTools)
    // The store validates id and editability itself — IPC arguments are untyped at runtime.
    promptStore.setOverride(id, text)
    return promptsChanged()
  })

  ipcMain.handle(IPC.devPromptsClearOverride, (_e, id: string) => {
    assertDevTools(devTools)
    promptStore.clearOverride(id)
    return promptsChanged()
  })

  ipcMain.handle(IPC.devPromptsClearAll, () => {
    assertDevTools(devTools)
    promptStore.clearAll()
    return promptsChanged()
  })

  ipcMain.handle(IPC.devPromptsOverrides, (): string[] => {
    assertDevTools(devTools)
    return promptStore.activeOverrideIds()
  })

  /** Resolve ONE entry for a renderer-owned prompt (the onboarding tour). Gated like every
   *  other dev-prompts handler; the caller falls back to its shipped constant on refusal,
   *  which is the normal path for anyone without the gate. */
  ipcMain.handle(IPC.devPromptsResolve, (_e, id: string): string => {
    assertDevTools(devTools)
    // The store rejects an unknown id itself — IPC arguments are untyped at runtime.
    return promptStore.resolve(id)
  })

  ipcMain.handle(IPC.devPromptsCaptures, (): PromptCaptureListPayload => {
    assertDevTools(devTools)
    return promptCaptures.list()
  })

  ipcMain.handle(
    IPC.devPromptsCapture,
    (_e, caseSlug: string, sessionId: number): PromptCaptureDetail | null => {
      assertDevTools(devTools)
      // The store validates the slug itself — IPC arguments are untyped at runtime.
      const capture = promptCaptures.read(caseSlug, Number(sessionId))
      if (!capture) return null
      return buildCaptureDetail({
        capture,
        // Live inputs, so "what a session would build now" means this install's packs and
        // settings — the same composition the Composed-preview tab shows.
        persona: () =>
          buildPromptPreview({
            mode: capture.mode as ModeId,
            resolve: resolvePrompt,
            packFragments: packRegistry.personaFragments(),
            contributeBack: resolveSkills(argusHome, agentAccessStore.get()).some(
              (s) => s.name === 'contribute-back' && s.enabled
            ),
            personaAppend: settingsService.get().agent.personaAppend || undefined
          }).text
      })
    }
  )

  /** Bundles each case's latest fully-reviewed distill job into an NDJSON eval corpus file.
   *  Gated like every dev-prompts handler; snapshots contain raw case data, so the write goes
   *  only where the user's save dialog points — nothing is uploaded. */
  ipcMain.handle(
    IPC.devPromptsExportDistillEval,
    async (_e, jobIds?: number[]): Promise<DistillEvalExportResult | null> => {
      assertDevTools(devTools)
      const r = await dialog.showSaveDialog({
        defaultPath: `distill-eval-${new Date().toISOString().slice(0, 10)}.ndjson`,
        filters: [{ name: 'NDJSON', extensions: ['ndjson'] }]
      })
      if (r.canceled || !r.filePath) return null
      return exportEvalBundle(db, argusHome, r.filePath, app.getVersion(), { jobIds })
    }
  )

  /** Asset-attribution events (spec §4.9) as NDJSON, optionally for one exact domain. Same
   *  mechanics as the eval export: dev-gated, written only where the save dialog points. */
  ipcMain.handle(
    IPC.devPromptsExportAttributions,
    async (_e, domain?: string): Promise<AttributionExportResult | null> => {
      assertDevTools(devTools)
      const r = await dialog.showSaveDialog({
        defaultPath: `attributions-${new Date().toISOString().slice(0, 10)}.ndjson`,
        filters: [{ name: 'NDJSON', extensions: ['ndjson'] }]
      })
      if (r.canceled || !r.filePath) return null
      installId ??= readOrCreateInstanceId(argusHome)
      return exportAttributions(
        db,
        r.filePath,
        { installId, appVersion: app.getVersion() },
        { domain: typeof domain === 'string' && domain !== '' ? domain : undefined }
      )
    }
  )

  // Dev-only (spec 2026-10-20 distill-testing §4.7): retraction is otherwise reachable only through
  // the agent's `retract_finding` tool, so the deterministic gate needs this door to exercise the
  // implicit override through the SAME write path. Gated exactly like the Prompts page.
  ipcMain.handle(IPC.devFindingsRetract, (_e, id: number, reason: string): RetractResult => {
    assertDevTools(devTools)
    if (!Number.isInteger(id) || typeof reason !== 'string' || !reason.trim())
      throw new Error('dev-findings:retract: id must be an integer and reason a non-empty string')
    return retractFinding(db, id, reason, {
      onOverride: (row) => emitAttributions([row]),
      onRetracted: onFindingReviewed
    })
  })

  // — settings —
  ipcMain.handle(IPC.settingsGet, () => settingsService.payload())
  ipcMain.handle(IPC.settingsPatch, (_e, p: unknown) => {
    settingsService.patch(p)
    return settingsService.payload()
  })
  ipcMain.handle(IPC.settingsProbeTools, (_e, ids?: unknown) =>
    // IPC args are untrusted: anything that is not an array of strings probes everything,
    // which is the old behaviour and the safe reading of a malformed filter.
    binariesService.probe(
      Array.isArray(ids) && ids.every((i) => typeof i === 'string') ? (ids as string[]) : undefined
    )
  )
  ipcMain.handle(IPC.settingsPickPath, async (_e, mode: 'file' | 'directory') => {
    const r = await dialog.showOpenDialog({
      properties: [mode === 'file' ? 'openFile' : 'openDirectory']
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.settingsReveal, (_e, what: 'dataRoot' | 'settingsFile') => {
    if (what === 'settingsFile') {
      const p = settingsPath(argusHome)
      if (fs.existsSync(p)) shell.showItemInFolder(p)
      else void shell.openPath(configDir(argusHome))
    } else void shell.openPath(argusHome)
  })
  ipcMain.handle(IPC.settingsSetDataRoot, async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled || !r.filePaths[0]) return { changed: false }
    writeRootOverride(userDataDir, r.filePaths[0])
    app.relaunch()
    app.exit(0)
    return { changed: true }
  })
  // Click-6-times-on-the-version unlock. `devTools` (closed over above) already reflects
  // whatever was true at boot, so this just reports it back — the marker this writes only
  // takes effect on the NEXT launch, same as ARGUS_DEV_TOOLS=1 does today.
  ipcMain.handle(IPC.devToolsUnlock, () => {
    if (!devTools) writeDevToolsUnlocked(argusHome)
    return { devTools }
  })

  // — connectors + secrets —
  ipcMain.handle(IPC.connectorsGet, () => connectorsPayload())
  ipcMain.handle(IPC.connectorsPatch, (_e, p: unknown) => {
    const before = Object.keys(connectorRegistry.get())
    connectorRegistry.patch(p)
    const after = new Set(Object.keys(connectorRegistry.get()))
    for (const id of before) {
      if (!after.has(id)) {
        mcpOauth.clear(id)
        atlassian.invalidateCloud(id)
        secretStore.deletePrefix(`connector/${id}/`)
      }
    }
    return connectorsPayload()
  })
  ipcMain.handle(IPC.connectorsTest, async (_e, id: string) => {
    const r = await mcpService.probe(id)
    broadcast(IPC.connectorsChanged, connectorsPayload())
    return r
  })
  ipcMain.handle(IPC.connectorsOauth, async (_e, id: string) => {
    const inst = connectorRegistry.get()[id]
    if (!inst) return { ok: false, error: `unknown connector: ${id}` }
    const cfg = connectorConfig<HttpConnectorConfig>('http', inst.config)
    atlassian.invalidateCloud(id)
    const r = await mcpOauth.authorize(id, cfg.url)
    // Reset the connector card's display badge (e.g. a stale needs-auth mark) after a
    // successful authorize. Display-only: compose() never consults runtime state, so
    // this has no effect on what the next session actually includes.
    if (r.ok) {
      mcpService.clearRuntime(id)
      // Only the rovo-preset connector has Atlassian REST behind it — resolveSiteUrl
      // otherwise resolves creds for a connector that was never registered with
      // resolveAtlassianCreds, and would cache Atlassian's site under the wrong id.
      if (inst.preset === 'rovo') void atlassian.resolveSiteUrl(id) // warm cloudId+siteUrl cache; ignore result/errors
    }
    broadcast(IPC.connectorsChanged, connectorsPayload())
    return r
  })
  ipcMain.handle(IPC.connectorsOauthCode, async (_e, id: string, code: string) => {
    const inst = connectorRegistry.get()[id]
    if (!inst) return { ok: false, error: `unknown connector: ${id}` }
    const cfg = connectorConfig<HttpConnectorConfig>('http', inst.config)
    const r = await mcpOauth.authorizeWithCode(id, cfg.url, code)
    // Same display-badge reset as connectorsOauth above; deliberately NO resolveSiteUrl
    // warm-up here — the non-loopback hand-carried-code path only exists because Slack (no
    // Atlassian REST layer behind it) can't use a redirect Argus can listen on.
    if (r.ok) mcpService.clearRuntime(id)
    broadcast(IPC.connectorsChanged, connectorsPayload())
    return r
  })
  ipcMain.handle(IPC.appOpenExternal, (_e, url: string) => {
    if (!isOpenableUrl(url)) return
    void shell.openExternal(url)
  })
  ipcMain.handle(IPC.secretsSet, (_e, name: string, value: string) => {
    secretStore.set(name, value) // throws when safeStorage is unavailable → renderer surfaces the message
    // A sink reads its secret once, at construction: without a rebuild, a header/key saved after
    // the provider was enabled would not reach the exporter until restart.
    if (isObservabilitySecret(name)) rebuildExporter()
  })
  ipcMain.handle(IPC.secretsHas, (_e, name: string) => secretStore.has(name))
  ipcMain.handle(IPC.secretsDelete, (_e, name: string) => {
    secretStore.delete(name)
    if (isObservabilitySecret(name)) rebuildExporter()
  })

  // — health —
  const healthService = new HealthService({
    argusHome,
    binaries: () =>
      binariesService.all().map((r) => ({ id: r.decl.id, label: r.decl.displayName })),
    checkBinary: (id) => binariesService.healthCheck(id),
    agentAuth: async () => {
      const settings = settingsService.get()
      const { driver, unknownSlug } = resolveDriver(settings.agent)
      if (unknownSlug) {
        return { ok: false, verified: false, detail: `Unknown agent driver: ${unknownSlug}` }
      }
      const result = await driver.probeAuth({
        timeoutMs: settings.agent.probeTimeoutMs,
        cliPath: activeInstanceConfig(settings).cliPath
      })
      return { ...result, verified: false, fixHint: driver.authFixHint }
    },
    enabledConnectors: () =>
      Object.entries(connectorRegistry.get())
        .filter(([, i]) => i.enabled)
        .map(([id, i]) => ({ id, name: i.displayName?.trim() || id })),
    probeConnector: (id) => mcpService.probe(id),
    // REST is optional for MCP-only Rovo usage — the row appears only once REST
    // configuration has begun (siteUrl or token set), never as a failure before that.
    atlassianConfigured: () => atlassianRestConfigured(connectorRegistry.get(), mcpOauth),
    atlassianCheck: async () => {
      try {
        const r = await atlassian.probeJira()
        return { ok: true, detail: `Jira reachable (${r.via})` }
      } catch (err) {
        return {
          ok: false,
          detail: (err as Error).message,
          code: err instanceof AtlassianError ? err.code : undefined
        }
      }
    },
    refsyncConfigured: () => refSyncStore.get().spaces.length > 0,
    confluenceCheck: async () => {
      const first = refSyncStore.get().spaces[0]
      if (!first) return { ok: false, detail: 'no Confluence space configured' }
      try {
        const s = await atlassian.getConfluenceSpace(first.key)
        return { ok: true, detail: `space ${s.key} (${s.name}) reachable` }
      } catch (err) {
        return {
          ok: false,
          detail: (err as Error).message,
          code: err instanceof AtlassianError ? err.code : undefined
        }
      }
    },
    observabilityProviders: () => observabilityRows,
    observabilityCheck: (id) =>
      // Build error → "not configured: missing <field>" → probe (+ latched export error).
      checkObservabilityProvider(
        OBSERVABILITY_PROVIDERS[id],
        (settingsService.get().observability?.providers?.[id] ?? {}) as Record<string, unknown>,
        (n) => secretStore.resolve(n),
        {
          buildError: observabilityErrors[id],
          lastError: () => observabilitySinks[id]?.lastError?.()
        }
      )
  })

  ipcMain.handle(IPC.healthList, () => healthService.rows())
  ipcMain.handle(IPC.healthRun, async (_e, ids?: string[]) => {
    await healthService.run(ids ?? null, (r) => broadcast(IPC.healthResult, r))
  })
  ipcMain.handle(IPC.sourceControlStatus, () => ghStatus())

  ipcMain.handle(IPC.diagnosticsLatest, () => diagnostics?.latest() ?? null)
  ipcMain.handle(IPC.diagnosticsSubscribe, (e) => {
    const id = e.sender.id
    diagnostics?.subscribe(id)
    // Cleanup rides on the sender, not on any one window's close handler, so every
    // current and future window that can subscribe (editor, not just main) is covered.
    // Guard against wiring more than one listener set per webContents id: a renderer
    // can call subscribe() again over its lifetime (StrictMode double-invoke, repeated
    // navigation), and a naive listener-per-call would pile them up.
    if (!diagnosticsDestroyedWired.has(id)) {
      diagnosticsDestroyedWired.add(id)
      const sender = e.sender
      // A reload or renderer crash keeps the same webContents id, so 'destroyed' never
      // fires for either — React's unmount cleanup doesn't run, the id stays in the
      // subscriber set, and the service keeps sampling at 1Hz for a page nobody is
      // listening to. Cover all three ways a subscriber can go away, and remove every
      // listener + the wired-set entry together so a later subscribe() (post-reload)
      // re-arms cleanly instead of silently doing nothing.
      const onNavigate = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
        // Same-document navigations (hash changes, pushState) are not a page reload —
        // the React tree that called subscribe() is still mounted and listening.
        if (details.isMainFrame && !details.isSameDocument) cleanup()
      }
      const onRenderGone = (): void => cleanup()
      const onDestroyed = (): void => cleanup()
      function cleanup(): void {
        sender.off('destroyed', onDestroyed)
        sender.off('did-start-navigation', onNavigate)
        sender.off('render-process-gone', onRenderGone)
        diagnosticsDestroyedWired.delete(id)
        diagnostics?.unsubscribe(id)
      }
      sender.once('destroyed', onDestroyed)
      sender.on('did-start-navigation', onNavigate)
      sender.once('render-process-gone', onRenderGone)
    }
  })
  ipcMain.handle(IPC.diagnosticsUnsubscribe, (e) => {
    diagnostics?.unsubscribe(e.sender.id)
  })
  ipcMain.handle(IPC.diagnosticsRetrySidecar, () => {
    diagnostics?.retrySidecar()
  })
  ipcMain.handle(
    IPC.diagnosticsHistory,
    (_e, windowMs: number) => diagnostics?.history(windowMs) ?? null
  )
  ipcMain.handle(
    IPC.diagnosticsTerminate,
    async (_e, id: string): Promise<TerminateResult> =>
      (await diagnostics?.terminate(id)) ?? { ok: false, reason: 'gone' }
  )

  // — jira case lifecycle (Part 3) —
  // `jiraCases` itself is constructed further up, near the routines scope-resolver binding
  // (see the comment there) — it needs to exist before that binding, not before this comment.

  // Typed-result boundary: AtlassianError → { ok: false, code }, auth errors also
  // land on the connector card (payload.rest) + are cleared on the next success.
  const jiraResult = async <T>(fn: () => Promise<T>): Promise<JiraResult<T>> => {
    try {
      const value = await fn()
      if (Object.keys(restErrors).length) {
        // single Atlassian instance today; revisit per-instance clearing if a second lands
        for (const k of Object.keys(restErrors)) delete restErrors[k]
        broadcast(IPC.connectorsChanged, connectorsPayload())
      }
      return { ok: true, value }
    } catch (err) {
      if (err instanceof AtlassianError) {
        if (err.code === 'auth' && err.instanceId) {
          restErrors[err.instanceId] = err.message
          broadcast(IPC.connectorsChanged, connectorsPayload())
        }
        return { ok: false, code: err.code, message: err.message }
      }
      return { ok: false, code: 'internal', message: (err as Error).message }
    }
  }

  ipcMain.handle(IPC.jiraPreview, (_e, key: string) => jiraResult(() => jiraCases.preview(key)))
  // Read-only catalogue lookup, called by Settings -> Connectors to offer the site's real
  // link-type names instead of a free-text box. Goes through `jiraResult` like every other
  // Jira call, so an unauthorized connector answers with a message rather than throwing.
  ipcMain.handle(IPC.jiraLinkTypes, () => jiraResult(() => atlassian.issueLinkTypes()))
  ipcMain.handle(
    IPC.jiraCreateCase,
    async (_e, input: { slug: string; title: string; key: string; sources?: string[] }) => {
      const r = await jiraResult(() => jiraCases.createFromTicket(input))
      if (r.ok)
        await autoLinkDefaultRepo(
          db,
          argusHome,
          input.slug,
          settingsService.get().general.defaultRepos
        )
      return r
    }
  )
  ipcMain.handle(
    IPC.jiraIngestAttachments,
    (_e, caseSlug: string, jiraKey: string, atts: JiraAttachmentInfo[]) =>
      jiraResult(() => jiraCases.ingestAttachments(caseSlug, jiraKey, atts))
  )
  ipcMain.handle(IPC.jiraRefreshCase, (_e, caseSlug: string) =>
    jiraResult(async () => {
      const summary = await jiraCases.refresh(caseSlug)
      // A rebound ticket (moved project, so a new key) is a change to the case ROW, not just to
      // its evidence: `refresh` has already written the new `jira_key` via `setCaseJira`. Every
      // surface that draws the case's identity — the header anchor, the tab band, the dashboard
      // card — reads it out of the renderer's `cases` array, which is refetched on exactly this
      // broadcast and on nothing else. Without it the app went on showing the dead key until
      // the next restart, in this window as well as any other. Same posture as archive/restore
      // and delete above; see IPC.casesChanged.
      if (summary.rebound) broadcast(IPC.casesChanged, caseSlug)
      return summary
    })
  )
  ipcMain.handle(IPC.jiraMarkReviewed, (_e, caseSlug: string) =>
    jiraResult(async () => jiraCases.markReviewed(caseSlug))
  )
  ipcMain.handle(IPC.jiraSyncAll, (e) =>
    jiraResult(() =>
      jiraCases.syncAll((done, total) => e.sender.send(IPC.jiraSyncProgress, { done, total }))
    )
  )
  ipcMain.handle(IPC.jiraSetAttachmentSelection, (_e, caseSlug: string, deselected: string[]) =>
    jiraResult(async () => setCaseJiraDeselected(db, argusHome, caseSlug, deselected.map(String)))
  )
  // The per-SOURCE equivalent of the handler above: cases.jira_deselected holds the primary's
  // declined ids, case_jira_links.deselected_ids holds one source's.
  ipcMain.handle(
    IPC.jiraSetSourceAttachmentSelection,
    (_e, caseSlug: string, key: string, deselectedIds: string[]) =>
      jiraResult(async () =>
        setCaseJiraLinkDeselected(db, caseSlug, key, deselectedIds.map(String))
      )
  )
  ipcMain.handle(IPC.jiraListSources, (_e, caseSlug: string) =>
    jiraResult(async () => jiraCases.listSources(caseSlug))
  )
  // addSource IS importSourceTicket: it links the ticket, ingests its text and comments, is
  // idempotent on re-import and rejects the case's own key. There is no second implementation.
  ipcMain.handle(IPC.jiraAddSource, (_e, caseSlug: string, key: string) =>
    jiraResult(() => jiraCases.importSourceTicket(caseSlug, key))
  )
  ipcMain.handle(IPC.jiraRemoveSource, (_e, caseSlug: string, key: string) =>
    jiraResult(async () => jiraCases.removeSource(caseSlug, key))
  )

  // Open the case's ticket in the system browser. URL construction stays in main
  // (never crosses to the renderer) and the http(s) guard still applies. Routed
  // through the ticket-provider registry rather than building a Jira browse URL
  // directly: `kase.ticketProvider` is the single authority on which tracker
  // `kase.jiraKey` names, and a GitHub-bound case must open on github.com, not
  // fall back to whatever Atlassian site happens to be connected.
  ipcMain.handle(IPC.jiraOpenIssue, async (_e, caseSlug: string) => {
    const kase = getCase(db, caseSlug)
    if (!kase?.jiraKey) return
    // jiraSiteUrl (the Jira provider's `site`) never discovers — it's a sync cache read,
    // safe on the hot path because normal Jira calls warm it first. A cold app launch with
    // no Jira REST call yet this session hits an empty cache, so webUrl below would build a
    // relative `/browse/...` that isOpenableUrl silently rejects. Warm the cache here, on
    // the Jira path ONLY, before reading it — a GitHub case never touches Atlassian.
    if (kase.ticketProvider === 'jira') {
      const instanceId = rovoInstanceId(connectorRegistry.get())
      if (instanceId) await atlassian.resolveSiteUrl(instanceId) // best-effort; webUrl degrades gracefully on failure
    }
    const url = providerFor(kase.ticketProvider, ticketProviders).webUrl(kase.jiraKey)
    if (!isOpenableUrl(url)) return
    void shell.openExternal(url)
  })

  // — reference sync handlers —
  ipcMain.handle(IPC.refsyncGet, () => refSync.payload())
  ipcMain.handle(IPC.refsyncValidateSpace, (_e, key: string) =>
    jiraResult(() => refSync.validateSpace(key))
  )
  ipcMain.handle(IPC.refsyncChildren, (_e, spaceKey: string, pageId: string) =>
    jiraResult(() => refSync.children(spaceKey, pageId))
  )
  ipcMain.handle(IPC.refsyncSaveSpace, (_e, space: unknown) => {
    refSync.saveSpace(space)
    return refSync.payload()
  })
  ipcMain.handle(IPC.refsyncRemoveSpace, (_e, key: string) => {
    refSync.removeSpace(key)
    return refSync.payload()
  })
  ipcMain.handle(IPC.refsyncSync, (_e, key: string) =>
    jiraResult(() =>
      refSync.sync(key, (m) => broadcast(IPC.refsyncProgress, { spaceKey: key, message: m }))
    )
  )
  ipcMain.handle(IPC.refsyncApplyDrafts, (_e, syncId: string, targets: string[]) => {
    const r = refSync.applyDrafts(syncId, targets)
    referencesChanged()
    return r
  })
  ipcMain.handle(IPC.refsyncPrune, (_e, syncId: string, targets: string[]) => {
    const r = refSync.prune(syncId, targets)
    referencesChanged()
    return r
  })
  ipcMain.handle(IPC.refsyncReadRef, (_e, file: string) => refSync.readReference(file))
  ipcMain.handle(
    IPC.refsyncWriteRef,
    async (_e, file: string, content: string, baseHash: string | null) => {
      const hash = refSync.writeReference(file, content, baseHash, await identity())
      referencesChanged()
      return hash
    }
  )
  ipcMain.handle(IPC.refsyncSearchRefs, (_e, query: string) => refSync.searchReferences(query))
  ipcMain.handle(IPC.refsyncDeleteRef, (_e, file: string) => {
    refSync.deleteReference(file)
    referencesChanged()
  })
}

function createWindow(): void {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    // keep the 3-pane case workspace comfortable at its own default rail widths, not just
    // legal at their clamps: evidence (320) + chat (560) + findings (384) + 2 separators (8)
    minWidth: 1280,
    minHeight: 800,
    show: false,
    autoHideMenuBar: true,
    ...mainWindowOptions(lastTheme, lastScale, icon, join(__dirname, '../preload/index.js'))
  })
  // Captured now rather than read from mainWindow inside 'closed' below: by the time that
  // handler runs, mainWindow has already been set to null (its first statement), and the
  // module-level binding's static type is BrowserWindow | null either way.
  const windowContentsId = mainWindow.webContents.id

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // Both the OS and our own toggle can change this, so the renderer is told rather than
  // inferring it from its own click (double-click on the drag region and Windows snap gestures
  // never reach our handler).
  const sendMaximized = (maximized: boolean) => (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(IPC.windowMaximizedChanged, maximized)
  }
  mainWindow.on('maximize', sendMaximized(true))
  mainWindow.on('unmaximize', sendMaximized(false))

  // macOS hides the traffic lights in full screen, so the header's left inset (which reserves
  // room for them) has to collapse. Told, not inferred: `env(titlebar-area-x)` is never published
  // on darwin, and the DOM's `fullscreenchange` fires only for the Fullscreen API — the green
  // button and ⌃⌘F are invisible to the renderer. Registered on every platform, since the
  // renderer's consumer is a CSS rule already scoped to darwin.
  const sendFullScreen = (full: boolean) => (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(IPC.windowFullScreenChanged, full)
  }
  mainWindow.on('enter-full-screen', sendFullScreen(true))
  mainWindow.on('leave-full-screen', sendFullScreen(false))

  mainWindow.on('closed', () => {
    mainWindow = null
    // A focus request belongs to the window it was made for. Without this, a window destroyed
    // before it ever mounted (and so before it could consume the flag) leaves the request set,
    // and the NEXT window to open — including one opened from the dock or a second launch, which
    // never asked for the inbox — would consume it and navigate somewhere the user didn't ask to
    // go. Harmless only while App's default view is already Home; that is a coincidence, not a
    // guarantee, and this branch has twice been bitten by resting on it.
    pendingFocusInbox = false
    // A closed window that stays subscribed pins the service to the 1s fast tier forever
    // with nobody watching, since the subscriber set is keyed by webContents id.
    diagnostics?.unsubscribe(windowContentsId)
    // Flush first: forceClose() destroys the editor renderer, and everything it typed since the
    // last debounce lives in draftStore's pending map, not in the window.
    draftStore?.flushAll()
    flushTabs?.()
    // Spec §3.4: the editor is a dependent child, not a peer. Force-close — a confirm
    // prompt during teardown would be unanswerable, and the draft store above makes this
    // non-destructive. The service itself is not torn down: it is an app-lifetime singleton
    // (constructed in registerIpc(), not here) so it survives a macOS
    // close-all-windows/dock-reactivate cycle the same way panelHost does.
    editorWindowService?.forceClose()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isOpenableUrl(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/**
 * Raise the main window, creating it if it is gone.
 *
 * One function because four callers mean the same thing by it — macOS's `activate`, the tray icon
 * and its Open item, `second-instance`, and a clicked run-finished notification — and four ad-hoc
 * versions is how one of them ends up not un-minimizing.
 *
 * It targets the MAIN window specifically. `BrowserWindow.getAllWindows().length === 0` (what
 * `activate` used to test) is not a proxy for "the main window is open": the editor is a second
 * BrowserWindow, so with the editor up and the main window closed that test is false and the
 * window the user asked for never appears.
 *
 * Returns whether it had to create the window — callers that need to push something into the
 * renderer right after (see {@link showMainWindowAndFocusInbox}) cannot just send immediately in
 * that case: a fresh window's `webContents` has only just started loading.
 */
function showMainWindow(): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return true
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  return false
}

/**
 * One process per database.
 *
 * Before keep-alive this was theoretical — closing the window quit the app, so every launch was a
 * cold start. With the app resident in the tray and no window on screen, the natural thing to do
 * is double-click the icon again, and without this that starts a SECOND process: two schedulers
 * polling, two writers on one SQLite file, and the same routine firing twice.
 *
 * Taken only when ARGUS_HOME is unset. Electron keys the lock on `app.getPath('userData')`, which
 * ARGUS_HOME does not redirect (services/paths.ts resolves the Argus data dir only), so an
 * unconditional lock would refuse every isolated-home launch — the verify skill's and every
 * scripts/cdp-*.mjs gate's. That is not just a harness concession: the lock exists to keep two
 * processes off one database, and two instances on different homes share no database.
 */
const singleInstance = process.env.ARGUS_HOME ? true : app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  // The second launch's real request: show me the app I already have.
  app.on('second-instance', () => showMainWindow())
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  // Belt-and-suspenders for the losing instance: `app.quit()` above should exit before 'ready',
  // but if it does not, nothing below may run — the database must not be opened twice.
  if (!singleInstance) return

  // Packaged apps launched from Finder/Dock inherit the minimal launchd PATH; merge in
  // the login shell's PATH before anything spawns a child process (gh detection, drivers).
  await hydratePathFromLoginShell()

  // Packaged-build smoke check (npm run smoke:packaged): probe every driver, print the
  // verdicts, exit. Runs before any IPC/window setup so it never touches user state.
  if (process.argv.includes('--smoke-providers')) {
    const { checkDriverBinaries, runProviderSmoke } =
      await import('./services/agent/smokeProviders')
    // The gate: every bundled CLI must launch. No credentials required.
    const { ok, results } = checkDriverBinaries()
    for (const r of results) {
      console.log(`${r.launched ? 'LAUNCHED' : 'FAILED  '}  ${r.kind}: ${r.detail}`)
    }
    // Informational only: the auth probes exercise the full driver path, but their verdicts
    // depend on being logged in, so they must never decide the build's fate.
    console.log('--- auth probes (informational; not gating) ---')
    for (const r of (await runProviderSmoke()).results) {
      console.log(`  ${r.kind}: ${r.detail}`)
    }
    app.exit(ok ? 0 : 1)
    return
  }

  // Set app user model id for windows — match the installer appId so the running
  // app's taskbar button groups with the pinned shortcut and shows notifications
  // under the right identity.
  electronApp.setAppUserModelId('com.argus.core')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerIpc()

  createWindow()

  app.on('activate', function () {
    // macOS: clicking the dock icon with no window open should bring the app back. Delegated so
    // it also covers the editor-window case the old getAllWindows() test got wrong.
    showMainWindow()
  })
})

let quitting = false
app.on('before-quit', (event) => {
  // This handler re-enters once app.quit() is called below — the second entry
  // must fall straight through so quit actually proceeds.
  if (quitting) return
  quitting = true
  event.preventDefault()

  panelHost?.closeAll()
  externalAppHost?.closeAll()
  // Belt-and-suspenders: the sidecar also exits on stdin EOF once this process dies,
  // but that leaves cleanup entirely implicit. Say so explicitly, and do it before
  // retry() could possibly race it (see SidecarClient.retry()'s 'disabled' guard).
  diagnostics?.stop()
  // Cmd+Q / app.quit() with the editor still open: the main-window path above never ran, so
  // this is the only flush that happens. Synchronous by design — nothing here can await.
  draftStore?.flushAll()
  flushTabs?.()
  editorWindowService?.forceClose()
  void agentService?.stopAll()
  // Before the scheduler stop below is fine either way, but it must happen: an undestroyed Tray
  // keeps the process alive after quit on Windows.
  trayService?.destroy()
  // Before routineStore.close() below: the tick reads the store, and a tick landing on a closed
  // watcher is a needless error on the quit path.
  routineScheduler?.stop()
  // `agentService?.stopAll()` two lines up does NOT reach this: a routine's background session
  // never enters AgentService's map (registry.ts), so it keeps executing, unattended, straight
  // through quit unless told otherwise here. This actually interrupts the live turn's driver —
  // the same session.stop() a turn's own timeout already uses — it does not merely relabel a
  // database row (a stranded `running` row is not user-visible either way: the startup backstop
  // reconciles it before any renderer could ever see it). See RoutinesService's own docblock for
  // why this stays synchronous and never awaits the teardown it starts.
  routinesServiceHandle?.stopForQuit()
  // Holds an fs watcher on config/routines.json. Unlike caseWatch/proposals (which the exit
  // path deliberately leaves to process teardown), this one also drops the subscriber that
  // broadcasts to windows — and windows are being torn down right now.
  routineStore?.close()

  // shutdown() (not flush()) — it also calls provider.shutdown(), which was never
  // reached on the quit path before. Race it against a hard timeout: a quit hang
  // is worse than losing telemetry, so a hung network call must never block quit.
  const shutdown = observationExporter?.shutdown() ?? Promise.resolve()
  const timeout = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 3000)
    t.unref?.()
  })
  void Promise.race([shutdown, timeout]).finally(() => app.quit())
})

/** Reads through the live settings service — the user can flip the toggle mid-session. */
function keepAliveEnabled(): boolean {
  return appSettings?.get().general.keepAliveInBackground ?? false
}

// Quit when all windows are closed, except on macOS (where it's common for applications and
// their menu bar to stay active until the user quits explicitly with Cmd + Q), or when the
// keep-alive-in-background setting is on.
app.on('window-all-closed', () => {
  // macOS never quits here and never did — see services/keepAlive.ts for why that is the rule
  // rather than an exception. On Windows and Linux the setting decides, and with it off this
  // behaves exactly as it did before: quit, and let increment 2's catch-up fire the overdue
  // routine once on the next launch.
  if (shouldKeepAlive({ platform: process.platform, keepAlive: keepAliveEnabled() })) {
    // Only where keep-alive is what kept it — on macOS the app always survives this, so a notice
    // there would be announcing the platform's own behaviour as if Argus had invented it.
    if (process.platform !== 'darwin' && keepAliveEnabled()) notifyStillRunning()
    return
  }
  app.quit()
})

/**
 * Told once per install, the first time a close does not close.
 *
 * Delivered as a Notification rather than `Tray.displayBalloon`, which exists only on Windows —
 * the same surprise happens on Linux. Without it, the honest user report is "the app will not
 * quit", and the feature reads as a bug.
 */
function notifyStillRunning(): void {
  const settings = appSettings
  if (!settings || settings.get().general.keepAliveNoticeShown) return
  // Persisted BEFORE the notice is shown, not after. SettingsService.patch is synchronous and
  // writes to disk; if that write throws, showing the notice anyway would mean re-showing it on
  // every close forever. Bail instead — an unshown notice is a smaller failure than a nagging one.
  try {
    settings.patch({ general: { keepAliveNoticeShown: true } })
  } catch (err) {
    console.error('[routines] keep-alive notice flag write failed:', err)
    return
  }
  if (!Notification.isSupported()) return
  new Notification({
    title: 'Argus is still running',
    body: 'Scheduled routines keep firing in the background. Quit from the tray icon to stop.'
  }).show()
}

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
