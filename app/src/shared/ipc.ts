export const IPC = {
  casesCreate: 'cases:create',
  casesList: 'cases:list',
  caseCost: 'cases:cost',
  caseReadFindings: 'cases:read-findings',
  casesSetStatus: 'cases:set-status',
  casesSetMode: 'cases:set-mode',
  evidenceIngest: 'evidence:ingest',
  /** renderer → main: ingest in-memory bytes (pasted screenshot, dropped file). */
  evidenceIngestContent: 'evidence:ingest-content',
  evidenceList: 'evidence:list',
  evidenceRead: 'evidence:read',
  evidenceReadSnippet: 'evidence:read-snippet',
  evidenceChanged: 'evidence:changed',
  textdocOpen: 'textdoc:open',
  textdocLines: 'textdoc:lines',
  textdocSearch: 'textdoc:search',
  textdocCancelSearch: 'textdoc:cancel-search',
  /** main → renderer: streaming search result batches for the viewer find bar. */
  textdocSearchHits: 'textdoc:search-hits',
  /** main → renderer: lazy line-index build progress { key, fraction }. */
  textdocIndexProgress: 'textdoc:index-progress',
  searchQuery: 'search:query',
  chatSearch: 'chat:search',
  agentSend: 'agent:send',
  agentInterrupt: 'agent:interrupt',
  agentRespond: 'agent:respond',
  agentAnswerDialog: 'agent:answerDialog',
  agentAuthStatus: 'agent:auth-status',
  agentAuthChanged: 'agent:auth-changed',
  providerStatuses: 'providers:statuses',
  providerRefresh: 'providers:refresh',
  providersChanged: 'providers:changed',
  agentPreflight: 'agent:preflight',
  agentEventChannel: 'agent:event',
  agentHistory: 'agent:history',
  sessionsList: 'sessions:list',
  sessionsCreate: 'sessions:create',
  sessionsRename: 'sessions:rename',
  sessionsSetModel: 'sessions:set-model',
  sessionsSetRunOptions: 'sessions:set-run-options',
  sessionsSetPermissionMode: 'sessions:set-permission-mode',
  /** The runtime model catalog (option descriptors) for a provider instance — the
   *  composer needs this before any session/query exists. [] for non-Claude/disabled
   *  instances; see the handler in main/index.ts. */
  modelsCatalog: 'models:catalog',
  modelsRefresh: 'models:refresh',
  modelsChanged: 'models:changed',
  modesAvailable: 'modes:available',
  workspacesPick: 'workspaces:pick',
  workspacesLink: 'workspaces:link',
  workspacesUnlink: 'workspaces:unlink',
  workspacesList: 'workspaces:list',
  workspacesReadSnippet: 'workspaces:read-snippet',
  workspacesReadText: 'workspaces:read-text',
  /** Previously-linked repo paths, newest first — the Link-repo dropdown's source. */
  workspacesRecent: 'workspaces:recent',
  /** Permanently silence the promote-to-default prompt for one repo. */
  workspacesDismissPromote: 'workspaces:dismiss-promote',
  /** Append one repo to `general.defaultRepos`. Appends in MAIN rather than the renderer
   *  so the read-modify-write of the list cannot race a concurrent settings write. */
  workspacesSetDefault: 'workspaces:set-default',
  /** main → renderer broadcast: a case's workspace state changed (e.g. the agent
   *  materialized a worktree) — repo chips and repo snippets should refresh. */
  workspacesChanged: 'workspaces:changed',
  prLink: 'pr:link',
  prList: 'pr:list',
  prStatusList: 'pr-status:list',
  prStatusRefresh: 'pr-status:refresh',
  /** main → renderer broadcast: these cases' cached PR/CI status changed. The payload is the
   *  slug list; every listener re-reads the cache rather than trusting a pushed status. */
  prStatusChanged: 'pr-status:changed',
  prUnlink: 'pr:unlink',
  prSearch: 'pr:search',
  skillsList: 'skills:list',
  skillsDeleteUser: 'skills:delete-user',
  skillsRead: 'skills:read',
  skillsWrite: 'skills:write',
  skillsFork: 'skills:fork',
  skillsListFiles: 'skills:listFiles',
  skillsReadFile: 'skills:readFile',
  skillsWriteFile: 'skills:writeFile',
  skillsDeleteFile: 'skills:deleteFile',
  skillsRenameFile: 'skills:renameFile',
  /** renderer → main: scan a Claude Code skills directory (global `~/.claude/skills`, or a
   *  project's `<dir>/.claude/skills`) for skills that could be imported into the Library. */
  skillsImportScan: 'skills:import-scan',
  /** renderer → main: copy the selected scanned skills into skills-user. */
  skillsImportApply: 'skills:import-apply',
  /** main → renderer broadcast: the skill list changed. Carries the full `SkillsPayload`, so a
   *  window that did not perform the write (the Library, while the editor window saves) can
   *  adopt the new list without a refetch. */
  skillsChanged: 'skills:changed',
  authoringDraft: 'authoring:draft',
  authoringImprove: 'authoring:improve',
  settingsGet: 'settings:get',
  settingsPatch: 'settings:patch',
  settingsChanged: 'settings:changed',
  settingsProbeTools: 'settings:probe-tools',
  settingsPickPath: 'settings:pick-path',
  settingsReveal: 'settings:reveal',
  settingsSetDataRoot: 'settings:set-data-root',
  /** renderer → main: the click-6-times-on-the-version gesture. Persists the dev-tools unlock
   *  marker (spec §6 follow-up); takes effect after a restart. */
  devToolsUnlock: 'dev-tools:unlock',
  connectorsGet: 'connectors:get',
  connectorsPatch: 'connectors:patch',
  connectorsChanged: 'connectors:changed',
  connectorsTest: 'connectors:test',
  connectorsOauth: 'connectors:oauth',
  connectorsOauthCode: 'connectors:oauth-code',
  secretsSet: 'secrets:set',
  secretsHas: 'secrets:has',
  secretsDelete: 'secrets:delete',
  healthList: 'health:list',
  healthRun: 'health:run',
  healthResult: 'health:result',
  diagnosticsLatest: 'diagnostics:latest',
  diagnosticsSubscribe: 'diagnostics:subscribe',
  diagnosticsUnsubscribe: 'diagnostics:unsubscribe',
  diagnosticsRetrySidecar: 'diagnostics:retry-sidecar',
  /** renderer → main: `{ windowMs }` → a bucketed DiagnosticsHistory. */
  diagnosticsHistory: 'diagnostics:history',
  /** renderer → main: a row id → a TerminateResult. */
  diagnosticsTerminate: 'diagnostics:terminate',
  /** main → renderer: a new DiagnosticsSnapshot. */
  diagnosticsSample: 'diagnostics:sample',
  sourceControlStatus: 'sourcecontrol:status',
  appOpenExternal: 'app:open-external',
  jiraPreview: 'jira:preview',
  jiraCreateCase: 'jira:create-case',
  jiraIngestAttachments: 'jira:ingest-attachments',
  jiraRefreshCase: 'jira:refresh-case',
  jiraMarkReviewed: 'jira:mark-reviewed',
  jiraSyncAll: 'jira:sync-all',
  jiraSyncProgress: 'jira:sync-progress',
  jiraAttachmentProgress: 'jira:attachment-progress',
  jiraSetAttachmentSelection: 'jira:set-attachment-selection',
  jiraSetSourceAttachmentSelection: 'jira:set-source-attachment-selection',
  jiraListSources: 'jira:list-sources',
  jiraAddSource: 'jira:add-source',
  jiraRemoveSource: 'jira:remove-source',
  jiraOpenIssue: 'jira:open-issue',
  jiraLinkTypes: 'jira:link-types',
  accessGet: 'access:get',
  accessPatch: 'access:patch',
  accessChanged: 'access:changed',
  memoryTopics: 'memory:topics',
  memoryRead: 'memory:read',
  memoryWrite: 'memory:write',
  memoryDelete: 'memory:delete',
  memoryAudit: 'memory:audit',
  memoryArchive: 'memory:archive',
  memoryRestore: 'memory:restore',
  /** Dev-only prompt surface. Both handlers re-check the dev-tools gate in main — hiding the
   *  page in the renderer is presentation, not enforcement. */
  devPromptsCatalog: 'dev-prompts:catalog',
  devPromptsPreview: 'dev-prompts:preview',
  devPromptsSetOverride: 'dev-prompts:set-override',
  devPromptsClearOverride: 'dev-prompts:clear-override',
  devPromptsClearAll: 'dev-prompts:clear-all',
  devPromptsOverrides: 'dev-prompts:overrides',
  devPromptsResolve: 'dev-prompts:resolve',
  devPromptsCaptures: 'dev-prompts:captures',
  devPromptsCapture: 'dev-prompts:capture',
  devPromptsExportDistillEval: 'dev-prompts:export-distill-eval',
  devPromptsExportAttributions: 'dev-prompts:export-attributions',
  devFindingsRetract: 'dev-findings:retract',
  /** main → renderer: active override ids changed; the banner and the page both re-read. */
  devPromptsChanged: 'dev-prompts:changed',
  bundleExport: 'bundle:export',
  bundleInspect: 'bundle:inspect',
  bundleImport: 'bundle:import',
  workspacesRefs: 'workspaces:refs',
  hivemindGet: 'hivemind:get',
  hivemindCheck: 'hivemind:check',
  hivemindSync: 'hivemind:sync',
  hivemindInstall: 'hivemind:install',
  hivemindUninstallSkill: 'hivemind:uninstall-skill',
  hivemindUninstallReference: 'hivemind:uninstall-reference',
  hivemindClaimReference: 'hivemind:claim-reference',
  hivemindDiff: 'hivemind:diff',
  hivemindLocalDivergence: 'hivemind:local-divergence',
  hivemindPushPreview: 'hivemind:push-preview',
  hivemindPush: 'hivemind:push',
  hivemindPushStatus: 'hivemind:push-status',
  hivemindPushExecutables: 'hivemind:push-executables',
  hivemindInitPreview: 'hivemind:init-preview',
  hivemindInit: 'hivemind:init',
  proposalsList: 'proposals:list',
  proposalsAccept: 'proposals:accept',
  proposalsReject: 'proposals:reject',
  proposalsDelete: 'proposals:delete',
  proposalsChanged: 'proposals:changed',
  proposalsRejectDigest: 'proposals:reject-digest',
  filesList: 'files:list',
  filesRead: 'files:read',
  filesOpen: 'files:open',
  filesReveal: 'files:reveal',
  filesChanged: 'files:changed',
  /** main → renderer: one evidence file's index/extract progress. */
  evidenceProgress: 'evidence:progress',
  /** main → renderer: a case's aggregate ingest-queue progress. */
  evidenceQueueProgress: 'evidence:queue-progress',
  packsArtifactMeta: 'packs:artifact-meta',
  packsReferenceRouting: 'packs:reference-routing',
  packsList: 'packs:list',
  packsPickBundle: 'packs:pick-bundle',
  packsInspect: 'packs:inspect',
  packsInspectRepo: 'packs:inspect-repo',
  packsPlanBundle: 'packs:plan-bundle',
  /** Plan an install whose root comes from a GitHub release, so its dependencies resolve too. */
  packsPlanRepo: 'packs:plan-repo',
  packsApplyPlan: 'packs:apply-plan',
  packsInstall: 'packs:install',
  packsUninstall: 'packs:uninstall',
  packsRelaunch: 'packs:relaunch',
  packsCheckUpdates: 'packs:check-updates',
  packsApplyUpdate: 'packs:apply-update',
  packsChanged: 'packs:changed',
  updateStatus: 'update:status',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateRestart: 'update:restart',
  updateChanged: 'update:changed',
  currencyGet: 'currency:get',
  currencySurveyNow: 'currency:survey-now',
  currencyChanged: 'currency:changed',
  currencyAdopted: 'currency:adopted',
  currencyAckAdopted: 'currency:ack-adopted',
  currencyPendingAdopted: 'currency:pending-adopted',
  refsyncGet: 'refsync:get',
  refsyncValidateSpace: 'refsync:validate-space',
  refsyncChildren: 'refsync:children',
  refsyncSaveSpace: 'refsync:save-space',
  refsyncRemoveSpace: 'refsync:remove-space',
  refsyncSync: 'refsync:sync',
  refsyncPrune: 'refsync:prune',
  refsyncApplyDrafts: 'refsync:apply-drafts',
  refsyncReadRef: 'refsync:read-ref',
  refsyncWriteRef: 'refsync:write-ref',
  refsyncSearchRefs: 'refsync:search-refs',
  refsyncDeleteRef: 'refsync:delete-ref',
  refsyncChanged: 'refsync:changed',
  refsyncProgress: 'refsync:progress',
  metricsGlobal: 'metrics:global',
  metricsCase: 'metrics:case',
  usageStats: 'usage:stats',
  findingsList: 'findings:list',
  findingsReview: 'findings:review',
  findingsUpdate: 'findings:update',
  casesDelete: 'cases:delete',
  casesArchive: 'cases:archive',
  casesRestore: 'cases:restore',
  /** Bytes of the case's archive bundle on disk, or null when there is none — what the delete
   *  confirmation names before it destroys it. */
  casesArchiveSize: 'cases:archive-size',
  casesTouchOpened: 'cases:touch-opened',
  /** Every checkout under `<argusHome>/worktrees`: owner, verdict, and whether it is in use. */
  worktreesList: 'worktrees:list',
  /** The checkouts ONE case owns: what the delete dialog names before it forces them out. */
  worktreesForCase: 'worktrees:for-case',
  /** Bytes under one checkout. Its own call so the list opens before anything is walked. */
  worktreesSize: 'worktrees:size',
  /** Remove one checkout by directory name. `{ force }` only after the user was asked. */
  worktreesRemove: 'worktrees:remove',
  worktreesReveal: 'worktrees:reveal',
  /** Broadcast (main → every window) when a case's own row changed in a way every window has
   *  to re-read: archived, restored, or deleted. Unlike `cases:delete`'s renderer callback,
   *  which only ever reaches the window that initiated it, this reaches SECOND windows — an
   *  archived case stays open and viewable, so a window that is not the initiator would
   *  otherwise keep offering write affordances the main process now refuses. */
  casesChanged: 'cases:changed',
  onboardingSeedSample: 'onboarding:seed-sample',
  evidenceDelete: 'evidence:delete',
  evidenceScan: 'evidence:scan',
  sessionsDelete: 'sessions:delete',
  sessionsRewindPreview: 'sessions:rewind-preview',
  sessionsRewind: 'sessions:rewind',
  sessionsFork: 'sessions:fork',
  /** Read-only: what branching a fork/rewind at this anchor would ACTUALLY get. The renderer
   *  cannot work this out — the driver's `capabilities.branching` is a per-driver fact, while
   *  main decides per anchor (`nativeBranching`: hooks + cursor + this turn's provider id). */
  sessionsBranchPreview: 'sessions:branch-preview',
  /** Broadcast (main → every window) when a case's chats/turns changed in a way every window
   *  has to re-read: a rewind or a fork — payload = caseSlug; every window re-reads
   *  `sessions.list`. Unlike `sessions:rewind`/`sessions:fork`'s renderer callback, which only
   *  ever reaches the window that initiated it, this reaches SECOND windows — mirrors
   *  `casesChanged` above. */
  sessionsChanged: 'sessions:changed',
  findingsClear: 'findings:clear',
  findingsDelete: 'findings:delete',
  reviewComposeRunPrompt: 'review:compose-run-prompt',
  reviewComposeActionPrompt: 'review:compose-action-prompt',
  reviewPostFindingComment: 'review:post-finding-comment',
  reviewComposeCiPrompt: 'review:compose-ci-prompt',
  reviewWorktreeHead: 'review:worktree-head',
  graphBuild: 'graph:build',
  graphStatus: 'graph:status',
  graphInstall: 'graph:install',
  graphBuilding: 'graph:building',
  graphChanged: 'graph:changed',
  graphProgress: 'graph:progress',
  // — panels (webPanel host; 3a-2) —
  panelsList: 'panels:list',
  panelsOpen: 'panels:open',
  panelsClose: 'panels:close',
  panelsFocus: 'panels:focus',
  panelsPopOut: 'panels:pop-out',
  panelsDockBack: 'panels:dock-back',
  panelsSetTheme: 'panels:set-theme',
  /** main→renderer: theme changed in some window; every other window adopts it. Each
   *  BrowserWindow has its own UiStore that otherwise reads the theme only once, at load. */
  uiThemeChanged: 'ui:theme-changed',
  /** renderer→main: report the renderer's UI zoom factor, so main can size the native
   *  `titleBarOverlay` button hit-box to match (`webFrame.setZoomFactor` only scales the DOM). */
  uiSetScale: 'ui:set-scale',
  // — window controls (renderer-drawn caption buttons; spec 2026-08-01-header-window-controls) —
  /** renderer→main: act on the sender's own window. Resolved via `BrowserWindow.fromWebContents`
   *  rather than a captured `mainWindow`, so these stay correct if a second window ever adopts
   *  the same buttons, and cannot go stale across a window recreation. */
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowIsMaximized: 'window:is-maximized',
  /** main→renderer: the window was maximized (true) or restored (false). The button's glyph is
   *  driven by this, not by the click — the OS maximizes on a double-click of the drag region
   *  and on a snap gesture too, neither of which goes through our handler. */
  windowMaximizedChanged: 'window:maximized-changed',
  windowIsFullScreen: 'window:is-full-screen',
  /** main→renderer: the window entered (true) or left (false) OS full screen. Only macOS reads
   *  it today — full screen there hides the traffic lights, so the header's ~78px left inset
   *  reserves space for a cluster that is no longer on screen. Nothing in the renderer can
   *  observe this on its own: `env(titlebar-area-x)` is not published on darwin, and the
   *  `fullscreenchange` DOM event fires only for the Fullscreen API, never for the OS's own
   *  green-button/⌃⌘F transition. */
  windowFullScreenChanged: 'window:full-screen-changed',
  panelsChanged: 'panels:changed',
  // main→renderer: select this panel (agent-opened panels aren't selected client-side)
  panelsActivate: 'panels:activate',
  panelsTheme: 'panels:theme',
  panelsGetCaseContext: 'panels:get-case-context',
  panelsRequestEvidence: 'panels:request-evidence',
  panelsReadEvidence: 'panels:read-evidence',
  panelsListCaseEvidence: 'panels:list-case-evidence',
  // — panels · docking UX (3a-3) —
  panelsDecls: 'panels:decls',
  panelsSetBounds: 'panels:set-bounds',
  panelsSetVisible: 'panels:set-visible',
  panelsCloseCase: 'panels:close-case',
  // — panels · write bridge (3b-1) —
  panelsCite: 'panels:cite',
  panelsEmitFinding: 'panels:emit-finding',
  panelsSendToAgent: 'panels:send-to-agent',
  /** panel → main: capture bytes (a chart PNG) as `screenshot` evidence AND stage a composer
   *  draft pointing the agent at it (3d-2 image push). One approval-gated ingest + one draft. */
  panelsSendImageToAgent: 'panels:send-image-to-agent',
  /** main → main-renderer broadcast: a panel cited evidence; the citations tray adds a chip. */
  panelsCiteAdded: 'panels:cite-added',
  /** main → main-renderer broadcast: a panel staged text via sendToAgent; the composer draft is set. */
  panelsDraft: 'panels:draft',
  // — panels · evidence ingest (3d-2) —
  panelsIngestEvidence: 'panels:ingest-evidence',
  /** main → main-renderer broadcast: a panel ingested evidence; refresh the case's evidence list. */
  panelsEvidenceIngested: 'panels:evidence-ingested',
  // — panels · command dispatch (3b-2) —
  /** main → panel: deliver a correlated command request (PanelHost.dispatchToPanel). */
  panelsCommand: 'panels:command',
  /** panel → main: reply to a dispatched command (routes to PanelHost.resolveCommand). */
  panelsCommandResult: 'panels:command-result',
  // — external apps (3c) —
  externalAppsList: 'external-apps:list',
  externalAppsOpen: 'external-apps:open',
  externalAppsStop: 'external-apps:stop',
  // — case-close distillation (part 3a) —
  distillChanged: 'distill:changed',
  distillStatus: 'distill:status',
  distillRetry: 'distill:retry',
  distillRedistill: 'distill:redistill',
  distillCancel: 'distill:cancel',
  distillNeedsRun: 'distill:needs-run',
  distillRuns: 'distill:runs',
  distillRun: 'distill:run',
  distillDryRun: 'distill:dry-run',
  distillRunsAll: 'distill:runs-all',
  /** main → renderer: DistillProgress for an in-flight job. */
  distillProgress: 'distill:progress',
  // — defect corpus —
  defectsSearch: 'defects:search',
  defectsTest: 'defects:test',
  defectsSyncNow: 'defects:sync-now',
  defectsSyncStatus: 'defects:sync-status',
  defectsGetConfig: 'defects:get-config',
  defectsPutConfig: 'defects:put-config',
  defectsJqlPreview: 'defects:jql-preview',
  // — unified related history (local cases + defect corpus) —
  relatedSearch: 'related:search',
  relatedDefect: 'related:defect',
  relatedSources: 'related:sources',
  /** renderer → main: freeze a corpus record into the case's evidence tree. */
  relatedAttachEvidence: 'related:attach-evidence',
  // — case RCA reports (part 3a-N) —
  rcaGenerate: 'rca:generate',
  rcaStatus: 'rca:status',
  rcaConfirm: 'rca:confirm',
  rcaPost: 'rca:post',
  /** Pure preview render: main-process templates over an (unsaved) edited draft, no state
   *  touched — the panel uses this to show live exec/tech previews before confirming. */
  rcaRenderPreview: 'rca:render-preview',
  /** main → all renderer windows broadcast: a case's RCA job state changed. */
  rcaChanged: 'rca:changed',
  rcaReadMarkdown: 'rca:read-markdown',
  rcaSaveMarkdown: 'rca:save-markdown',
  rcaHandEdited: 'rca:hand-edited',
  /** GitHub-issue visibility probe for the post-back confirm dialog: 'PUBLIC' | 'PRIVATE' |
   *  'UNKNOWN' for a github-provider case with a linked issue, null otherwise. */
  ticketVisibility: 'ticket:visibility',
  // — routines (saved prompt + trigger, run unattended) —
  routinesList: 'routines:list',
  /** Static data, not a payload field — see services/routines/templates.ts. Read once; there is
   *  no broadcast, because the list never changes at runtime. */
  routinesTemplates: 'routines:templates',
  /** Upsert. The argument is untyped at runtime; the store zod-validates it. */
  routinesSave: 'routines:save',
  routinesDelete: 'routines:delete',
  /** Start one run now. Rejects synchronously on unknown/disabled/already-running. */
  routinesRunNow: 'routines:run-now',
  /** Clear one finished run out of the Home inbox. */
  routinesMarkReviewed: 'routines:mark-reviewed',
  /** Clear every finished unreviewed run, including any older than the 50 the payload carries. */
  routinesMarkAllReviewed: 'routines:mark-all-reviewed',
  /** Promote one draft item: apply its suggestion, clear the draft. */
  routinesAcceptItem: 'routines:accept-item',
  /** Close one draft item's case with a resolution. Rejects with no resolution given. */
  routinesDismissItem: 'routines:dismiss-item',
  /** main → all renderer windows broadcast: the routine list, the running routine, or the run
   *  history changed. Payload-free on purpose — every listener re-reads `routinesList`, so a
   *  window that missed an earlier broadcast still converges. */
  routinesChanged: 'routines:changed',
  /** Main → renderer: show Home's run inbox. Sent by the tray's "N runs to review" item and by
   *  a clicked run-finished notification, both of which name the inbox and would otherwise dump
   *  the user on whatever view they left open. Payload-free — it is a request to navigate. */
  routinesFocusInbox: 'routines:focus-inbox',
  /** Renderer → main: consume-once read of "does a focus-inbox request exist that a freshly
   *  created window hasn't been told about yet?" Called from App.tsx on mount, so there is no
   *  race against `did-finish-load` versus the renderer's own `useEffect` flush — the renderer
   *  asks instead of main guessing when to push. See `routinesFocusInbox` for the push path,
   *  still used when a window already existed. */
  routinesConsumeFocusInbox: 'routines:consume-focus-inbox'
} as const
