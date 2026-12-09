import { contextBridge, ipcRenderer, webUtils, webFrame } from 'electron'
import { IPC } from '../shared/ipc'
import { cleanIpcErrorMessage } from '../shared/ipcError'
import type {
  NewCaseInput,
  SearchFilters,
  ApprovalDecision,
  CaseRecord,
  CaseResolution,
  CaseStatus,
  DialogAnswer,
  FileNode,
  FileReadResult,
  ProviderStatus,
  EvidenceRecord,
  SessionSummary,
  ChatSearchResult,
  UnifiedSearchResult,
  ArtifactTypeMeta,
  GraphStatusRow,
  GraphProgress,
  ScanSummary,
  RecentRepo,
  LinkWorkspaceResult
} from '../shared/types'
import type { AgentEvent } from '../shared/agent-events'
import type { SettingsPayload, PermissionMode } from '../shared/settings'
import type { RunOptionSelection, ModelOptionInfo } from '../shared/runOptions'
import type { ConnectorsPayload } from '../shared/connectors'
import type { HealthCheckResult } from '../shared/health'
import type {
  DiagnosticsHistory,
  DiagnosticsSnapshot,
  TerminateResult
} from '../shared/diagnostics'
import type {
  CorpusAdminConfig,
  CorpusAdminResult,
  CorpusInfo,
  CorpusJqlPreview,
  CorpusSearchInput,
  CorpusSyncStatus,
  SourceSearchResult
} from '../shared/defectCorpus'
import type {
  RelatedAttachResult,
  RelatedDefectResult,
  RelatedSearchInput,
  RelatedSearchResult,
  RelatedSourceInfo
} from '../shared/relatedHistory'
import type { SourceControlStatus } from '../shared/sourcecontrol'
import type { AgentAccessPayload } from '../shared/agentAccess'
import type { SkillFileEntry, SkillFileRead, SkillFileWriteResult } from '../shared/skillFilesIpc'
import type {
  MemoryTopicsPayload,
  MemoryAuditEntry,
  SkillsPayload,
  SkillsWriteResult,
  SkillReadPayload,
  SkillListItem,
  SkillImportSource,
  SkillImportCandidate,
  SkillImportItem,
  SkillImportApplyResult
} from '../shared/memoryIpc'
import type {
  PromptCatalogPayload,
  PromptPreview,
  PromptCaptureListPayload,
  PromptCaptureDetail
} from '../shared/promptsIpc'
import type { DistillEvalExportResult } from '../shared/distillEval'
import type { AttributionExportResult } from '../shared/attribution'
import type { RoutineDef, RoutinesPayload, RoutineTemplate } from '../shared/routines'
import type {
  JiraAttachmentInfo,
  JiraAttachmentProgress,
  JiraIssuePreview,
  JiraLinkType,
  JiraRefreshSummary,
  JiraResult,
  JiraSourceLink,
  JiraSyncAllSummary
} from '../shared/jira'
import type { TicketPreview } from '../shared/tickets'
import type {
  BundleExportResult,
  BundleInspectResult,
  BundleImportResult,
  BundleWorkspaceRef
} from '../shared/bundle'
import type {
  HivemindCheckResult,
  HivemindPayload,
  HivemindPushResult,
  HivemindInitPreview,
  HivemindInitResult,
  LocalDivergence,
  PushStatus
} from '../shared/hivemind'
import type {
  AcceptedTarget,
  ProposalCounts,
  ProposalsPayload,
  RejectReason
} from '../shared/proposals'
import type {
  RefSyncPayload,
  SyncReport,
  SyncProgress,
  TreeNodeVM,
  RoutingRule
} from '../shared/referenceSync'
import type { ConfluenceSpace } from '../shared/confluence'
import type {
  MetricsQuery,
  GlobalMetrics,
  MetricsSummary,
  FindingRow,
  FindingRole,
  RetractResult,
  ReviewState,
  UsageStatsPayload,
  FindingRejectReason
} from '../shared/observability'
import type {
  PacksListPayload,
  InspectResult,
  InstallResult,
  RepoPackRow,
  PlanResult,
  ApplyPlanResult,
  ApplyUpdateOutcome
} from '../shared/packs'
import type { CoreUpdatePayload, UpdateStatus } from '../shared/updates'
import type { AdapterId, CurrencyPayload } from '../shared/currency'
import type { ArchiveResult, RestoreResult } from '../shared/archive'
import type {
  PrUnlinkResult,
  WorkspaceUnlinkResult,
  WorktreeListItem,
  WorktreeRemoveOutcome
} from '../shared/worktrees'
import type { SeedSampleResult } from '../shared/onboarding'
import type { PrBinding, PrRef, PrSearchResult } from '../shared/pr'
import type { ReviewRunComposition } from '../shared/reviewCompose'
import type { PrStatus } from '../shared/prStatus'
import type {
  OpenPanelRequest,
  PanelInfo,
  PanelKey,
  PanelDecl,
  PanelRect,
  ExternalAppInfo
} from '../shared/panels'
import type {
  DistillJobRow,
  DistillProgress,
  DistillRunDetail,
  DistillRunListRow,
  DistillStatusPayload,
  RejectDigest
} from '../shared/distill'
import type {
  RcaJobRow,
  RcaStatusPayload,
  RoleAssignment,
  RcaDraft,
  PostResults,
  RcaDroppedSections
} from '../shared/rca'
import type { SnippetResult, RepoSnippetResult, RepoTextResult } from '../shared/snippets'
import type { Branching, RewindPreview, RewindResult } from '../shared/branching'
import type { ModeId } from '../shared/modes'
import type { EvidenceScope } from '../shared/evidenceScope'
import type { EvidenceProgressEvent, QueueProgressEvent } from '../shared/evidenceProgress'
import type { AuthoringRequest, AuthoringResult } from '../shared/authoringIpc'
import {
  EDITOR_IPC,
  type EditorOpenRequest,
  type DraftChange,
  type DraftRecord,
  type DraftRef,
  type DraftSaved,
  type DraftAdoptRequest,
  type PersistedTabs,
  type FindReferencesRequest
} from '../shared/editorIpc'
import type { CorpusItem, ReferenceHit } from '../shared/corpusSearch'
import type {
  TextDocSource,
  TextDocOpenResult,
  TextDocLines,
  TextDocSearchEvent
} from '../shared/textdoc'

/**
 * Every channel on this bridge goes through here instead of `ipcRenderer.invoke` directly.
 *
 * Electron does not reject with the error main threw: it rejects with a new plain Error whose
 * message is `Error invoking remote method '<channel>': <the main error, stringified>`. That
 * prefix is IPC plumbing no user should ever read, and it reached the UI verbatim — 38 renderer
 * sites render a caught `.message` straight into the DOM, so a leak on any one of the ~190
 * channels here becomes a red string on screen (the `review:compose-run-prompt` "no PR bound"
 * report is the one that surfaced it). Electron adds the wrapper in exactly one place, so it is
 * stripped in exactly one place rather than at call sites that must then be audited forever.
 *
 * The error object is mutated and rethrown rather than replaced, so the stack survives for
 * devtools. Signature deliberately mirrors `ipcRenderer.invoke`'s own so this stayed a
 * mechanical substitution across every channel with no change to any inferred bridge type.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function invoke(channel: string, ...args: any[]): Promise<any> {
  try {
    return await ipcRenderer.invoke(channel, ...args)
  } catch (err) {
    if (err instanceof Error) err.message = cleanIpcErrorMessage(err.message)
    throw err
  }
}

// Custom API for renderer
const argus = {
  cases: {
    create: (input: NewCaseInput) => invoke(IPC.casesCreate, input),
    list: () => invoke(IPC.casesList),
    cost: (caseSlug: string) => invoke(IPC.caseCost, caseSlug),
    readFindings: (caseSlug: string) => invoke(IPC.caseReadFindings, caseSlug),
    /** `opts.deleteArchive` also removes the case's archive bundle. Omitted means false: an
     *  archive is a separate artefact and is KEPT unless the caller explicitly asks. */
    delete: (slug: string, opts?: { deleteArchive?: boolean }): Promise<void> =>
      invoke(IPC.casesDelete, slug, opts),
    /** Move the case's evidence, artifacts and transcripts out to a verified bundle. Rejects if
     *  the case still has work in progress — the message says what to do about it. */
    archive: (slug: string): Promise<ArchiveResult> => invoke(IPC.casesArchive, slug),
    /** Rehydrate an archived case in place from its bundle. */
    restore: (slug: string): Promise<RestoreResult> => invoke(IPC.casesRestore, slug),
    /** Bytes of this case's archive bundle on disk, or null when there is no bundle to weigh —
     *  never archived, or the zip has since moved. Read off the file, never off the row, so it
     *  cannot drift from what a delete would actually destroy. */
    archiveSize: (slug: string): Promise<number | null> => invoke(IPC.casesArchiveSize, slug),
    /**
     * Stamp last_opened_at. Genuinely fire-and-forget, and the `.catch` is what makes that
     * true: the handler's `assertSlug` REJECTS on a malformed slug, so returning the raw
     * invoke promise handed a caller writing `void window.argus.cases.touchOpened(slug)` — the
     * shape this doc comment asks for — an unhandled rejection. Swallowed here rather than at
     * every call site, because a `last_opened_at` stamp is never worth interrupting the user.
     */
    touchOpened: (slug: string): Promise<void> =>
      invoke(IPC.casesTouchOpened, slug).catch(() => undefined),
    /**
     * Broadcast to EVERY window when a case's own row changed — archived, restored or deleted.
     * The delete dialog's callback only ever reaches the window that opened it; an archived
     * case stays open and viewable, so a second window has no other way to learn that its write
     * affordances are now refused by the main process.
     */
    onChanged: (cb: (caseSlug: string) => void): (() => void) => {
      const listener = (_e: unknown, caseSlug: string): void => cb(caseSlug)
      ipcRenderer.on(IPC.casesChanged, listener)
      return () => ipcRenderer.removeListener(IPC.casesChanged, listener)
    },
    setStatus: (
      slug: string,
      status: CaseStatus,
      resolution: CaseResolution | null,
      distill = true,
      attribution?: boolean
    ) => invoke(IPC.casesSetStatus, slug, status, resolution, distill, attribution),
    /** Switch the case's active mode, creating (or resuming) that mode's chat. */
    setMode: (caseSlug: string, mode: ModeId): Promise<{ sessionId: number }> =>
      invoke(IPC.casesSetMode, caseSlug, mode)
  },
  evidence: {
    ingest: (caseSlug: string, absPaths: string[]) =>
      invoke(IPC.evidenceIngest, caseSlug, absPaths),
    ingestContent: (
      caseSlug: string,
      fileName: string,
      bytes: Uint8Array
    ): Promise<{ record: EvidenceRecord; deduped: boolean }> =>
      invoke(IPC.evidenceIngestContent, caseSlug, fileName, bytes),
    list: (caseSlug: string, scope?: EvidenceScope): Promise<EvidenceRecord[]> =>
      invoke(IPC.evidenceList, caseSlug, scope),
    read: (evidenceId: number, focusLine?: number) =>
      invoke(IPC.evidenceRead, evidenceId, focusLine),
    readSnippet: (
      caseSlug: string,
      relPath: string,
      line: number,
      end?: number
    ): Promise<SnippetResult> => invoke(IPC.evidenceReadSnippet, caseSlug, relPath, line, end),
    delete: (
      caseSlug: string,
      evidenceId: number
    ): Promise<{ deleted: Array<{ id: number; relPath: string; sha256: string }> }> =>
      invoke(IPC.evidenceDelete, caseSlug, evidenceId),
    scan: (caseSlug: string, mode?: ModeId): Promise<ScanSummary> =>
      invoke(IPC.evidenceScan, caseSlug, mode),
    onChanged: (cb: (caseSlug: string) => void): (() => void) => {
      const listener = (_e: unknown, caseSlug: string): void => cb(caseSlug)
      ipcRenderer.on(IPC.evidenceChanged, listener)
      return () => ipcRenderer.removeListener(IPC.evidenceChanged, listener)
    },
    /**
     * Per-file ingest progress. Note there is NO guaranteed terminal event: a job
     * aborted (evidence deleted mid-index) emits nothing further, so a consumer
     * must key its state by evidenceId and drop rows that go away, not wait for a
     * matching 'done'.
     */
    onProgress: (cb: (p: EvidenceProgressEvent) => void): (() => void) => {
      const listener = (_e: unknown, p: Parameters<typeof cb>[0]): void => cb(p)
      ipcRenderer.on(IPC.evidenceProgress, listener)
      return () => ipcRenderer.removeListener(IPC.evidenceProgress, listener)
    },
    /**
     * Aggregate queue progress for one case. Drive a bar off bytes when
     * bytesTotal > 0 and off files otherwise: bytes count indexable jobs only.
     */
    onQueueProgress: (cb: (p: QueueProgressEvent) => void): (() => void) => {
      const listener = (_e: unknown, p: Parameters<typeof cb>[0]): void => cb(p)
      ipcRenderer.on(IPC.evidenceQueueProgress, listener)
      return () => ipcRenderer.removeListener(IPC.evidenceQueueProgress, listener)
    }
  },
  textdoc: {
    open: (source: TextDocSource): Promise<TextDocOpenResult> => invoke(IPC.textdocOpen, source),
    lines: (source: TextDocSource, from: number, to: number): Promise<TextDocLines> =>
      invoke(IPC.textdocLines, source, from, to),
    search: (
      searchId: string,
      source: TextDocSource,
      query: string,
      opts: {
        regex?: boolean
        caseSensitive?: boolean
        fromLine?: number
        toLine?: number
        filter?: { query: string; regex?: boolean; caseSensitive?: boolean }
      }
    ): Promise<void> => invoke(IPC.textdocSearch, searchId, source, query, opts),
    cancelSearch: (searchId: string): Promise<void> => invoke(IPC.textdocCancelSearch, searchId),
    onSearchHits: (cb: (e: TextDocSearchEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: TextDocSearchEvent): void => cb(ev)
      ipcRenderer.on(IPC.textdocSearchHits, listener)
      return () => ipcRenderer.removeListener(IPC.textdocSearchHits, listener)
    },
    onIndexProgress: (cb: (p: { key: string; fraction: number }) => void): (() => void) => {
      const listener = (_e: unknown, p: { key: string; fraction: number }): void => cb(p)
      ipcRenderer.on(IPC.textdocIndexProgress, listener)
      return () => ipcRenderer.removeListener(IPC.textdocIndexProgress, listener)
    }
  },
  files: {
    list: (slug: string): Promise<FileNode[]> => invoke(IPC.filesList, slug),
    read: (slug: string, relPath: string): Promise<FileReadResult> =>
      invoke(IPC.filesRead, slug, relPath),
    open: (slug: string, relPath: string): Promise<void> => invoke(IPC.filesOpen, slug, relPath),
    reveal: (slug: string, relPath?: string): Promise<void> =>
      invoke(IPC.filesReveal, slug, relPath),
    onChanged: (cb: (slug: string) => void): (() => void) => {
      const listener = (_e: unknown, slug: string): void => cb(slug)
      ipcRenderer.on(IPC.filesChanged, listener)
      return () => ipcRenderer.removeListener(IPC.filesChanged, listener)
    }
  },
  packs: {
    artifactMeta: (): Promise<ArtifactTypeMeta[]> => invoke(IPC.packsArtifactMeta),
    referenceRouting: (): Promise<RoutingRule[]> => invoke(IPC.packsReferenceRouting),
    list: (): Promise<PacksListPayload> => invoke(IPC.packsList),
    pickBundle: (): Promise<string | null> => invoke(IPC.packsPickBundle),
    inspect: (source: string): Promise<InspectResult> => invoke(IPC.packsInspect, source),
    planBundle: (source: string): Promise<PlanResult> => invoke(IPC.packsPlanBundle, source),
    applyPlan: (): Promise<ApplyPlanResult> => invoke(IPC.packsApplyPlan),
    inspectRepo: (
      ref: string
    ): Promise<{ ok: true; packs: RepoPackRow[] } | { ok: false; error: string }> =>
      invoke(IPC.packsInspectRepo, ref),
    planRepo: (ref: string, packId: string): Promise<PlanResult> =>
      invoke(IPC.packsPlanRepo, ref, packId),
    install: (source: string): Promise<InstallResult> => invoke(IPC.packsInstall, source),
    uninstall: (id: string): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.packsUninstall, id),
    relaunch: (): Promise<void> => invoke(IPC.packsRelaunch),
    checkUpdates: (): Promise<Record<string, UpdateStatus>> => invoke(IPC.packsCheckUpdates),
    applyUpdate: (id: string): Promise<ApplyUpdateOutcome> => invoke(IPC.packsApplyUpdate, id),
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.packsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.packsChanged, listener)
    }
  },
  update: {
    status: (): Promise<CoreUpdatePayload> => invoke(IPC.updateStatus),
    check: (): Promise<CoreUpdatePayload> => invoke(IPC.updateCheck),
    download: (): Promise<CoreUpdatePayload> => invoke(IPC.updateDownload),
    restart: (): Promise<CoreUpdatePayload> => invoke(IPC.updateRestart),
    onChanged: (cb: (p: CoreUpdatePayload) => void): (() => void) => {
      const listener = (_e: unknown, p: CoreUpdatePayload): void => cb(p)
      ipcRenderer.on(IPC.updateChanged, listener)
      return () => ipcRenderer.removeListener(IPC.updateChanged, listener)
    }
  },
  currency: {
    get: (): Promise<CurrencyPayload> => invoke(IPC.currencyGet),
    surveyNow: (id: AdapterId, force?: boolean): Promise<void> =>
      invoke(IPC.currencySurveyNow, id, force ?? false),
    onChanged: (cb: (p: CurrencyPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: CurrencyPayload): void => cb(p)
      ipcRenderer.on(IPC.currencyChanged, listener)
      return () => ipcRenderer.removeListener(IPC.currencyChanged, listener)
    },
    onAdopted: (cb: (count: number) => void): (() => void) => {
      const listener = (_e: unknown, count: number): void => cb(count)
      ipcRenderer.on(IPC.currencyAdopted, listener)
      return () => ipcRenderer.removeListener(IPC.currencyAdopted, listener)
    },
    ackAdopted: (): Promise<void> => invoke(IPC.currencyAckAdopted),
    pendingAdopted: (): Promise<number> => invoke(IPC.currencyPendingAdopted)
  },
  panels: {
    list: (caseSlug?: string): Promise<PanelInfo[]> => invoke(IPC.panelsList, caseSlug),
    open: (req: OpenPanelRequest): Promise<PanelInfo> => invoke(IPC.panelsOpen, req),
    close: (key: PanelKey): Promise<void> => invoke(IPC.panelsClose, key),
    focus: (key: PanelKey): Promise<void> => invoke(IPC.panelsFocus, key),
    popOut: (key: PanelKey): Promise<void> => invoke(IPC.panelsPopOut, key),
    dockBack: (key: PanelKey): Promise<void> => invoke(IPC.panelsDockBack, key),
    setTheme: (theme: 'dark' | 'light'): Promise<void> => invoke(IPC.panelsSetTheme, theme),
    decls: (): Promise<PanelDecl[]> => invoke(IPC.panelsDecls),
    setBounds: (key: PanelKey, rect: PanelRect): Promise<void> =>
      invoke(IPC.panelsSetBounds, key, rect),
    setVisible: (key: PanelKey, visible: boolean): Promise<void> =>
      invoke(IPC.panelsSetVisible, key, visible),
    closeCase: (caseSlug: string): Promise<void> => invoke(IPC.panelsCloseCase, caseSlug),
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.panelsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.panelsChanged, listener)
    },
    onActivate: (cb: (key: PanelKey) => void): (() => void) => {
      const listener = (_e: unknown, key: PanelKey): void => cb(key)
      ipcRenderer.on(IPC.panelsActivate, listener)
      return () => ipcRenderer.removeListener(IPC.panelsActivate, listener)
    },
    onCite: (
      cb: (p: { caseSlug: string; sessionId: number; relPath: string; line: number }) => void
    ): (() => void) => {
      const listener = (
        _e: unknown,
        p: { caseSlug: string; sessionId: number; relPath: string; line: number }
      ): void => cb(p)
      ipcRenderer.on(IPC.panelsCiteAdded, listener)
      return () => ipcRenderer.removeListener(IPC.panelsCiteAdded, listener)
    },
    onDraft: (
      cb: (p: { caseSlug: string; sessionId: number; text: string }) => void
    ): (() => void) => {
      const listener = (
        _e: unknown,
        p: { caseSlug: string; sessionId: number; text: string }
      ): void => cb(p)
      ipcRenderer.on(IPC.panelsDraft, listener)
      return () => ipcRenderer.removeListener(IPC.panelsDraft, listener)
    }
  },
  externalApps: {
    list: (caseSlug?: string): Promise<ExternalAppInfo[]> => invoke(IPC.externalAppsList, caseSlug),
    open: (req: {
      caseSlug: string
      sessionId: number | null
      packId: string
      windowId: string
    }): Promise<unknown> => invoke(IPC.externalAppsOpen, req),
    stop: (key: PanelKey): Promise<void> => invoke(IPC.externalAppsStop, key)
  },
  distill: {
    status: (slug: string): Promise<DistillJobRow | null> => invoke(IPC.distillStatus, slug),
    needsRun: (slug: string): Promise<boolean> => invoke(IPC.distillNeedsRun, slug),
    retry: (jobId: number): Promise<DistillJobRow> => invoke(IPC.distillRetry, jobId),
    redistill: (slug: string): Promise<DistillJobRow> => invoke(IPC.distillRedistill, slug),
    cancel: (jobId: number): Promise<DistillJobRow> => invoke(IPC.distillCancel, jobId),
    runs: (slug: string): Promise<DistillJobRow[]> => invoke(IPC.distillRuns, slug),
    run: (jobId: number): Promise<DistillRunDetail | null> => invoke(IPC.distillRun, jobId),
    dryRun: (slug: string, ignorePriorProposals: boolean): Promise<DistillJobRow> =>
      invoke(IPC.distillDryRun, slug, ignorePriorProposals),
    runsAll: (limit?: number): Promise<DistillRunListRow[]> => invoke(IPC.distillRunsAll, limit),
    onChanged: (cb: (p: DistillStatusPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: DistillStatusPayload): void => cb(p)
      ipcRenderer.on(IPC.distillChanged, listener)
      return () => ipcRenderer.removeListener(IPC.distillChanged, listener)
    },
    onProgress: (cb: (p: DistillProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: DistillProgress): void => cb(p)
      ipcRenderer.on(IPC.distillProgress, listener)
      return () => ipcRenderer.removeListener(IPC.distillProgress, listener)
    }
  },
  rca: {
    generate: (slug: string): Promise<RcaJobRow> => invoke(IPC.rcaGenerate, slug),
    status: (slug: string): Promise<RcaStatusPayload> => invoke(IPC.rcaStatus, slug),
    confirm: (
      slug: string,
      jobId: number,
      assignments: RoleAssignment[],
      edited: RcaDraft,
      /** Per-report section ids to omit from the written artifacts (and from what posts to
       *  Jira). Omitted → nothing dropped, byte-identical to a confirm without it. */
      dropped?: RcaDroppedSections
    ): Promise<void> => invoke(IPC.rcaConfirm, slug, jobId, assignments, edited, dropped),
    post: (slug: string): Promise<PostResults> => invoke(IPC.rcaPost, slug),
    renderPreview: (
      slug: string,
      edited: RcaDraft,
      dropped?: RcaDroppedSections
    ): Promise<{ exec: string; tech: string }> =>
      invoke(IPC.rcaRenderPreview, slug, edited, dropped),
    onRcaChanged: (cb: (p: RcaStatusPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: RcaStatusPayload): void => cb(p)
      ipcRenderer.on(IPC.rcaChanged, listener)
      return () => ipcRenderer.removeListener(IPC.rcaChanged, listener)
    },
    readMarkdown: (slug: string): Promise<{ exec: string; tech: string } | null> =>
      invoke(IPC.rcaReadMarkdown, slug),
    saveMarkdown: (slug: string, kind: 'exec' | 'tech', body: string): Promise<void> =>
      invoke(IPC.rcaSaveMarkdown, slug, kind, body),
    handEdited: (slug: string): Promise<{ exec: boolean; tech: boolean }> =>
      invoke(IPC.rcaHandEdited, slug),
    /** For a github-provider case with a linked issue: the repo's visibility
     *  ('PUBLIC' | 'PRIVATE' | 'UNKNOWN'). null for anything else (not github, no jiraKey). */
    ticketVisibility: (slug: string): Promise<string | null> => invoke(IPC.ticketVisibility, slug)
  },
  search: {
    query: (q: string, filters?: SearchFilters): Promise<UnifiedSearchResult> =>
      invoke(IPC.searchQuery, q, filters)
  },
  chat: {
    search: (caseSlug: string, q: string): Promise<ChatSearchResult> =>
      invoke(IPC.chatSearch, caseSlug, q)
  },
  agent: {
    send: (caseSlug: string, sessionId: number, text: string, composed?: boolean) =>
      invoke(IPC.agentSend, caseSlug, sessionId, text, composed),
    interrupt: (caseSlug: string, sessionId: number) =>
      invoke(IPC.agentInterrupt, caseSlug, sessionId),
    respond: (caseSlug: string, sessionId: number, d: ApprovalDecision) =>
      invoke(IPC.agentRespond, caseSlug, sessionId, d),
    answerDialog: (caseSlug: string, sessionId: number, a: DialogAnswer) =>
      invoke(IPC.agentAnswerDialog, caseSlug, sessionId, a),
    authStatus: (force?: boolean) => invoke(IPC.agentAuthStatus, force),
    onAuthChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.agentAuthChanged, listener)
      return () => ipcRenderer.removeListener(IPC.agentAuthChanged, listener)
    },
    history: (caseSlug: string, sessionId: number): Promise<AgentEvent[]> =>
      invoke(IPC.agentHistory, caseSlug, sessionId),
    preflight: () => invoke(IPC.agentPreflight),
    onEvent: (cb: (e: AgentEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: AgentEvent): void => cb(ev)
      ipcRenderer.on(IPC.agentEventChannel, listener)
      return () => ipcRenderer.removeListener(IPC.agentEventChannel, listener)
    }
  },
  sessions: {
    list: (caseSlug: string): Promise<SessionSummary[]> => invoke(IPC.sessionsList, caseSlug),
    create: (caseSlug: string): Promise<SessionSummary> => invoke(IPC.sessionsCreate, caseSlug),
    rename: (sessionId: number, title: string): Promise<void> =>
      invoke(IPC.sessionsRename, sessionId, title),
    /** Re-pin a chat to a provider instance + model. `changed` is true when the model pin
     *  itself actually changed; `permissionMode` is the session's permission_mode AFTER any
     *  reconciliation this re-pin triggered (see reconcilePermissionModeForDriver) — the
     *  caller patches its cached session row with it so the composer's chip/menu don't keep
     *  naming a mode the new driver just dropped. */
    setModel: (
      sessionId: number,
      instanceId: string,
      model: string
    ): Promise<{ changed: boolean; permissionMode: PermissionMode | null }> =>
      invoke(IPC.sessionsSetModel, sessionId, instanceId, model),
    /** Replace this chat's option selections. Resolves true when it actually changed. */
    setRunOptions: (sessionId: number, sel: RunOptionSelection[]): Promise<boolean> =>
      invoke(IPC.sessionsSetRunOptions, sessionId, sel),
    /** Pin this chat's permission mode. Resolves true when it actually changed. */
    setPermissionMode: (sessionId: number, mode: PermissionMode): Promise<boolean> =>
      invoke(IPC.sessionsSetPermissionMode, sessionId, mode),
    delete: (caseSlug: string, sessionId: number): Promise<void> =>
      invoke(IPC.sessionsDelete, caseSlug, sessionId),
    /** What a rewind to `anchorTurnId` would do: the tail that would grey out, the findings
     *  split, external actions that can't be undone, and (native drivers) what file restore
     *  would look like. Read-only — makes nothing happen. */
    rewindPreview: (
      caseSlug: string,
      sessionId: number,
      anchorTurnId: number
    ): Promise<RewindPreview> =>
      invoke(IPC.sessionsRewindPreview, caseSlug, sessionId, anchorTurnId),
    /** Discard every turn after `anchorTurnId` in this chat. Resolves with the discarded tail's
     *  first prompt, for prefilling the composer.
     *
     *  `filesUnavailable`: the preview the user confirmed reported `files.error`, so main must
     *  branch the conversation without attempting the file restore. Passed from here because
     *  main no longer re-runs the driver's dry run — the dialog the user agreed to is the
     *  authority on what was promised. */
    rewind: (
      caseSlug: string,
      sessionId: number,
      anchorTurnId: number,
      opts?: { filesUnavailable?: boolean }
    ): Promise<RewindResult> => invoke(IPC.sessionsRewind, caseSlug, sessionId, anchorTurnId, opts),
    /** What branching a branch at `anchorTurnId` would ACTUALLY get. Main decides this per
     *  anchor (driver hooks + cursor + that turn's provider id); the renderer's own
     *  `capabilitiesFor(...).branching` is a per-DRIVER fact and disagrees whenever the anchor
     *  carries no provider id (V2/V14) or settings have not loaded. Read-only. */
    branchPreview: (
      caseSlug: string,
      sessionId: number,
      anchorTurnId: number
    ): Promise<{ branching: Branching }> =>
      invoke(IPC.sessionsBranchPreview, caseSlug, sessionId, anchorTurnId),
    /** Branch a new sibling chat that inherits everything up to and including
     *  `anchorTurnId`, leaving this chat untouched. */
    fork: (caseSlug: string, sessionId: number, anchorTurnId: number): Promise<SessionSummary> =>
      invoke(IPC.sessionsFork, caseSlug, sessionId, anchorTurnId),
    /** Broadcast: this case's chats/turns changed (a rewind or a fork happened, possibly in
     *  another window) — re-read `sessions.list`. */
    onChanged: (cb: (caseSlug: string) => void): (() => void) => {
      const listener = (_e: unknown, caseSlug: string): void => cb(caseSlug)
      ipcRenderer.on(IPC.sessionsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.sessionsChanged, listener)
    }
  },
  models: {
    /** The option-bearing model catalog this instance's CLI reports. Empty for
     *  drivers with no runtime catalog. */
    catalog: (instanceId: string): Promise<ModelOptionInfo[]> =>
      invoke(IPC.modelsCatalog, instanceId),
    /** Drop the cached catalog and ask the CLI again — the Settings "Refresh models" action. */
    refresh: (instanceId: string): Promise<ModelOptionInfo[]> =>
      invoke(IPC.modelsRefresh, instanceId),
    /** The cached catalog was invalidated (sign-in or account change): refetch. */
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.modelsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.modelsChanged, listener)
    }
  },
  modes: {
    /** The modes available to a case right now, given its current mode context. */
    available: (caseSlug: string): Promise<ModeId[]> => invoke(IPC.modesAvailable, caseSlug)
  },
  providers: {
    /** Per-instance provider status for the settings page. */
    statuses: (): Promise<ProviderStatus[]> => invoke(IPC.providerStatuses),
    /** Re-probe every enabled provider; resolves with the fresh list. */
    refresh: (): Promise<ProviderStatus[]> => invoke(IPC.providerRefresh),
    onChanged: (cb: () => void): (() => void) => {
      const h = (): void => cb()
      ipcRenderer.on(IPC.providersChanged, h)
      return () => ipcRenderer.removeListener(IPC.providersChanged, h)
    }
  },
  workspaces: {
    pick: () => invoke(IPC.workspacesPick),
    link: (caseSlug: string, repoPath: string): Promise<LinkWorkspaceResult> =>
      invoke(IPC.workspacesLink, caseSlug, repoPath),
    recent: (): Promise<RecentRepo[]> => invoke(IPC.workspacesRecent),
    dismissPromote: (repoPath: string): Promise<void> =>
      invoke(IPC.workspacesDismissPromote, repoPath),
    setDefault: (repoPath: string): Promise<void> => invoke(IPC.workspacesSetDefault, repoPath),
    /** `needs-confirm` means the checkout holds work: ask, then call again with `force`. */
    unlink: (
      caseSlug: string,
      repoPath: string,
      opts?: { force?: boolean }
    ): Promise<WorkspaceUnlinkResult> => invoke(IPC.workspacesUnlink, caseSlug, repoPath, opts),
    list: (caseSlug: string) => invoke(IPC.workspacesList, caseSlug),
    refs: (caseSlug: string): Promise<BundleWorkspaceRef[]> => invoke(IPC.workspacesRefs, caseSlug),
    readSnippet: (
      caseSlug: string,
      repoName: string,
      relPath: string,
      start: number,
      end?: number,
      atSha?: string
    ): Promise<RepoSnippetResult> =>
      invoke(IPC.workspacesReadSnippet, caseSlug, repoName, relPath, start, end, atSha),
    readText: (
      caseSlug: string,
      repoName: string,
      relPath: string,
      focusStart: number
    ): Promise<RepoTextResult> =>
      invoke(IPC.workspacesReadText, caseSlug, repoName, relPath, focusStart),
    onChanged: (cb: (caseSlug: string) => void): (() => void) => {
      const listener = (_e: unknown, caseSlug: string): void => cb(caseSlug)
      ipcRenderer.on(IPC.workspacesChanged, listener)
      return () => ipcRenderer.removeListener(IPC.workspacesChanged, listener)
    }
  },
  pr: {
    // `input` is either free text (typed into the Repos rail, parsed in main) or an
    // already-resolved ref (a PR picker selection) — the handler tells them apart by shape.
    link: (caseSlug: string, input: string | PrRef): Promise<PrBinding> =>
      invoke(IPC.prLink, caseSlug, input),
    list: (caseSlug: string): Promise<PrBinding[]> => invoke(IPC.prList, caseSlug),
    /** Removes the binding, then asks the PR's checkout to leave. `checkout` says whether it
     *  did; a checkout holding work is kept and reported, never discarded here. */
    unlink: (caseSlug: string, bindingId: number): Promise<PrUnlinkResult> =>
      invoke(IPC.prUnlink, caseSlug, bindingId),
    search: (caseSlug: string): Promise<PrSearchResult> => invoke(IPC.prSearch, caseSlug),
    statusList: (caseSlugs: string[]): Promise<Record<string, PrStatus>> =>
      invoke(IPC.prStatusList, caseSlugs),
    statusRefresh: (caseSlugs: string[]): Promise<Record<string, PrStatus>> =>
      invoke(IPC.prStatusRefresh, caseSlugs),
    onStatusChanged: (cb: (slugs: string[]) => void): (() => void) => {
      const h = (_e: unknown, slugs: string[]): void => cb(slugs)
      ipcRenderer.on(IPC.prStatusChanged, h)
      return () => ipcRenderer.removeListener(IPC.prStatusChanged, h)
    }
  },
  graph: {
    build: (
      repoPath: string,
      scope: string | null
    ): Promise<{ started: boolean; missing?: true }> => invoke(IPC.graphBuild, repoPath, scope),
    status: (repoPath: string): Promise<GraphStatusRow[]> => invoke(IPC.graphStatus, repoPath),
    install: (): Promise<{ ok: boolean; log: string }> => invoke(IPC.graphInstall),
    onBuilding: (
      cb: (p: { repoPath: string; scope: string | null; active: boolean }) => void
    ): (() => void) => {
      const listener = (
        _e: unknown,
        p: { repoPath: string; scope: string | null; active: boolean }
      ): void => cb(p)
      ipcRenderer.on(IPC.graphBuilding, listener)
      return () => ipcRenderer.removeListener(IPC.graphBuilding, listener)
    },
    onChanged: (cb: (p: { repoPath: string }) => void): (() => void) => {
      const listener = (_e: unknown, p: { repoPath: string }): void => cb(p)
      ipcRenderer.on(IPC.graphChanged, listener)
      return () => ipcRenderer.removeListener(IPC.graphChanged, listener)
    },
    onProgress: (cb: (p: GraphProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: GraphProgress): void => cb(p)
      ipcRenderer.on(IPC.graphProgress, listener)
      return () => ipcRenderer.removeListener(IPC.graphProgress, listener)
    }
  },
  skills: {
    list: (): Promise<SkillsPayload> => invoke(IPC.skillsList),
    deleteUser: (name: string): Promise<SkillsPayload> => invoke(IPC.skillsDeleteUser, name),
    read: (name: string): Promise<SkillReadPayload> => invoke(IPC.skillsRead, name),
    write: (name: string, content: string, baseHash: string | null): Promise<SkillsWriteResult> =>
      invoke(IPC.skillsWrite, name, content, baseHash),
    listFiles: (name: string): Promise<SkillFileEntry[]> => invoke(IPC.skillsListFiles, name),
    readFile: (name: string, relPath: string): Promise<SkillFileRead | null> =>
      invoke(IPC.skillsReadFile, name, relPath),
    writeFile: (
      name: string,
      relPath: string,
      content: string,
      baseHash: string | null
    ): Promise<SkillFileWriteResult> =>
      invoke(IPC.skillsWriteFile, name, relPath, content, baseHash),
    deleteFile: (name: string, relPath: string): Promise<void> =>
      invoke(IPC.skillsDeleteFile, name, relPath),
    renameFile: (name: string, from: string, to: string): Promise<void> =>
      invoke(IPC.skillsRenameFile, name, from, to),
    fork: (name: string, newName?: string): Promise<{ name: string; skills: SkillListItem[] }> =>
      invoke(IPC.skillsFork, name, newName),
    scanImport: (source: SkillImportSource): Promise<SkillImportCandidate[]> =>
      invoke(IPC.skillsImportScan, source),
    applyImport: (items: SkillImportItem[]): Promise<SkillImportApplyResult> =>
      invoke(IPC.skillsImportApply, items),
    /** Fires in every window when any of them writes a skill — the editor window included. */
    onChanged: (cb: (p: SkillsPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: SkillsPayload): void => cb(p)
      ipcRenderer.on(IPC.skillsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.skillsChanged, listener)
    }
  },
  authoring: {
    draft: (req: AuthoringRequest): Promise<AuthoringResult> => invoke(IPC.authoringDraft, req),
    improve: (req: AuthoringRequest): Promise<AuthoringResult> => invoke(IPC.authoringImprove, req)
  },
  editor: {
    /** Open (or focus) the editor window on an asset. Callable from any window. */
    open: (req: EditorOpenRequest): Promise<void> => invoke(EDITOR_IPC.open, req),
    onOpenTab: (cb: (req: EditorOpenRequest) => void): (() => void) => {
      const h = (_e: unknown, req: EditorOpenRequest): void => cb(req)
      ipcRenderer.on(EDITOR_IPC.openTab, h)
      return () => {
        ipcRenderer.off(EDITOR_IPC.openTab, h)
      }
    },
    setDirty: (count: number): void => {
      ipcRenderer.send(EDITOR_IPC.dirtyState, count)
    },
    onCloseRequested: (cb: (info: { dirtyCount: number }) => void): (() => void) => {
      const h = (_e: unknown, info: { dirtyCount: number }): void => cb(info)
      ipcRenderer.on(EDITOR_IPC.closeRequested, h)
      return () => {
        ipcRenderer.off(EDITOR_IPC.closeRequested, h)
      }
    },
    respondClose: (allow: boolean): void => {
      ipcRenderer.send(EDITOR_IPC.closeResponse, allow)
    },
    /** Fire-and-forget: main owns the debounce, so the renderer never waits on a write. */
    draftChanged: (change: DraftChange): void => {
      ipcRenderer.send(EDITOR_IPC.draftChanged, change)
    },
    onDraftSaved: (cb: (saved: DraftSaved) => void): (() => void) => {
      const h = (_e: unknown, saved: DraftSaved): void => cb(saved)
      ipcRenderer.on(EDITOR_IPC.draftSaved, h)
      return () => {
        ipcRenderer.off(EDITOR_IPC.draftSaved, h)
      }
    },
    readDraft: (ref: DraftRef): Promise<DraftRecord | null> => invoke(EDITOR_IPC.draftRead, ref),
    discardDraft: (ref: DraftRef): Promise<void> => invoke(EDITOR_IPC.draftDiscard, ref),
    listDrafts: (): Promise<DraftRecord[]> => invoke(EDITOR_IPC.draftList),
    /** Atomic legacy-draft adoption, done in main (see `DraftStore.adopt`): the new key is
     *  written before the old one is discarded, so a crash mid-adoption leaves both rather than
     *  neither. Resolves `true` once the write actually landed. */
    adoptDraft: (req: DraftAdoptRequest): Promise<boolean> => invoke(EDITOR_IPC.draftAdopt, req),
    /** Fire-and-forget: main owns the debounce, so the renderer never waits on a write. */
    tabsChanged: (tabs: PersistedTabs): void => {
      ipcRenderer.send(EDITOR_IPC.tabsChanged, tabs)
    },
    onRestoreTabs: (cb: (tabs: PersistedTabs) => void): (() => void) => {
      const h = (_e: unknown, tabs: PersistedTabs): void => cb(tabs)
      ipcRenderer.on(EDITOR_IPC.restoreTabs, h)
      return () => {
        ipcRenderer.off(EDITOR_IPC.restoreTabs, h)
      }
    },
    /** Every asset quick open can offer (spec §6.2). Read on demand — main does not cache it. */
    corpus: (): Promise<CorpusItem[]> => invoke(EDITOR_IPC.corpus),
    findReferences: (req: FindReferencesRequest): Promise<ReferenceHit[]> =>
      invoke(EDITOR_IPC.findReferences, req)
  },
  bundle: {
    export: (caseSlug: string, includeTranscripts: boolean): Promise<BundleExportResult | null> =>
      invoke(IPC.bundleExport, caseSlug, includeTranscripts),
    inspect: (): Promise<BundleInspectResult | null> => invoke(IPC.bundleInspect),
    import: (zipPath: string, slug: string): Promise<BundleImportResult> =>
      invoke(IPC.bundleImport, zipPath, slug)
  },
  hivemind: {
    get: (): Promise<HivemindPayload> => invoke(IPC.hivemindGet),
    check: (): Promise<HivemindCheckResult> => invoke(IPC.hivemindCheck),
    sync: (): Promise<HivemindPayload> => invoke(IPC.hivemindSync),
    install: (
      kind: 'skill' | 'reference',
      name: string,
      opts?: { overwriteLocalEdits?: boolean }
    ): Promise<HivemindPayload> => invoke(IPC.hivemindInstall, kind, name, opts),
    uninstallSkill: (name: string): Promise<HivemindPayload> =>
      invoke(IPC.hivemindUninstallSkill, name),
    uninstallReference: (name: string): Promise<HivemindPayload> =>
      invoke(IPC.hivemindUninstallReference, name),
    claimReference: (name: string): Promise<HivemindPayload> =>
      invoke(IPC.hivemindClaimReference, name),
    diff: (kind: 'skill' | 'reference', name: string): Promise<string> =>
      invoke(IPC.hivemindDiff, kind, name),
    localDivergence: (name: string): Promise<LocalDivergence> =>
      invoke(IPC.hivemindLocalDivergence, name),
    pushPreview: (kind: 'skill' | 'reference', name: string): Promise<string> =>
      invoke(IPC.hivemindPushPreview, kind, name),
    push: (kind: 'skill' | 'reference', name: string, title: string): Promise<HivemindPushResult> =>
      invoke(IPC.hivemindPush, kind, name, title),
    pushStatus: (kind: 'skill' | 'reference', name: string): Promise<PushStatus> =>
      invoke(IPC.hivemindPushStatus, kind, name),
    pushExecutables: (name: string): Promise<string[]> => invoke(IPC.hivemindPushExecutables, name),
    initPreview: (): Promise<HivemindInitPreview> => invoke(IPC.hivemindInitPreview),
    init: (): Promise<HivemindInitResult> => invoke(IPC.hivemindInit)
  },
  proposals: {
    list: (): Promise<ProposalsPayload> => invoke(IPC.proposalsList),
    accept: (
      file: string,
      editedContent?: string,
      editedFiles?: Record<string, string>
    ): Promise<ProposalsPayload & { accepted: AcceptedTarget }> =>
      invoke(IPC.proposalsAccept, file, editedContent, editedFiles),
    reject: (file: string, reason?: RejectReason): Promise<ProposalsPayload> =>
      invoke(IPC.proposalsReject, file, reason),
    delete: (file: string, expectedDate?: string): Promise<ProposalsPayload> =>
      invoke(IPC.proposalsDelete, file, expectedDate),
    onChanged: (cb: (c: ProposalCounts) => void): (() => void) => {
      const listener = (_e: unknown, c: ProposalCounts): void => cb(c)
      ipcRenderer.on(IPC.proposalsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.proposalsChanged, listener)
    },
    rejectDigest: (): Promise<RejectDigest | null> => invoke(IPC.proposalsRejectDigest)
  },
  access: {
    get: (): Promise<AgentAccessPayload> => invoke(IPC.accessGet),
    patch: (p: unknown): Promise<AgentAccessPayload> => invoke(IPC.accessPatch, p),
    onChanged: (cb: (p: AgentAccessPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: AgentAccessPayload): void => cb(p)
      ipcRenderer.on(IPC.accessChanged, listener)
      return () => ipcRenderer.removeListener(IPC.accessChanged, listener)
    }
  },
  refsync: {
    get: (): Promise<RefSyncPayload> => invoke(IPC.refsyncGet),
    validateSpace: (
      key: string
    ): Promise<JiraResult<{ space: ConfluenceSpace; root: TreeNodeVM }>> =>
      invoke(IPC.refsyncValidateSpace, key),
    children: (spaceKey: string, pageId: string): Promise<JiraResult<TreeNodeVM[]>> =>
      invoke(IPC.refsyncChildren, spaceKey, pageId),
    saveSpace: (space: unknown): Promise<RefSyncPayload> => invoke(IPC.refsyncSaveSpace, space),
    removeSpace: (key: string): Promise<RefSyncPayload> => invoke(IPC.refsyncRemoveSpace, key),
    sync: (key: string): Promise<JiraResult<SyncReport>> => invoke(IPC.refsyncSync, key),
    applyDrafts: (
      syncId: string,
      targets: string[]
    ): Promise<{ written: string[]; skipped: Array<{ target: string; reason: string }> }> =>
      invoke(IPC.refsyncApplyDrafts, syncId, targets),
    /** Remove references to pages that vanished upstream, for the approved targets. */
    prune: (
      syncId: string,
      targets: string[]
    ): Promise<{
      removed: string[]
      trimmed: string[]
      skipped: Array<{ target: string; reason: string }>
    }> => invoke(IPC.refsyncPrune, syncId, targets),
    readRef: (file: string): Promise<{ file: string; content: string; hash: string }> =>
      invoke(IPC.refsyncReadRef, file),
    writeRef: (file: string, content: string, baseHash: string | null): Promise<string> =>
      invoke(IPC.refsyncWriteRef, file, content, baseHash),
    searchRefs: (query: string): Promise<string[]> => invoke(IPC.refsyncSearchRefs, query),
    deleteRef: (file: string): Promise<void> => invoke(IPC.refsyncDeleteRef, file),
    onChanged: (cb: (p: RefSyncPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: RefSyncPayload): void => cb(p)
      ipcRenderer.on(IPC.refsyncChanged, listener)
      return () => ipcRenderer.removeListener(IPC.refsyncChanged, listener)
    },
    onProgress: (cb: (p: SyncProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: SyncProgress): void => cb(p)
      ipcRenderer.on(IPC.refsyncProgress, listener)
      return () => ipcRenderer.removeListener(IPC.refsyncProgress, listener)
    }
  },
  memory: {
    topics: (): Promise<MemoryTopicsPayload> => invoke(IPC.memoryTopics),
    read: (name: string): Promise<string> => invoke(IPC.memoryRead, name),
    write: (name: string, content: string): Promise<MemoryTopicsPayload> =>
      invoke(IPC.memoryWrite, name, content),
    remove: (name: string): Promise<MemoryTopicsPayload> => invoke(IPC.memoryDelete, name),
    audit: (): Promise<MemoryAuditEntry[]> => invoke(IPC.memoryAudit),
    archive: (name: string): Promise<MemoryTopicsPayload> => invoke(IPC.memoryArchive, name),
    restore: (name: string): Promise<MemoryTopicsPayload> => invoke(IPC.memoryRestore, name)
  },
  routines: {
    list: (): Promise<RoutinesPayload> => invoke(IPC.routinesList),
    /** Static templates for the editor's "New from template" control. Read once — there is no
     *  broadcast, because the list never changes at runtime. */
    templates: (): Promise<RoutineTemplate[]> => invoke(IPC.routinesTemplates),
    /** Upsert by id. Every mutation resolves to the refreshed payload, so a caller never has
     *  to follow a write with a read. */
    save: (routine: RoutineDef): Promise<RoutinesPayload> => invoke(IPC.routinesSave, routine),
    remove: (id: string): Promise<RoutinesPayload> => invoke(IPC.routinesDelete, id),
    /** Rejects when the routine is unknown, disabled, or another run is already in flight. */
    runNow: (id: string): Promise<RoutinesPayload> => invoke(IPC.routinesRunNow, id),
    markReviewed: (runId: number): Promise<RoutinesPayload> =>
      invoke(IPC.routinesMarkReviewed, runId),
    markAllReviewed: (): Promise<RoutinesPayload> => invoke(IPC.routinesMarkAllReviewed),
    /** Promotes a draft item: applies its suggestion, clears the draft. */
    acceptItem: (itemId: number): Promise<RoutinesPayload> =>
      invoke(IPC.routinesAcceptItem, itemId),
    /** Closes a draft item's case. Rejects with no resolution given, rather than closing a case
     *  unexplained. */
    dismissItem: (itemId: number, resolution: CaseResolution): Promise<RoutinesPayload> =>
      invoke(IPC.routinesDismissItem, itemId, resolution),
    /** Payload-free: the listener re-reads `list()`, so a missed broadcast still converges. */
    onChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.routinesChanged, listener)
      return () => ipcRenderer.removeListener(IPC.routinesChanged, listener)
    },
    /** Payload-free: main is asking for navigation, not handing over data. */
    onFocusInbox: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on(IPC.routinesFocusInbox, listener)
      return () => ipcRenderer.removeListener(IPC.routinesFocusInbox, listener)
    },
    /** Consume-once read for the window-creation case: true if a focus-inbox request was left
     *  pending when this window had to be created (main cannot push it — no listener exists yet
     *  at that point). Clears the flag on read, so a second caller (or a later mount) sees false. */
    consumeFocusInbox: (): Promise<boolean> => invoke(IPC.routinesConsumeFocusInbox)
  },
  /** Dev-only prompt surface. Exposed unconditionally — main enforces the gate, so a build
   *  without it rejects these calls rather than hiding the bridge. */
  devPrompts: {
    catalog: (): Promise<PromptCatalogPayload> => invoke(IPC.devPromptsCatalog),
    preview: (mode: string): Promise<PromptPreview> => invoke(IPC.devPromptsPreview, mode),
    setOverride: (id: string, text: string): Promise<PromptCatalogPayload> =>
      invoke(IPC.devPromptsSetOverride, id, text),
    clearOverride: (id: string): Promise<PromptCatalogPayload> =>
      invoke(IPC.devPromptsClearOverride, id),
    clearAll: (): Promise<PromptCatalogPayload> => invoke(IPC.devPromptsClearAll),
    overrides: (): Promise<string[]> => invoke(IPC.devPromptsOverrides),
    resolve: (id: string): Promise<string> => invoke(IPC.devPromptsResolve, id),
    captures: (): Promise<PromptCaptureListPayload> => invoke(IPC.devPromptsCaptures),
    capture: (caseSlug: string, sessionId: number): Promise<PromptCaptureDetail | null> =>
      invoke(IPC.devPromptsCapture, caseSlug, sessionId),
    exportDistillEval: (jobIds?: number[]): Promise<DistillEvalExportResult | null> =>
      invoke(IPC.devPromptsExportDistillEval, jobIds),
    exportAttributions: (domain?: string): Promise<AttributionExportResult | null> =>
      invoke(IPC.devPromptsExportAttributions, domain),
    onChanged: (cb: (ids: string[]) => void): (() => void) => {
      const listener = (_e: unknown, ids: string[]): void => cb(ids)
      ipcRenderer.on(IPC.devPromptsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.devPromptsChanged, listener)
    }
  },
  /** Dev-only: the agent's retraction write path, for the deterministic fake-runner gate.
   *  Exposed unconditionally like `devPrompts` — main enforces the gate. */
  devFindings: {
    retract: (id: number, reason: string): Promise<RetractResult> =>
      invoke(IPC.devFindingsRetract, id, reason)
  },
  /** The click-6-times-on-the-version unlock. Exposed unconditionally like `devPrompts` below —
   *  main enforces the gate and this is the mechanism for reaching it in a packaged build. */
  devTools: {
    unlock: (): Promise<{ devTools: boolean }> => invoke(IPC.devToolsUnlock)
  },
  worktrees: {
    list: (): Promise<WorktreeListItem[]> => invoke(IPC.worktreesList),
    forCase: (slug: string): Promise<WorktreeListItem[]> => invoke(IPC.worktreesForCase, slug),
    /** Null when there is no such checkout. Walks the tree, so ask per row, lazily. */
    size: (name: string): Promise<number | null> => invoke(IPC.worktreesSize, name),
    remove: (name: string, opts?: { force?: boolean }): Promise<WorktreeRemoveOutcome> =>
      invoke(IPC.worktreesRemove, name, opts),
    reveal: (name: string): Promise<void> => invoke(IPC.worktreesReveal, name)
  },
  settings: {
    get: () => invoke(IPC.settingsGet),
    patch: (p: unknown) => invoke(IPC.settingsPatch, p),
    /** Omit `ids` to probe every declared tool; pass a list to re-probe just those. */
    probeTools: (ids?: readonly string[]) => invoke(IPC.settingsProbeTools, ids),
    pickPath: (mode: 'file' | 'directory') => invoke(IPC.settingsPickPath, mode),
    reveal: (what: 'dataRoot' | 'settingsFile') => invoke(IPC.settingsReveal, what),
    setDataRoot: (): Promise<{ changed: boolean }> => invoke(IPC.settingsSetDataRoot),
    onChanged: (cb: (p: SettingsPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: SettingsPayload): void => cb(p)
      ipcRenderer.on(IPC.settingsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.settingsChanged, listener)
    }
  },
  onboarding: {
    seedSample: (): Promise<SeedSampleResult> => invoke(IPC.onboardingSeedSample)
  },
  connectors: {
    get: () => invoke(IPC.connectorsGet),
    patch: (p: unknown) => invoke(IPC.connectorsPatch, p),
    test: (id: string) => invoke(IPC.connectorsTest, id),
    oauth: (id: string) => invoke(IPC.connectorsOauth, id),
    oauthCode: (id: string, code: string) => invoke(IPC.connectorsOauthCode, id, code),
    onChanged: (cb: (p: ConnectorsPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: ConnectorsPayload): void => cb(p)
      ipcRenderer.on(IPC.connectorsChanged, listener)
      return () => ipcRenderer.removeListener(IPC.connectorsChanged, listener)
    }
  },
  secrets: {
    set: (name: string, value: string) => invoke(IPC.secretsSet, name, value),
    has: (name: string) => invoke(IPC.secretsHas, name),
    delete: (name: string) => invoke(IPC.secretsDelete, name)
  },
  jira: {
    preview: (key: string): Promise<JiraResult<TicketPreview>> => invoke(IPC.jiraPreview, key),
    createCase: (input: {
      slug: string
      title: string
      key: string
      sources?: string[]
    }): Promise<JiraResult<CaseRecord>> => invoke(IPC.jiraCreateCase, input),
    ingestAttachments: (
      caseSlug: string,
      jiraKey: string,
      attachments: JiraAttachmentInfo[]
    ): Promise<JiraResult<JiraAttachmentProgress[]>> =>
      invoke(IPC.jiraIngestAttachments, caseSlug, jiraKey, attachments),
    refreshCase: (caseSlug: string): Promise<JiraResult<JiraRefreshSummary>> =>
      invoke(IPC.jiraRefreshCase, caseSlug),
    markReviewed: (caseSlug: string): Promise<JiraResult<CaseRecord>> =>
      invoke(IPC.jiraMarkReviewed, caseSlug),
    setAttachmentSelection: (
      caseSlug: string,
      deselectedIds: string[]
    ): Promise<JiraResult<CaseRecord>> =>
      invoke(IPC.jiraSetAttachmentSelection, caseSlug, deselectedIds),
    setSourceAttachmentSelection: (
      caseSlug: string,
      key: string,
      deselectedIds: string[]
    ): Promise<JiraResult<void>> =>
      invoke(IPC.jiraSetSourceAttachmentSelection, caseSlug, key, deselectedIds),
    listSources: (caseSlug: string): Promise<JiraResult<JiraSourceLink[]>> =>
      invoke(IPC.jiraListSources, caseSlug),
    addSource: (caseSlug: string, key: string): Promise<JiraResult<JiraIssuePreview>> =>
      invoke(IPC.jiraAddSource, caseSlug, key),
    removeSource: (caseSlug: string, key: string): Promise<JiraResult<void>> =>
      invoke(IPC.jiraRemoveSource, caseSlug, key),
    openIssue: (caseSlug: string): Promise<void> => invoke(IPC.jiraOpenIssue, caseSlug),
    /** The site's issue link-type catalogue, for the clone-link-type picker. */
    linkTypes: (): Promise<JiraResult<JiraLinkType[]>> => invoke(IPC.jiraLinkTypes),
    onAttachmentProgress: (cb: (p: JiraAttachmentProgress) => void): (() => void) => {
      const listener = (_e: unknown, p: JiraAttachmentProgress): void => cb(p)
      ipcRenderer.on(IPC.jiraAttachmentProgress, listener)
      return () => ipcRenderer.removeListener(IPC.jiraAttachmentProgress, listener)
    },
    syncAll: (): Promise<JiraResult<JiraSyncAllSummary>> => invoke(IPC.jiraSyncAll),
    onSyncProgress: (cb: (p: { done: number; total: number }) => void): (() => void) => {
      const listener = (_e: unknown, p: { done: number; total: number }): void => cb(p)
      ipcRenderer.on(IPC.jiraSyncProgress, listener)
      return () => ipcRenderer.removeListener(IPC.jiraSyncProgress, listener)
    }
  },
  health: {
    list: () => invoke(IPC.healthList),
    run: (ids?: string[]) => invoke(IPC.healthRun, ids),
    onResult: (cb: (r: HealthCheckResult) => void): (() => void) => {
      const listener = (_e: unknown, r: HealthCheckResult): void => cb(r)
      ipcRenderer.on(IPC.healthResult, listener)
      return () => ipcRenderer.removeListener(IPC.healthResult, listener)
    }
  },
  diagnostics: {
    latest: (): Promise<DiagnosticsSnapshot | null> => invoke(IPC.diagnosticsLatest),
    subscribe: (): Promise<void> => invoke(IPC.diagnosticsSubscribe),
    unsubscribe: (): Promise<void> => invoke(IPC.diagnosticsUnsubscribe),
    retrySidecar: (): Promise<void> => invoke(IPC.diagnosticsRetrySidecar),
    history: (windowMs: number): Promise<DiagnosticsHistory | null> =>
      invoke(IPC.diagnosticsHistory, windowMs),
    terminate: (id: string): Promise<TerminateResult> => invoke(IPC.diagnosticsTerminate, id),
    onSample: (cb: (s: DiagnosticsSnapshot) => void): (() => void) => {
      const listener = (_e: unknown, s: DiagnosticsSnapshot): void => cb(s)
      ipcRenderer.on(IPC.diagnosticsSample, listener)
      return () => ipcRenderer.removeListener(IPC.diagnosticsSample, listener)
    }
  },
  defects: {
    search: (req: CorpusSearchInput): Promise<SourceSearchResult[]> =>
      invoke(IPC.defectsSearch, req),
    test: (id: string): Promise<{ ok: true; info: CorpusInfo } | { ok: false; error: string }> =>
      invoke(IPC.defectsTest, id),
    syncNow: (id: string): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.defectsSyncNow, id),
    syncStatus: (id: string): Promise<CorpusSyncStatus | null> => invoke(IPC.defectsSyncStatus, id),
    getConfig: (id: string): Promise<CorpusAdminResult<CorpusAdminConfig>> =>
      invoke(IPC.defectsGetConfig, id),
    putConfig: (
      id: string,
      cfg: CorpusAdminConfig
    ): Promise<CorpusAdminResult<CorpusAdminConfig>> => invoke(IPC.defectsPutConfig, id, cfg),
    jqlPreview: (id: string, jql: string): Promise<CorpusAdminResult<CorpusJqlPreview>> =>
      invoke(IPC.defectsJqlPreview, id, jql)
  },
  related: {
    search: (input: RelatedSearchInput): Promise<RelatedSearchResult> =>
      invoke(IPC.relatedSearch, input),
    defect: (sourceId: string, key: string): Promise<RelatedDefectResult> =>
      invoke(IPC.relatedDefect, sourceId, key),
    sources: (): Promise<RelatedSourceInfo[]> => invoke(IPC.relatedSources),
    /** Freeze a corpus record into the case's evidence tree (spec §10). */
    attachEvidence: (
      caseSlug: string,
      sourceId: string,
      key: string
    ): Promise<RelatedAttachResult> => invoke(IPC.relatedAttachEvidence, caseSlug, sourceId, key)
  },
  sourceControl: {
    status: (): Promise<SourceControlStatus> => invoke(IPC.sourceControlStatus)
  },
  metrics: {
    global: (q?: MetricsQuery): Promise<GlobalMetrics> => invoke(IPC.metricsGlobal, q),
    case: (slug: string, q?: MetricsQuery): Promise<MetricsSummary> =>
      invoke(IPC.metricsCase, slug, q)
  },
  usage: {
    stats: (q?: { since?: string }): Promise<UsageStatsPayload> => invoke(IPC.usageStats, q)
  },
  findings: {
    list: (slug: string): Promise<FindingRow[]> => invoke(IPC.findingsList, slug),
    review: (
      id: number,
      state: ReviewState,
      reason?: FindingRejectReason
    ): Promise<FindingRow | null> => invoke(IPC.findingsReview, id, state, reason),
    /** The human's chain edit (role and/or cause). Throws with a one-line reason on a refusal. */
    update: (
      id: number,
      patch: { role?: FindingRole | null; causedBy?: number | null }
    ): Promise<FindingRow | null> => invoke(IPC.findingsUpdate, id, patch),
    clear: (caseSlug: string, mode?: ModeId): Promise<{ cleared: number }> =>
      invoke(IPC.findingsClear, caseSlug, mode),
    delete: (id: number): Promise<{ deleted: true }> => invoke(IPC.findingsDelete, id)
  },
  review: {
    /** Resolves to a blocker report (not a rejection) for states the user can fix themselves. */
    composeRunPrompt: (
      slug: string,
      sessionId: number,
      layerIds: string[]
    ): Promise<ReviewRunComposition> =>
      invoke(IPC.reviewComposeRunPrompt, slug, sessionId, layerIds),
    composeActionPrompt: (
      slug: string,
      sessionId: number,
      findingIds: number[],
      action: 'comment' | 'apply'
    ): Promise<string> =>
      invoke(IPC.reviewComposeActionPrompt, slug, sessionId, findingIds, action),
    composeCiPrompt: (slug: string, sessionId: number, checkName: string): Promise<string> =>
      invoke(IPC.reviewComposeCiPrompt, slug, sessionId, checkName),
    postFindingComment: (
      slug: string,
      sessionId: number,
      findingId: number
    ): Promise<{ ok: boolean; reason?: string }> =>
      invoke(IPC.reviewPostFindingComment, slug, sessionId, findingId),
    /** The PR worktree's current head, for the findings pane's stale-finding chip. */
    worktreeHead: (slug: string): Promise<string | null> => invoke(IPC.reviewWorktreeHead, slug)
  },
  ui: {
    /** Scale the whole renderer UI uniformly (fonts, spacing, layout). */
    setZoomFactor: (factor: number): void => webFrame.setZoomFactor(factor),
    /** Report the same scale to main, so it can keep the native `titleBarOverlay` button
     *  hit-box sized to match — `setZoomFactor` above only scales the DOM. */
    setScale: (factor: number): Promise<void> => invoke(IPC.uiSetScale, factor),
    /** main → renderer: another window changed the theme; adopt it without re-persisting. */
    onThemeChanged: (cb: (theme: 'dark' | 'light') => void): (() => void) => {
      const listener = (_e: unknown, theme: 'dark' | 'light'): void => cb(theme)
      ipcRenderer.on(IPC.uiThemeChanged, listener)
      return () => {
        ipcRenderer.removeListener(IPC.uiThemeChanged, listener)
      }
    }
  },
  /** The header's own caption buttons (spec 2026-08-01-header-window-controls-design.md §3).
   *  The main window is built with no native `titleBarOverlay` on win32/linux, so these are the
   *  only way to minimize/maximize/close it there. */
  window: {
    minimize: () => invoke(IPC.windowMinimize),
    toggleMaximize: () => invoke(IPC.windowToggleMaximize),
    close: () => invoke(IPC.windowClose),
    isMaximized: (): Promise<boolean> => invoke(IPC.windowIsMaximized),
    /** main → renderer. Returns an unsubscribe function, like every other listener here. */
    onMaximizedChanged: (cb: (maximized: boolean) => void): (() => void) => {
      const listener = (_e: unknown, maximized: boolean): void => cb(maximized)
      ipcRenderer.on(IPC.windowMaximizedChanged, listener)
      return () => {
        ipcRenderer.removeListener(IPC.windowMaximizedChanged, listener)
      }
    },
    /** Whether the window is in OS full screen. Read once at startup by `watchFullScreen`,
     *  because the change events below cannot describe the state a reload lands in. */
    isFullScreen: (): Promise<boolean> => invoke(IPC.windowIsFullScreen),
    /** main → renderer. Returns an unsubscribe function, like every other listener here. */
    onFullScreenChanged: (cb: (fullScreen: boolean) => void): (() => void) => {
      const listener = (_e: unknown, fullScreen: boolean): void => cb(fullScreen)
      ipcRenderer.on(IPC.windowFullScreenChanged, listener)
      return () => {
        ipcRenderer.removeListener(IPC.windowFullScreenChanged, listener)
      }
    }
  },
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  openExternal: (url: string) => invoke(IPC.appOpenExternal, url),
  /** Three consumers: the CSS platform floors (`data-platform` in main.css) — the
   *  `.argus-titlebar-inset` rules around lines 426/489/498, and `:root[data-platform='darwin']
   *  .argus-header-inset` around line 454, the one `data-platform` rule this branch added and now
   *  the only one of the three that applies to the main window — that cannot otherwise tell a
   *  Windows build from a macOS one; `lib/platform.ts`'s `isDarwin()`, which decides whether TopBar
   *  renders Argus's own caption buttons at all; and `WindowControls`, which bails out entirely on
   *  darwin (the traffic lights are the OS's, not ours to draw). */
  platform: process.platform
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('argus', argus)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.argus = argus
}

export type ArgusApi = typeof argus
