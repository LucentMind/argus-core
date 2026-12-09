import crypto from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentEvent } from '../../../shared/agent-events'
import type { ApprovalDecision } from '../../../shared/types'
import type { PermissionMode } from '../../../shared/settings'
import type { RunOptionSelection } from '../../../shared/runOptions'
import { makeEvent, type NormalizeCtx } from './events'
import { classifyToolCall, type RiskContext } from './risk'
import { skillAssetContextForSegment } from './skillAssetGate'
import type {
  AgentDriver,
  DriverKind,
  DriverSession,
  DriverSessionContext,
  SystemPromptTransport,
  TurnResult
} from './driver'
import type { ProcessLabels } from '../diagnostics/processLabels'
import { isAuthFailure } from './drivers/claude'
import { captureFragments, captureTools } from '../prompts/captureInput'
import type { SessionPromptCapture } from '../../../shared/promptsIpc'
import type { RiskLevel } from '../../../shared/connectors'
import { PendingApprovals, PendingDialogs, SessionGrants } from './approvals'
import { appendFinding, NATIVE_TOOL_DRIVERS, type NativeToolDeps } from './nativeTools'
import { panelCommandRiskMap, type PanelCommandDecl } from './panelCommands'
import type { Detection } from '../packs/detection'
import { caseDir } from '../paths'
import { readSessionEvents } from './mirror'
import { buildHistoryDigest, filterLiveEvents } from './historyDigest'
import { rewoundTurnIds } from './liveTurns'
import { ingestContent } from '../ingest'
import { createImmediateQueue, type IngestQueueLike } from '../ingestQueue'
import { isEditableTool } from '../../../shared/editableTools'
import { composePersona } from './persona'
import { filteredIndex } from '../memory'
import { defaultAgentAccess, type AgentAccess } from '../../../shared/agentAccess'
import { touchSession, setTitleIfEmpty, sessionCursor, sessionProvider } from './sessionStore'
import { extractToolDetail, type ToolDetailCtx } from './toolDetail'
import { sharedReferencesDir } from '../skillsDir'
import { DEFAULT_MODE, type ModeId } from '../../../shared/modes'
import { compileLayerAgents, type SubagentDefinition } from './reviewSubagents'
import { REVIEW_LAYER_ORDER } from '../../../shared/reviewLayers'
import type { SubagentSupport } from '../../../shared/drivers'
import type { ReviewDeltaQueue } from './reviewDelta'
import { reviewSubagentSupport } from './reviewFraming'
import { prHead, defaultGhRunner, type Runner } from '../github'
import type { WatermarkTarget } from '../../../shared/watermark'
import {
  findingForCase,
  resolveCommentTarget,
  postReviewComment,
  type PostCommentDeps
} from './reviewWrites'

/**
 * The `owner` string CaseSession registers with ProcessLabels at driver spawn
 * (tier-A diagnostics), and the format `AgentService.liveOwnerKeys()` (registry.ts)
 * must reproduce to compare against it for orphan detection. Exported as a single
 * shared function — not hand-built at each call site — so the two formats cannot
 * drift apart. Deliberately a single colon, distinct from AgentService's internal
 * session-map key (registry.ts's private `keyOf`, which uses `::` so
 * `stopAllForCase`'s prefix match stays exact); that internal key is a different
 * concept and is not on the wire anywhere diagnostics can see it.
 */
export function ownerKeyOf(caseSlug: string, sessionId: number): string {
  return `${caseSlug}:${sessionId}`
}

export interface SessionMirrorLike {
  append(e: AgentEvent): void
  indexText(role: string, content: string, turnId: number | null): void
  close?(): void
}

export interface SessionAgentOptions {
  model?: string
  cliPath?: string
  permissionMode?: PermissionMode
  /** Per-session option selections (shared/runOptions.ts), forwarded to
   *  DriverSessionContext.runOptions untouched — CaseSession does not interpret them. */
  runOptions?: readonly RunOptionSelection[]
  personaAppend?: string
}

export interface SessionDeps {
  db: DatabaseSync
  argusHome: string
  detection: Detection
  /** Background index/extract queue, forwarded to nativeToolDeps and used by panel-evidence
   *  ingest; absent means `createImmediateQueue` (see NativeToolDeps.queue). */
  queue?: IngestQueueLike
  caseId: number
  caseSlug: string
  sessionId: number
  workspaceRoots: string[]
  skillsRoots: string[]
  /** Resolved+enabled skill names (registry.ts); becomes the driver's skill allowlist. */
  enabledSkills?: string[]
  /** Pack-contributed persona fragments (from PackRegistry), injected after the base persona. */
  personaFragments?: string[]
  /** Mode-scoped skill index (registry.ts, via assembleMode); appended to the system prompt
   *  after the persona. The driver allowlist (`enabledSkills`) is unaffected — advertising is
   *  scoped, availability is not. */
  skillIndex?: string
  /** Prompt-visible index of team references (agent/referenceIndex.ts, built in index.ts).
   *  Mode-independent, unlike skillIndex — a reference is relevant to a case, not to a role. */
  referenceIndex?: string
  /** Registry ids parallel to `personaFragments` (from `assembleMode`); attributes captured
   *  bytes to the entry that produced them. */
  personaFragmentIds?: (string | null)[]
  /** GUARD 4: prompt override ids live at construction time, recorded onto every capture. */
  activeOverrides?: () => string[]
  /** Sink for the session prompt capture. ABSENT when the dev-tools gate is off — that absence,
   *  not an `if` inside a no-op function, is what keeps the normal build free of this work. */
  recordPromptCapture?: (c: SessionPromptCapture) => void
  /** Pack-declared CLI binary names (from PackRegistry), auto-allowlisted as LOW risk. */
  packCliNames?: string[]
  emit: (e: AgentEvent) => void
  driver: AgentDriver
  resumeCursor: string | null
  mirror?: SessionMirrorLike
  agentOptions?: SessionAgentOptions
  /** Background/unattended session (routines runner): no renderer exists, so nothing can
   *  answer an approval card or a dialog. Every ask-level verdict resolves immediately as
   *  deny — in BOTH handleToolRequest (canUseTool) and classifyOnly — and AskUserQuestion
   *  resolves as dismissed. This is what makes background turns structurally unable to hang:
   *  PendingApprovals/PendingDialogs have no timeout, so an ask with no one to answer it blocks
   *  the turn forever. It is also the trust boundary: an unattended run must never take a risky
   *  action nobody approved.
   *  NOT a permission mode itself — `agentOptions.permissionMode` is otherwise honoured — but
   *  it does force a downgrade: `bypassPermissions`, `acceptEdits`, and `auto` all fall back to
   *  'default', because each would let some driver skip both deny seams entirely.
   *  (classifyOnly's own acceptEdits handling is defense-in-depth only under unattended — this
   *  downgrade means that branch is never actually reached while it's on.) See the guard at the
   *  top of the constructor for the full per-driver reachability table. */
  unattended?: boolean
  /** Live tool-risk overrides, re-read on every permission decision. */
  toolRisk?: () => Record<string, RiskLevel>
  /** Live set of connector tools the server marked `destructiveHint: true`, keyed
   *  '<instanceId>/<toolName>'; re-read on every permission decision, like `toolRisk`. */
  destructiveTools?: () => ReadonlySet<string>
  /** Live agent-access overrides (skills/memory), re-read at construction. */
  agentAccess?: () => AgentAccess
  /** Connector servers composed for this session (new sessions only). */
  extraMcpServers?: Record<string, unknown>
  /** Connectors that could not be composed; logged to the event stream at start. */
  mcpSkipped?: Array<{ instanceId: string; reason: string }>
  /** Fingerprint of `extraMcpServers` at construction; AgentService compares it per send
   *  to decide whether this session's frozen mcpServers map is still correct. */
  mcpFingerprint?: string
  /** `<instanceId>::<model>` this session was constructed for; AgentService compares it per
   *  send exactly like `mcpFingerprint`, because the model is likewise frozen at query()
   *  construction — re-pinning a chat to another provider/model must rebuild it. */
  modelKey?: string
  /** Cache key for the run options frozen at query() construction (effort, the [1m]
   *  suffix, settings, permission mode); AgentService compares it per send exactly like
   *  `modelKey`, because those are likewise frozen at query() construction. */
  optionsKey?: string
  /** The mode (`ModeId`) this session was constructed for; AgentService compares it per
   *  send exactly like `modelKey`, because the persona fragments and skill allowlist are
   *  likewise frozen at query() construction — re-pinning a chat to another mode must
   *  rebuild it. */
  mode?: ModeId
  /** Fired when a turn fails auth-shaped (spec §5); index.ts calls authCache.onAuthFailure(). */
  onAuthFailure?: () => void
  /** Fired when a turn completes normally — the only real proof the credentials work. */
  onAuthVerified?: () => void
  /** gh runner for the review write tools. Injected in tests; production leaves it undefined
   *  and `nativeTools` falls back to `defaultGhRunner`. */
  gh?: Runner
  /** `settings.watermark.github` — the footer appended to composed PR comments. Required so a
   *  missed wiring site fails typecheck instead of silently posting unwatermarked. */
  githubWatermark: () => WatermarkTarget
  /** Open/focus a panel in this session's case (3b-2); session-bound by AgentService. */
  openPanel?: NativeToolDeps['openPanel']
  /** Capture a panel to evidence in this session's case; session-bound by AgentService. */
  capturePanel?: NativeToolDeps['capturePanel']
  /** Fired by setCaseStatus after a non-closed→closed transition; enqueues distillation. */
  onCaseClosed?: NativeToolDeps['onCaseClosed']
  /** Re-emits attribution rows a `retract_finding` call implicitly overrode. */
  emitAttributions?: NativeToolDeps['emitAttributions']
  onFindingReviewed?: NativeToolDeps['onFindingReviewed']
  /** Fired after workspace_checkout materializes/switches a case worktree. */
  onWorktreeChanged?: NativeToolDeps['onWorktreeChanged']
  /** Pack-declared panel commands (3b-2), registered as mcp__<pack>__<window>_<cmd> tools. */
  panelCommandDecls?: PanelCommandDecl[]
  /** Dispatch a panel command to the open panel (3b-2); session-bound by AgentService. */
  dispatchPanelCommand?: (
    packId: string,
    windowId: string,
    cmd: string,
    args: unknown[]
  ) => Promise<unknown>
  /** Prompt-registry resolver (`services/prompts/store.ts`). Absent = use the constants. */
  resolvePrompt?: (id: string) => string
  /** Human finding reviews waiting to be told to the agent; drained into the NEXT driver send
   *  (spec 2026-10-26 §5.3). Absent in tests that do not care. */
  reviewDelta?: ReviewDeltaQueue
  /** Multi-source known-defects search, session-bound by AgentService. Absent when the
   *  corpus feature is unwired (tests, or a session built without it). */
  defectCorpus?: NativeToolDeps['defectCorpus']
  /** The `routine_run_items` row this session is processing (routines runner only). Absent for
   *  an ordinary interactive session. */
  currentRunItemId?: NativeToolDeps['currentRunItemId']
  /** Tier-A diagnostics registry (services/diagnostics/processLabels.ts): CaseSession
   *  registers the pid a driver reports via `onProcessSpawn` here, and unregisters it in
   *  stop(). Absent = no registration attempted (tests that don't care about diagnostics). */
  processLabels?: ProcessLabels
  /** Injected clock for diagnostics registration timestamps, mirroring the same optional
   *  dep on ExternalAppHost/CodeGraphService/McpService. Defaults to Date.now(); tests pin
   *  it so a registration can be reconciled against literal fixture timestamps. */
  now?: () => number
  /** How this session asks its owner (AgentService) to stop and evict it. Used by the
   *  tier-A diagnostics stop route, so terminating a driver from the Diagnostics page
   *  also removes the session from AgentService's map rather than leaving a corpse.
   *  Absent = no owner routing (tests, or a session built standalone). */
  stopSelf?: () => Promise<void>
}

/** Maps a driver kind to the label diagnostics displays for it, matching the EXACT strings
 *  tier C already emits for the same provider on a heuristic (unregistered) match
 *  (`diagnostics/labels/command.ts`'s DRIVER_BASENAMES) — so an inferred row and an
 *  authoritative row for the same provider read identically. */
export function driverLabelFor(kind: DriverKind): string {
  switch (kind) {
    case 'cursor':
      return 'Cursor driver'
    case 'grok':
      return 'Grok driver'
    case 'codex':
      return 'Codex driver'
    case 'github-copilot':
      return 'Copilot driver'
    case 'claude-agent-sdk':
      return 'Claude driver'
  }
}

/** Tool name for the panel-initiated finding approval card (MEDIUM, editable). Distinct from the
 *  agent's own mcp__argus__append_finding, which stays auto-approved. */
export const PANEL_FINDING_TOOL = 'mcp__argus__panel_emit_finding'

/** Tool name for the panel-initiated evidence-ingest approval card (MEDIUM, editable). */
export const PANEL_INGEST_TOOL = 'mcp__argus__panel_ingest_evidence'

/** Map the AskUserQuestion tool input to the renderer's question shape (defensive coercion:
 *  the tool input is typed Record<string, unknown>). Field names verified live 2026-07-22. */
function normalizeQuestions(input: Record<string, unknown>): Array<{
  question: string
  header: string
  multiSelect: boolean
  options: Array<{ label: string; description: string }>
}> {
  const raw = Array.isArray(input.questions) ? input.questions : []
  return raw.map((q) => {
    const qq = (q ?? {}) as Record<string, unknown>
    const opts = Array.isArray(qq.options) ? qq.options : []
    return {
      question: String(qq.question ?? ''),
      header: String(qq.header ?? ''),
      multiSelect: Boolean(qq.multiSelect),
      options: opts.map((o) => {
        const oo = (o ?? {}) as Record<string, unknown>
        return { label: String(oo.label ?? ''), description: String(oo.description ?? '') }
      })
    }
  })
}

/** Task 7 (fix round 2): cap on `auditedToolCallIds`. Comfortably larger than any realistic
 *  number of tool calls genuinely in flight at once — the guard only needs to survive the
 *  few milliseconds between the two seams observing the SAME still-in-flight call — so
 *  evicting the oldest entry once this many *more recent* ids have been claimed never touches
 *  an id the guard still needs; it only bounds memory for a session that runs many turns. */
const AUDITED_TOOL_CALL_CAP = 500

/** The single denial message both unattended seams return, so the agent sees the same
 *  explanation whichever path suppressed the ask. Phrased as guidance, not just a refusal:
 *  the turn continues, and the model should route around the tool rather than retry it. */
function unattendedDenial(toolName: string): string {
  return `Unattended run: ${toolName} requires interactive approval and was denied. Continue without it.`
}

/** Fixed prose of the system-prompt memory block; the index itself is appended after it.
 *  Registered as `session.memory-header`.
 *
 *  Covers BOTH directions on purpose. It used to describe reading only, which left the model
 *  with no stated way to save — so a "remember this" request fell through to whatever the
 *  underlying CLI's own memory feature suggested (Claude Code's auto-memory writes .md files
 *  under ~/.claude/ with the Write tool, which Argus cannot see). Naming write_memory here is
 *  the positive instruction; disabling that competing feature is handled per-driver. */
export const MEMORY_HEADER =
  '## Agent memory\nFacts carried across cases, stored by Argus itself. Load a topic with the read_memory tool when its index line is relevant to this case. Memory is PERSONAL: this user\'s standing preferences, this machine\'s setup, and corrections of things you got wrong. Record one with the write_memory tool, which REQUIRES a scope of preference | environment | correction and REPLACES the whole topic body (read it first). Knowledge a teammate would also want is not memory — propose a reference with write_proposal(type:"reference-edit"); detail about this case is not memory — use append_finding. This is the only memory store Argus can see: memory files are not reachable through filesystem tools, and notes written anywhere else are lost.'

/**
 * Which layer agents a session registers. Split out as a pure function so the mode/capability
 * matrix is testable without constructing a session: only review mode on a driver that can
 * actually register agents gets any, and both halves of that condition have bitten before.
 * The condition itself is `reviewSubagentSupport` (reviewFraming.ts) — the same rule the
 * review-run composer uses to decide how to FRAME the turn, so the two can never disagree
 * about the same session (a session this returns [] for must never be told its turn can
 * delegate by name, and vice versa).
 */
export function subagentsForSession(
  mode: ModeId,
  support: SubagentSupport,
  resolve?: (id: string) => string
): SubagentDefinition[] {
  if (reviewSubagentSupport(mode, support) !== 'configurable') return []
  return compileLayerAgents(REVIEW_LAYER_ORDER, resolve)
}

export class CaseSession {
  readonly sessionId: number
  readonly mcpFingerprint: string
  readonly modelKey: string
  /** Cache key for the run options frozen at query() construction. */
  readonly optionsKey: string
  readonly mode: ModeId
  state: 'running' | 'dead' = 'running'
  activeTurn = false
  lastActivity = Date.now()

  private deps: SessionDeps
  private driverSession: DriverSession
  private approvals = new PendingApprovals()
  private dialogs = new PendingDialogs()
  private grants = new SessionGrants()
  private riskCtx: RiskContext
  private detailCtx: ToolDetailCtx
  /** Task 7 (fix round 1): toolCallIds already claimed for the audit trail. This is now a
   *  belt-and-braces guard, NOT the mechanism that decides which writer wins — that job
   *  moved to the `effectivePermissionMode` gate on `onToolObserved` below, because the
   *  ordering between the two seams turned out NOT to be a race: measured against the real
   *  SDK (three runs, two tool classes, `includePartialMessages: true`, `permissionMode:
   *  'default'`), the finished assistant message carrying a `tool_use` block reaches
   *  `onToolObserved` 7-8ms BEFORE `canUseTool` fires for the same id, every time — the
   *  SDK's `Query.readMessages()` preserves wire order and the CLI emits the completed
   *  assistant message before entering its permission phase. A "first claim wins" set would
   *  therefore always pick the observation seam, discarding the approval pipeline's real
   *  decision. This set now only protects against a future mode change (or an SDK change)
   *  reintroducing a genuine race.
   *
   *  Task 7 (fix round 2): NOT cleared per turn. `registry.ts` can hand back this same live
   *  session while a turn is still running (a user message sent mid-turn), so a per-turn
   *  clear in `send()` used to reset this guard while calls from the turn already in flight
   *  were still using it — the exact window it exists to cover. Instead, `claimToolCallAudit`
   *  below caps the set's size and evicts the oldest entry once the cap is exceeded: the
   *  guard only ever needs to survive the few milliseconds between the two seams observing
   *  the SAME still-in-flight call, so an id that has aged out past `AUDITED_TOOL_CALL_CAP`
   *  more recent claims is certain to be long past that window. The cap only bounds memory
   *  for a long session with many tool calls; it never causes an incorrect skip. */
  private auditedToolCallIds = new Set<string>()
  /** Task 7 (fix round 1): the CLI's own reported effective permission mode, from
   *  `session.started`'s `effectivePermissionMode` (drivers/claude/normalize.ts, sourced
   *  from the SDK's init message). Null until the init message arrives — which is always
   *  before any tool call, since it is the first message on the stream; see the ordering
   *  proof in `consume()`/`onToolObserved` below. Drives the gate that decides whether
   *  `onToolObserved` may write an audit row at all: only 'auto' and a working
   *  'bypassPermissions' structurally never invoke `canUseTool`, so only those two modes
   *  make the observation seam a safe sole writer. */
  private effectivePermissionMode: string | null = null
  private turnIndex = 0
  /** Turns that finished without error on THIS live session. Read only by
   *  `needsHistoryReplay` — see the second clause of its doc comment for why a driver-minted
   *  cursor is not by itself evidence that the provider holds the conversation. */
  private turnsCompleted = 0
  private currentTurnRow: number | null = null
  /** Pids this session registered with `deps.processLabels`, so `stop()` can unregister
   *  exactly what it registered — a missed unregister would leak a stale 'driver' row
   *  across session restarts. */
  private spawnedPids = new Set<number>()

  constructor(deps: SessionDeps) {
    this.deps = deps
    this.sessionId = deps.sessionId
    this.mcpFingerprint = deps.mcpFingerprint ?? ''
    this.modelKey = deps.modelKey ?? ''
    this.optionsKey = deps.optionsKey ?? ''
    this.mode = deps.mode ?? DEFAULT_MODE
    touchSession(deps.db, deps.sessionId)
    const dir = caseDir(deps.argusHome, deps.caseSlug)
    const access = deps.agentAccess?.() ?? defaultAgentAccess()
    const memIndex = filteredIndex(deps.argusHome, access)
    const header = deps.resolvePrompt?.('session.memory-header') ?? MEMORY_HEADER
    // Unconditional: the header carries the write_memory instruction, which a session needs
    // most when there is NO index yet (a fresh ARGUS_HOME is exactly when the first "remember
    // this" arrives). Only the index lines below it are conditional.
    const memoryAppend = memIndex.trim() ? `\n\n${header}\n\n${memIndex.trim()}` : `\n\n${header}`
    // Mode-scoped skill advertising (assembleMode via registry.ts). The driver allowlist
    // (deps.enabledSkills below) is never filtered by this — a skill missing from the index
    // is still loadable. buildSkillIndex already supplies its own lead line, so no extra
    // header is added here, just the same blank-line separator memoryAppend uses.
    const skillIndexAppend = (deps.skillIndex ?? '').trim()
      ? `\n\n${(deps.skillIndex ?? '').trim()}`
      : ''
    // References used to be advertised nowhere: not here, not in the case CLAUDE.md working
    // rules, not in any shipped skill — so agents never opened one and usage stats correctly
    // reported every reference as never read. buildReferenceIndex supplies its own lead line,
    // same as buildSkillIndex, so only the blank-line separator is added here.
    const referenceIndexAppend = (deps.referenceIndex ?? '').trim()
      ? `\n\n${(deps.referenceIndex ?? '').trim()}`
      : ''
    this.riskCtx = {
      caseDir: dir,
      workspaceRoots: deps.workspaceRoots,
      readonlyRoots: [...deps.skillsRoots],
      packCliNames: deps.packCliNames,
      panelCommandRisk: panelCommandRiskMap(deps.panelCommandDecls ?? []),
      taxonomy: deps.driver.toolTaxonomy,
      resolve: deps.resolvePrompt,
      // `risk.ts` is a pure function and stays one; the filesystem and the review table are
      // reached only through this closure. The cwd a relative token resolves against comes from
      // the CALLER, not from `dir`: the agent's shell starts in the case directory, but a `cd`
      // earlier in the same command moves it, and `classifyToolCall` tracks that. Closing over
      // `dir` here instead was the bypass — `cd <skillDir> && sh scripts/collect.sh` resolved
      // `scripts/collect.sh` under the case directory, found nothing, and ran ungated.
      skillAsset: (segment, cwd) =>
        skillAssetContextForSegment({ argusHome: deps.argusHome, db: deps.db, cwd }, segment)
    }
    this.detailCtx = {
      taxonomy: deps.driver.toolTaxonomy,
      referencesDir: sharedReferencesDir(deps.argusHome),
      caseDir: dir
    }
    const ao = deps.agentOptions ?? {}
    // Structural guard on the unattended trust boundary, NOT a preference. The two deny seams
    // are `handleToolRequest` (the canUseTool path) and `classifyOnly` (the seam the
    // permission-mode short-circuits consult). Which modes reach them is per-driver:
    //
    //  - `bypassPermissions` reaches NEITHER seam on ANY driver. The three non-Claude drivers
    //    return an approve short-circuit before calling either one (drivers/copilot/index.ts,
    //    drivers/acp/index.ts, drivers/codex/index.ts, each at their
    //    `ctx.permissionMode === 'bypassPermissions'` branch), and the Claude SDK skips
    //    canUseTool entirely once queryOptions.ts pairs the mode with
    //    allowDangerouslySkipPermissions.
    //  - `auto` reaches NEITHER seam on the Claude driver only: the SDK skips canUseTool for it
    //    without needing allowDangerouslySkipPermissions at all (measured: permissionMode: 'auto'
    //    reported at init, zero canUseTool invocations, tool executed regardless — on both a
    //    policy-gated Mac and a clean Windows box). The three non-Claude drivers have no `auto`
    //    branch at all, so on them it falls through to the normal `ctx.onToolRequest(...)` call
    //    and reaches canUseTool exactly like `default`/`plan` — it is downgraded here anyway
    //    because the boundary is evaluated per-mode, not per-driver, and Claude alone is enough
    //    to make the mode unsafe under unattended.
    //  - `acceptEdits` reaches classifyOnly on the non-Claude drivers ONLY. Those three are the
    //    sole classifyOnly call sites in the repo; the Claude driver has no classifyOnly path at
    //    all — it forwards the mode to the SDK (queryOptions.ts), which auto-accepts edit/write
    //    tools WITHOUT invoking canUseTool. So on Claude, `acceptEdits` also reaches neither
    //    seam, and ask-level Write/Edit calls the classifier would DENY would execute unseen.
    //  - `plan` and `default` route through canUseTool on every driver, so they are safe to
    //    honour: their ask verdicts still become denies under unattended.
    //
    // All seam-skipping modes are therefore downgraded here, at the one place that builds the
    // driver context, so no stray agentOptions.permissionMode from a caller CAN void the
    // boundary.
    const requestedPermissionMode = ao.permissionMode ?? 'default'
    const permissionMode: PermissionMode =
      deps.unattended &&
      (requestedPermissionMode === 'bypassPermissions' ||
        requestedPermissionMode === 'acceptEdits' ||
        requestedPermissionMode === 'auto')
        ? 'default'
        : requestedPermissionMode
    if (permissionMode !== requestedPermissionMode) {
      console.warn(
        `[agent] unattended session downgraded permissionMode from '${requestedPermissionMode}' to '${permissionMode}'`
      )
    }
    // The options bag, stream loop, cursor/result extraction, and the SDK prompt envelope
    // now live in the driver (agent/driver.ts + drivers/*). CaseSession supplies the
    // driver-agnostic context — persona/memory append, native tool deps, the approval
    // pipeline, and the DB-writing callbacks — and consumes the normalized event stream.
    // Hoisted so the capture records EXACTLY what the driver received — not a second
    // composition that could drift from it.
    const systemAppend =
      composePersona(deps.personaFragments ?? [], ao.personaAppend) +
      skillIndexAppend +
      referenceIndexAppend +
      memoryAppend
    // personaAppend is a user setting (Settings page), not a registry entry — attribute it with
    // a null id, same as pack fragments, so captureFragments accounts for every byte
    // composePersona folds into systemAppend. Appended (not prepended) to stay index-aligned
    // with personaFragmentIds: composePersona itself always places personaAppend last.
    const trimmedPersonaAppend = (ao.personaAppend ?? '').trim()
    const captureFragmentTexts = trimmedPersonaAppend
      ? [...(deps.personaFragments ?? []), trimmedPersonaAppend]
      : (deps.personaFragments ?? [])
    const captureFragmentIds = trimmedPersonaAppend
      ? [...(deps.personaFragmentIds ?? []), null]
      : (deps.personaFragmentIds ?? [])
    // Absent when the gate is off: no record is assembled, no closure retained, no cost.
    const recordCapture = deps.recordPromptCapture
    const capturePrompt = recordCapture
      ? ({ transport }: { transport: SystemPromptTransport }): void => {
          const activeOverrides = deps.activeOverrides?.() ?? []
          recordCapture({
            caseSlug: deps.caseSlug,
            sessionId: this.sessionId,
            createdAt: new Date().toISOString(),
            driverKind: deps.driver.kind,
            model: ao.model ?? null,
            mode: this.mode,
            // The effective mode, not the requested one — the capture must record what the
            // driver actually received (see the hoisting note above).
            permissionMode,
            transport,
            systemAppend,
            fragments: captureFragments({
              fragments: captureFragmentTexts,
              ids: captureFragmentIds,
              activeOverrides
            }),
            skillIndex: deps.skillIndex ?? '',
            referenceIndex: deps.referenceIndex ?? '',
            memoryIndex: memIndex,
            enabledSkills: deps.enabledSkills ?? [],
            tools: captureTools({
              driverKind: deps.driver.kind,
              resolve: deps.resolvePrompt,
              panelCommandDecls: deps.panelCommandDecls ?? [],
              connectorIds: Object.keys(deps.extraMcpServers ?? {}),
              hasItemContext: deps.currentRunItemId != null
            }),
            activeOverrides
          })
        }
      : undefined
    const driverCtx: DriverSessionContext = {
      caseDir: dir,
      additionalDirectories: [...deps.workspaceRoots, ...deps.skillsRoots],
      skills: deps.enabledSkills ?? [],
      subagents: subagentsForSession(
        this.mode,
        deps.driver.capabilities.subagents,
        deps.resolvePrompt
      ),
      model: ao.model,
      cliPath: ao.cliPath,
      permissionMode,
      runOptions: ao.runOptions,
      systemAppend,
      resolvePrompt: deps.resolvePrompt,
      ...(capturePrompt ? { capturePrompt } : {}),
      extraMcpServers: deps.extraMcpServers ?? {},
      nativeToolDeps: {
        db: deps.db,
        argusHome: deps.argusHome,
        detection: deps.detection,
        queue: deps.queue,
        caseId: deps.caseId,
        caseSlug: deps.caseSlug,
        sessionId: this.sessionId,
        resolve: deps.resolvePrompt,
        currentTurnId: () => this.currentTurnRow,
        emitFinding: (markdown) =>
          this.emit(makeEvent(this.ctx(), 'case.finding.added', { markdown })),
        emitFindingUpdated: (findingId) =>
          this.emit(makeEvent(this.ctx(), 'case.finding.updated', { findingId })),
        gh: deps.gh,
        githubWatermark: deps.githubWatermark,
        agentAccess: () => deps.agentAccess?.() ?? defaultAgentAccess(),
        openPanel: deps.openPanel,
        capturePanel: deps.capturePanel,
        onCaseClosed: deps.onCaseClosed,
        emitAttributions: deps.emitAttributions,
        onFindingReviewed: deps.onFindingReviewed,
        onWorktreeChanged: deps.onWorktreeChanged,
        defectCorpus: deps.defectCorpus,
        currentRunItemId: deps.currentRunItemId,
        // A script's inner calls never pass through canUseTool/classifyOnly — the PTC server
        // dispatches them directly — so without this the audit trail would show one
        // run_tool_script row and nothing for what it actually did. 'script' is the `via:
        // script` marker; 0 duration because run.ts already timed the whole child process.
        onScriptToolCall: (tool, args) => this.logToolCall(tool, args, 'LOW', 'script', 0)
      },
      panelCommandDecls: deps.panelCommandDecls ?? [],
      dispatchPanelCommand: deps.dispatchPanelCommand,
      resumeCursor: deps.resumeCursor,
      // Only meaningful with a cursor: a fresh conversation's running total starts at zero.
      resumeCostBaseline: deps.resumeCursor
        ? lastSdkTotalCost(deps.db, this.sessionId, deps.resumeCursor)
        : null,
      eventCtx: () => this.ctx(),
      onToolRequest: this.handleToolRequest.bind(this),
      classifyOnly: this.classifyOnly.bind(this),
      // Usage-stats capture for `Skill` activations and sandboxed reference reads — the
      // two classes the Claude SDK auto-allows without ever consulting canUseTool (proven
      // live 2026-07-20), unconditional on permission mode since canUseTool never runs for
      // them regardless — PLUS (Task 7) the audit row for every OTHER tool call that
      // skipped canUseTool too: permissionMode 'auto' (the CLI's own classifier decides and
      // never calls back into Argus) and a working bypassPermissions.
      //
      // Task 7 fix round 1 (CRITICAL finding): that second class is gated on
      // `effectivePermissionMode`, not raced against `handleToolRequest` via
      // claimToolCallAudit. Measured against the real SDK: the finished assistant message
      // reaches this seam 7-8ms BEFORE canUseTool fires for the same id, structurally
      // (wire order), so a "first claim wins" dedup always picked THIS seam and silently
      // discarded the approval pipeline's real decision — a call the user DENIED could be
      // recorded as decision 'auto'. Only 'auto' and a working 'bypassPermissions'
      // structurally never invoke canUseTool at all, so those are the only two modes in
      // which writing here is safe; every other mode leaves `handleToolRequest` as the sole
      // writer, exactly as before this task. `effectivePermissionMode` is null until the
      // init message arrives, which is always before any tool call (see `consume()`) — the
      // safe default for that window is the same "don't write" as any other non-auto mode.
      // `claimToolCallAudit` stays as a belt-and-braces guard in case a future mode change
      // (or SDK change) reintroduces a genuine race; it is no longer what decides the
      // winner. Copilot never fires this seam (its reads audit via classifyOnly), so this
      // only ever runs for the Claude driver.
      onToolObserved: (toolName, input, toolCallId) => {
        const detail = extractToolDetail(toolName, input, this.detailCtx)
        if (toolName === 'Skill' || detail?.startsWith('ref:')) {
          this.logToolCall(toolName, input, 'LOW', 'observed', 0)
          return
        }
        if (
          this.effectivePermissionMode !== 'auto' &&
          this.effectivePermissionMode !== 'bypassPermissions'
        ) {
          return // handleToolRequest is the sole writer for this call in every other mode
        }
        if (this.claimToolCallAudit(toolCallId)) return
        const risk = classifyToolCall(toolName, input, this.liveRiskCtx()).risk
        this.logToolCall(toolName, input, risk, 'auto', 0)
      },
      // Tag the cursor with the driver that produced it — sessionCursor gates resume on
      // this match so a future Copilot driver can never resume a Claude session's cursor.
      onCursor: (cursor) => {
        this.deps.db
          .prepare(
            `UPDATE sessions SET driver_cursor = ?, driver_kind = ?, updated_at = ? WHERE id = ?`
          )
          .run(cursor, this.deps.driver.kind, new Date().toISOString(), this.sessionId)
      },
      // The provider rejected the resume: the conversation behind `driver_cursor` is gone.
      // Drop the cursor NOW, on the row, so registry.send's `sessionCursor` read for the next
      // turn comes back null and the rebuild starts fresh (needsHistoryReplay then replays
      // Argus's own transcript). Without this the same dead uuid was resumed on every send.
      onCursorLost: () => {
        this.deps.db
          .prepare(`UPDATE sessions SET driver_cursor = NULL, updated_at = ? WHERE id = ?`)
          .run(new Date().toISOString(), this.sessionId)
      },
      onTurnResult: (r) => this.handleTurnResult(r),
      // Tier-A diagnostics: the driver knows the spawned child's pid but not the case/session
      // that owns it; CaseSession knows the case/session but not the pid. This callback is the
      // channel between them — register the pid against this session's owner key and remember
      // it so stop() can unregister exactly the pids this session registered.
      onProcessSpawn: (pid) => {
        this.deps.processLabels?.register(
          pid,
          {
            kind: 'driver',
            label: driverLabelFor(this.deps.driver.kind),
            provider: this.deps.driver.kind,
            owner: ownerKeyOf(this.deps.caseSlug, this.sessionId),
            ...(this.deps.stopSelf ? { stop: this.deps.stopSelf } : {})
          },
          this.deps.now?.() ?? Date.now()
        )
        this.spawnedPids.add(pid)
      }
    }
    this.driverSession = deps.driver.createSession(driverCtx)
    // Deferred past the synchronous construction+mirror-attach block: AgentService
    // attaches the mirror right after `new CaseSession(...)` returns, and these
    // events must land in the session's .jsonl mirror, not just the live broadcast.
    queueMicrotask(() => {
      if (this.state === 'dead') return
      for (const s of deps.mcpSkipped ?? [])
        this.emit(
          makeEvent(this.ctx(), 'session.mcp.skipped', {
            instanceId: s.instanceId,
            reason: s.reason
          })
        )
    })
    void this.consume()
  }

  private ctx(): NormalizeCtx {
    return {
      caseId: this.deps.caseId,
      caseSlug: this.deps.caseSlug,
      sessionId: this.sessionId,
      turnId: this.currentTurnRow
    }
  }

  private emit(e: AgentEvent): void {
    this.lastActivity = Date.now()
    this.deps.mirror?.append(this.forMirror(e))
    this.deps.emit(e)
  }

  // The mirror is a durable per-case .jsonl log; the live broadcast keeps the full
  // tool input so the approval UI can render/edit it, but persisting raw tool args
  // (comment bodies, file paths, …) to disk is unnecessary — strip it for the
  // mirrored copy only. `assetContext` goes with it and for a stronger reason: it carries a
  // script body, and `IPC.agentHistory` replays this file straight back into the renderer.
  private forMirror(e: AgentEvent): AgentEvent {
    if (e.type !== 'request.opened') return e
    if (e.payload.input === undefined && e.payload.assetContext === undefined) return e
    const { requestId, tool, risk, grantKey, argsPreview } = e.payload
    return { ...e, payload: { requestId, tool, risk, grantKey, argsPreview } }
  }

  /**
   * True while this session still owes a history replay — the send-seam counterpart of
   * `reviewFraming.ts`'s `sessionHistoryOrphaned`, which is what the banner renders.
   *
   * It asks the predicate's own question (does a usable cursor exist for this session, right
   * now, on this driver?) rather than the old `turnIndex === 0` proxy. Keying on the turn index
   * lost the replay permanently whenever turn 1 failed on auth, spawn or an interrupt: no
   * cursor was ever written, but `turnIndex` had already moved past 0, so turn 2 got neither a
   * digest nor a resume. Re-asking at send time makes a successful turn stop the replay and a
   * failed one retry it.
   *
   * The second clause is not redundant with the first. Codex and the ACP drivers mint their
   * cursor when the provider session is CREATED (codex/index.ts `thread/start`,
   * acp/index.ts `newSession`), not when a turn succeeds — so on those drivers a cursor can sit
   * in the row while the provider still holds none of this conversation. Until a turn has
   * actually completed, a cursor is not evidence that the history is on the provider side, and
   * only the construction-time `resumeCursor` (which registry.ts read before this session
   * existed, so nothing this session did can have produced it) proves a real resume.
   */
  private needsHistoryReplay(): boolean {
    const pinned = sessionProvider(this.deps.db, this.sessionId)
    const cursor = sessionCursor(
      this.deps.db,
      this.sessionId,
      this.deps.driver.kind,
      pinned?.instanceId
    )
    if (cursor === null) return true
    return this.turnsCompleted === 0 && this.deps.resumeCursor === null
  }

  /**
   * The digest of prior history for a turn that still owes one, or '' when there is nothing to
   * replay. Fires while the session has no usable resume cursor — an imported case, or a
   * provider switch — in which case the on-disk mirror is the only record of the conversation
   * that exists on this machine. A brand-new session also has a null cursor, but its mirror is
   * empty, so `buildHistoryDigest` returns '' and nothing is prefixed.
   *
   * `canReadTranscript` decides whether the "turns omitted" note may name the tool that
   * recovers them: only the drivers in `NATIVE_TOOL_DRIVERS` register Argus's native tools, so
   * on Codex and the ACP drivers naming `read_session_transcript` would instruct the model to
   * call a tool it does not have. Tested for membership here rather than hard-coding a second
   * list, so a driver joining or leaving that table moves both facts at once.
   *
   * Deliberately prefixed to the DRIVER call only. Putting it on the `turn.started` event
   * would render it in the transcript, title the session with it, index it into messages_fts,
   * and export it into the next bundle — replaying a replay.
   */
  private historyDigestForTurn(): string {
    if (!this.needsHistoryReplay()) return ''
    try {
      const all = readSessionEvents(
        caseDir(this.deps.argusHome, this.deps.caseSlug),
        this.sessionId
      )
      const { events } = filterLiveEvents(all, rewoundTurnIds(this.deps.db, this.sessionId))
      return buildHistoryDigest(events, {
        canReadTranscript: (NATIVE_TOOL_DRIVERS as readonly string[]).includes(
          this.deps.driver.kind
        )
      })
    } catch (err) {
      // A send must never fail because history could not be read.
      console.warn(`[session] history digest failed: ${(err as Error).message}`)
      return ''
    }
  }

  send(text: string, opts?: { composed?: boolean }): number {
    if (this.state === 'dead') throw new Error('session is dead')
    // Captured BEFORE the turnIndex bump and before any of this turn's own rows exist.
    const digest = this.historyDigestForTurn()
    // The user's finding reviews since the agent last ran. Like the digest, DRIVER-only: the
    // transcript, the title, the FTS index and the bundle all keep the raw user text — the
    // reviews themselves are already visible on the finding cards.
    const delta =
      this.deps.reviewDelta?.drain(this.deps.caseId, this.mode, this.deps.resolvePrompt) ?? ''
    this.turnIndex++
    this.activeTurn = true
    // Task 7 (fix round 2): deliberately NOT clearing `auditedToolCallIds` here. A turn
    // boundary is not a safe place to reset this guard — `registry.ts` can hand back this
    // same live session for a new `send()` while a previous turn's tool calls are still in
    // flight, and clearing at that point would wipe the guard inside the exact window it
    // exists to cover. See the size-capped eviction on `auditedToolCallIds`'s declaration and
    // in `claimToolCallAudit` instead.
    const now = new Date().toISOString()
    const res = this.deps.db
      .prepare(
        `INSERT INTO turns (case_id, session_id, turn_index, status, created_at)
         VALUES (?, ?, ?, 'running', ?)`
      )
      .run(this.deps.caseId, this.sessionId, this.turnIndex, now)
    this.currentTurnRow = Number(res.lastInsertRowid)
    setTitleIfEmpty(this.deps.db, this.sessionId, text)
    this.deps.mirror?.indexText('user', text, this.currentTurnRow)
    this.emit(
      makeEvent(this.ctx(), 'turn.started', {
        userText: text,
        ...(opts?.composed ? { composed: true } : {})
      })
    )
    // The ONLY consumer of the digest and the delta. Everything above deliberately used raw `text`.
    this.driverSession.send(digest + delta + text)
    return this.turnIndex
  }

  /** Panel-initiated finding: raise a MEDIUM editable approval card, then (on approve) write it
   *  through the same finding path as the agent. Bypasses the tool-approval pipeline — routed directly. */
  async emitPanelFinding(input: {
    title: string
    markdown: string
  }): Promise<{ ok: boolean; findingId?: number }> {
    if (this.state === 'dead') return { ok: false }
    const requestId = crypto.randomUUID()
    const argsPreview = JSON.stringify(input).slice(0, 400)
    this.emit(
      makeEvent(this.ctx(), 'request.opened', {
        requestId,
        tool: PANEL_FINDING_TOOL,
        risk: 'MEDIUM',
        grantKey: null,
        argsPreview,
        input
      })
    )
    const outcome = await this.approvals.open({
      requestId,
      tool: PANEL_FINDING_TOOL,
      risk: 'MEDIUM',
      grantKey: null,
      argsPreview
    })
    this.emit(makeEvent(this.ctx(), 'request.resolved', { requestId, decision: outcome.decision }))
    if (outcome.decision !== 'allow' && outcome.decision !== 'allow-session') return { ok: false }
    const edited = outcome.updatedInput as { title?: string; markdown?: string } | undefined
    const { findingId, block } = appendFinding(
      {
        db: this.deps.db,
        argusHome: this.deps.argusHome,
        caseId: this.deps.caseId,
        caseSlug: this.deps.caseSlug,
        sessionId: this.sessionId,
        turnId: this.currentTurnRow,
        resolve: this.deps.resolvePrompt
      },
      {
        title: String(edited?.title ?? input.title),
        markdown: String(edited?.markdown ?? input.markdown)
      }
    )
    this.emit(makeEvent(this.ctx(), 'case.finding.added', { markdown: block }))
    return { ok: true, findingId }
  }

  /** Button-initiated comment post (Plan 6 §1): no model turn. Reads the stored comment_body,
   *  raises the SAME editable MEDIUM card the agent's post_review_comment tool would (the tool
   *  name is reused so risk display, editability and renderer handling are identical), and on
   *  approval calls postReviewComment directly. Validation failures (no anchor, no binding,
   *  path outside the repo) surface as { ok:false, reason } for the pane to display. */
  async postFindingComment(findingId: number): Promise<{ ok: boolean; reason?: string }> {
    if (this.state === 'dead') return { ok: false, reason: 'session-dead' }
    const wdeps: PostCommentDeps = {
      db: this.deps.db,
      argusHome: this.deps.argusHome,
      gh: this.deps.gh,
      resolve: this.deps.resolvePrompt,
      githubWatermark: this.deps.githubWatermark
    }
    let input: Record<string, unknown>
    let body: string
    try {
      const row = findingForCase(wdeps, this.deps.caseSlug, findingId)
      if (!row.comment_body?.trim()) return { ok: false, reason: 'no-body' }
      body = row.comment_body
      const target = resolveCommentTarget(wdeps, this.deps.caseSlug, findingId)
      const b = target.binding
      const head = await prHead(this.deps.gh ?? defaultGhRunner, `${b.owner}/${b.repo}`, b.number)
      // Non-string on purpose: ApprovalCard renders non-string input fields read-only, so the
      // staleness note is visible on the editable card without becoming an editable field.
      const stale =
        row.head_sha && row.head_sha !== head.sha
          ? { pr_advanced: { recorded: row.head_sha.slice(0, 12), now: head.sha.slice(0, 12) } }
          : {}
      input = {
        finding_id: findingId,
        pr: `${b.owner}/${b.repo}#${b.number}`,
        body,
        ...stale
      }
    } catch (err) {
      return { ok: false, reason: (err as Error).message }
    }
    const requestId = crypto.randomUUID()
    const argsPreview = JSON.stringify(input).slice(0, 400)
    this.emit(
      makeEvent(this.ctx(), 'request.opened', {
        requestId,
        tool: 'mcp__argus__post_review_comment',
        risk: 'MEDIUM',
        grantKey: null,
        argsPreview,
        input
      })
    )
    const outcome = await this.approvals.open({
      requestId,
      tool: 'mcp__argus__post_review_comment',
      risk: 'MEDIUM',
      grantKey: null,
      argsPreview
    })
    this.emit(makeEvent(this.ctx(), 'request.resolved', { requestId, decision: outcome.decision }))
    if (outcome.decision !== 'allow' && outcome.decision !== 'allow-session') {
      return { ok: false, reason: 'denied' }
    }
    const edited = outcome.updatedInput as { body?: string; pr?: string } | undefined
    try {
      await postReviewComment(wdeps, this.deps.caseSlug, {
        findingId,
        body: String(edited?.body ?? body),
        // An edited pr is re-validated against the case's one binding, exactly as on the
        // tool path (resolveBindingForFinding) — it cannot retarget the write.
        expectPr: String(edited?.pr ?? input.pr)
      })
    } catch (err) {
      return { ok: false, reason: (err as Error).message }
    }
    this.emit(makeEvent(this.ctx(), 'case.finding.updated', { findingId }))
    return { ok: true }
  }

  /** Panel-initiated evidence ingest (3d-2): raise a MEDIUM editable approval card showing the
   *  target filename + source, then (on approve) download/read the bytes and ingest through the
   *  same pipeline the agent's own ingest_artifact tool uses. */
  async ingestPanelEvidence(input: {
    source: { url: string } | { bytes: Buffer }
    filename: string
  }): Promise<{ ok: true; evidenceId: string; relPath: string } | { ok: false; reason: string }> {
    if (this.state === 'dead') return { ok: false, reason: 'session-dead' }
    const requestId = crypto.randomUUID()
    const sourcePreview =
      'url' in input.source ? input.source.url : `${input.source.bytes.byteLength} bytes from panel`
    const preview = { filename: input.filename, source: sourcePreview }
    const argsPreview = JSON.stringify(preview).slice(0, 400)
    this.emit(
      makeEvent(this.ctx(), 'request.opened', {
        requestId,
        tool: PANEL_INGEST_TOOL,
        risk: 'MEDIUM',
        grantKey: null,
        argsPreview,
        input: preview
      })
    )
    const outcome = await this.approvals.open({
      requestId,
      tool: PANEL_INGEST_TOOL,
      risk: 'MEDIUM',
      grantKey: null,
      argsPreview
    })
    this.emit(makeEvent(this.ctx(), 'request.resolved', { requestId, decision: outcome.decision }))
    if (outcome.decision !== 'allow' && outcome.decision !== 'allow-session') {
      return { ok: false, reason: 'denied' }
    }
    const edited = outcome.updatedInput as { filename?: string } | undefined
    const filename = String(edited?.filename ?? input.filename)

    // Defense in depth: the approval card's filename is operator-editable, so re-validate the
    // EFFECTIVE name here (the bridge only checked the panel's original input). A traversal /
    // separator in the edited name would otherwise escape the case evidence dir on write.
    if (/[\\/]/.test(filename) || filename === '' || filename === '.' || filename === '..') {
      return { ok: false, reason: 'invalid-filename' }
    }

    let content: Buffer
    const extraMeta: Record<string, unknown> = {}
    if ('url' in input.source) {
      try {
        // redirect:'manual' — the origin allowlist is enforced only on the initial URL (bridge),
        // so following a redirect could reach an unallowlisted/internal target (SSRF). A 3xx
        // becomes a non-ok response here and is rejected below.
        const res = await fetch(input.source.url, { redirect: 'manual' })
        if (!res.ok) return { ok: false, reason: `fetch-failed:${res.status}` }
        content = Buffer.from(await res.arrayBuffer())
        extraMeta.sourceUrl = input.source.url
      } catch {
        return { ok: false, reason: 'fetch-failed' }
      }
    } else {
      content = input.source.bytes
    }

    const rec = ingestContent(
      this.deps.db,
      this.deps.argusHome,
      this.deps.detection,
      this.deps.queue ?? createImmediateQueue(this.deps.db, this.deps.argusHome),
      this.deps.caseSlug,
      filename,
      content,
      'panel',
      extraMeta,
      this.mode
    )
    this.emit(
      makeEvent(this.ctx(), 'case.evidence.ingested', { evidenceId: rec.id, relPath: rec.relPath })
    )
    return { ok: true, evidenceId: String(rec.id), relPath: rec.relPath }
  }

  respond(d: ApprovalDecision): boolean {
    return this.approvals.resolve(d.requestId, d.kind, d.comment, d.updatedInput)
  }

  /** Releases every pid this session registered with `deps.processLabels`. Called from both
   * stop() and consume()'s `finally` block, so a session that dies via a natural stream end
   * or a stream error -- neither of which necessarily route through stop() -- still drains
   * `spawnedPids`. Idempotent: `unregister` tolerates an already-gone pid, and `clear()` makes
   * a second call from the other path a no-op. */
  private releaseSpawnedPids(): void {
    for (const pid of this.spawnedPids) this.deps.processLabels?.unregister(pid)
    this.spawnedPids.clear()
  }

  async interrupt(): Promise<void> {
    // Harness-side swallow (matches the pre-driver `query.interrupt().catch(...)`): stop()
    // awaits this between draining approvals and emitting session.exited / closing the
    // mirror, so a rejecting driver interrupt must never abort the teardown sequence or
    // surface to IPC callers — regardless of what any driver does internally.
    await this.driverSession.interrupt().catch(() => undefined)
  }

  async stop(reason: 'stopped' | 'reaped' | 'reconfigured'): Promise<void> {
    if (this.state === 'dead') return
    this.state = 'dead'
    for (const id of this.approvals.drain()) {
      this.emit(makeEvent(this.ctx(), 'request.resolved', { requestId: id, decision: 'cancelled' }))
    }
    for (const id of this.dialogs.drain()) {
      this.emit(makeEvent(this.ctx(), 'dialog.resolved', { dialogId: id, behavior: 'cancelled' }))
    }
    this.driverSession.end()
    await this.interrupt()
    this.releaseSpawnedPids()
    this.emit(makeEvent(this.ctx(), 'session.exited', { reason }))
    // The mirror is write-behind (buffers + a 250ms flush timer): without an explicit
    // close(), a caller that deletes the session's .jsonl right after stop() races the
    // pending flush, which recreates the file out from under the deletion.
    this.deps.mirror?.close?.()
  }

  /** Append one row to the tool_calls audit trail. Shared by the ask pipeline and the
   *  classify-only seam so both write identical audit records. */
  private logToolCall(
    toolName: string,
    input: Record<string, unknown>,
    risk: string,
    decision: string,
    durationMs: number
  ): void {
    this.deps.db
      .prepare(
        `INSERT INTO tool_calls (case_id, session_id, turn_id, tool, args_hash, detail, risk, decision, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.deps.caseId,
        this.sessionId,
        this.currentTurnRow,
        toolName,
        crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16),
        extractToolDetail(toolName, input, this.detailCtx),
        risk,
        decision,
        durationMs,
        new Date().toISOString()
      )
  }

  /** Task 7 (fix round 1): claim a toolCallId against the audit trail. Originally the
   *  primary "first writer wins" dedup between `handleToolRequest` and `onToolObserved`,
   *  on the (wrong) assumption that their relative order was unknown. It is not: measured
   *  against the real SDK, the finished assistant message reaches `onToolObserved` 7-8ms
   *  BEFORE `canUseTool` fires for the same id, every time — so "first claim wins" always
   *  picked the observation seam and silently discarded the approval pipeline's real
   *  decision (a DENIED call could be recorded as 'auto'). The real fix is
   *  `effectivePermissionMode` gating `onToolObserved` itself (see its call site), so the
   *  two writers are now structurally mutually exclusive per mode rather than racing. This
   *  method survives only as a belt-and-braces guard against a future mode change (or SDK
   *  change) reintroducing a genuine race; whichever side calls it FIRST for a given id
   *  still wins, returning `true` to tell the other side to skip its own write. A call with
   *  no toolCallId (a driver/test that doesn't thread one through) is never deduped —
   *  always returns `false`, i.e. "write it". Not cleared per turn (see the field's doc
   *  comment); instead capped at `AUDITED_TOOL_CALL_CAP` entries, evicting the oldest claim
   *  once the cap is exceeded so the set cannot grow for the life of a long-running
   *  session. */
  private claimToolCallAudit(toolCallId: string | undefined): boolean {
    if (toolCallId == null) return false
    if (this.auditedToolCallIds.has(toolCallId)) return true
    this.auditedToolCallIds.add(toolCallId)
    if (this.auditedToolCallIds.size > AUDITED_TOOL_CALL_CAP) {
      const oldest = this.auditedToolCallIds.values().next().value
      if (oldest !== undefined) this.auditedToolCallIds.delete(oldest)
    }
    return false
  }

  /** The risk context with its live parts re-read. Every classification site goes through this,
   *  so the audit seam, both deny seams and the interactive ask all see the same inputs. */
  private liveRiskCtx(): RiskContext {
    return {
      ...this.riskCtx,
      toolRisk: this.deps.toolRisk?.(),
      destructiveTools: this.deps.destructiveTools?.()
    }
  }

  /** Classify a tool call WITHOUT opening an approval card (the driver's classifyOnly seam).
   *  A permission-mode short-circuit that suppresses the *ask* (Copilot acceptEdits) calls this
   *  so a *deny* verdict — an out-of-sandbox or read-only-root write — is still enforced. The
   *  outcome is logged to the audit trail as 'auto' (allow/ask, since the ask is suppressed) or
   *  'denied', mirroring the ask pipeline's records. */
  private classifyOnly(
    toolName: string,
    input: Record<string, unknown>
  ): { action: 'allow' | 'ask' | 'deny'; reason?: string } {
    const started = Date.now()
    const verdict = classifyToolCall(toolName, input, this.liveRiskCtx())
    // Seam 2 of 2 for unattended runs. A caller of this seam has ALREADY decided to suppress
    // the ask; returning 'ask' here would let it fall through to its own auto-accept, so the
    // ask must become a deny before it is returned — not just in handleToolRequest.
    if (this.deps.unattended && verdict.action === 'ask') {
      this.logToolCall(toolName, input, verdict.risk, 'denied', Date.now() - started)
      return { action: 'deny', reason: unattendedDenial(toolName) }
    }
    this.logToolCall(
      toolName,
      input,
      verdict.risk,
      verdict.action === 'deny' ? 'denied' : 'auto',
      Date.now() - started
    )
    return {
      action: verdict.action,
      ...('reason' in verdict ? { reason: verdict.reason } : {})
    }
  }

  // --- approval pipeline (the driver's onToolRequest): classify → decide → ask → log ---
  private async handleToolRequest(
    toolName: string,
    input: Record<string, unknown>,
    opts: { signal: AbortSignal; toolCallId?: string }
  ): Promise<
    | { behavior: 'allow'; updatedInput: Record<string, unknown> }
    | { behavior: 'deny'; message: string }
  > {
    // Claimed synchronously, before any await, as a belt-and-braces guard (see
    // claimToolCallAudit) — not the primary defense against a double row. onToolObserved
    // fires independently, from the finished assistant message on the stream rather than
    // this control-channel call, and measured against the real SDK it reaches that seam
    // 7-8ms BEFORE this method is even invoked for the same id. The primary defense is
    // `effectivePermissionMode` gating onToolObserved's own write: in every mode where THIS
    // method actually runs (canUseTool is invoked at all), onToolObserved has already
    // declined to write, so `alreadyAudited` is expected to be `false` here in practice.
    const alreadyAudited = this.claimToolCallAudit(opts.toolCallId)

    // AskUserQuestion is answered THROUGH canUseTool (verified live 2026-07-22): open a
    // Question dialog and return allow + updatedInput.answers. Never reaches the classifier
    // /approval-card path below, so no JSON-dump card appears.
    if (toolName === 'AskUserQuestion') return this.handleUserQuestion(input, opts, alreadyAudited)

    const started = Date.now()
    const verdict = classifyToolCall(toolName, input, this.liveRiskCtx())
    const log = (decision: string): void => {
      // `alreadyAudited` true here means the observation seam (onToolObserved) already
      // claimed this toolCallId and wrote its own row. Under the effectivePermissionMode
      // gate (see onToolObserved's call site, and the comment above `alreadyAudited`'s
      // declaration at the top of this method) that seam only ever writes in 'auto'/a
      // working 'bypassPermissions', and canUseTool structurally never fires in those modes
      // — so this branch is unreachable in every shipping mode; it only guards a future mode
      // change (or SDK change) reintroducing a genuine race. If it ever does trigger, the
      // decision computed here is discarded rather than double-written — a lost row beats a
      // duplicated one (see claimToolCallAudit).
      if (alreadyAudited) return
      this.logToolCall(toolName, input, verdict.risk, decision, Date.now() - started)
    }

    if (verdict.action === 'deny') {
      log('denied')
      return { behavior: 'deny', message: verdict.reason }
    }
    if (verdict.action === 'allow') {
      log('auto')
      return { behavior: 'allow', updatedInput: input }
    }
    // Seam 1 of 2 for unattended runs. Everything from here down is `verdict.action === 'ask'`,
    // and the await on `this.approvals.open` below has NO timeout — with no renderer attached
    // it would never resolve, hanging the turn forever. Placed BEFORE the session-grant check
    // so an unattended run can never ride a grant into a risky action either.
    if (this.deps.unattended) {
      log('denied')
      return { behavior: 'deny', message: unattendedDenial(toolName) }
    }
    if (verdict.grantKey && this.grants.has(verdict.grantKey)) {
      log('grant')
      return { behavior: 'allow', updatedInput: input }
    }

    const requestId = crypto.randomUUID()
    // `verdict` is only an `ask` at this point, but TypeScript does not narrow it across the
    // intervening statements — take a local first.
    const assetContext = verdict.action === 'ask' ? verdict.assetContext : undefined
    // Preview the args via the driver's taxonomy: a shell tool renders its command line;
    // everything else renders a truncated JSON blob (replaces the old `=== 'Bash'` check).
    const tax = this.deps.driver.toolTaxonomy.entries[toolName]
    const argsPreview =
      tax?.kind === 'shell'
        ? String(input[tax.commandField] ?? '')
        : JSON.stringify(input).slice(0, 400)
    this.emit(
      makeEvent(this.ctx(), 'request.opened', {
        requestId,
        tool: toolName,
        risk: verdict.risk,
        grantKey: verdict.grantKey,
        argsPreview,
        input,
        ...(assetContext ? { assetContext } : {})
      })
    )
    const outcome = await this.approvals.open(
      { requestId, tool: toolName, risk: verdict.risk, grantKey: verdict.grantKey, argsPreview },
      opts.signal
    )
    this.emit(makeEvent(this.ctx(), 'request.resolved', { requestId, decision: outcome.decision }))

    if (outcome.decision === 'allow' || outcome.decision === 'allow-session') {
      if (outcome.decision === 'allow-session' && verdict.grantKey)
        this.grants.add(verdict.grantKey)
      log(outcome.decision === 'allow-session' ? 'grant' : 'user')
      // Defense in depth: edited inputs are only a connector-tool (MCP) feature —
      // never substitute args on Bash/native asks, whatever the IPC caller sent.
      // Argus's own native tools are exposed as an `mcp__argus__*` server too, so
      // they're excluded from the editable set alongside Bash — except the narrow
      // allowlist in shared/editableTools (write_memory, panel_emit_finding,
      // panel_ingest_evidence, post_review_comment), where the args are pure
      // reviewed content and editing is the review mechanism.
      return {
        behavior: 'allow',
        updatedInput: (isEditableTool(toolName) ? outcome.updatedInput : undefined) ?? input
      }
    }
    log(outcome.decision === 'cancelled' ? 'cancelled' : 'denied')
    return {
      behavior: 'deny',
      message:
        outcome.comment ?? (outcome.decision === 'cancelled' ? 'Cancelled' : 'Denied by user')
    }
  }

  // --- AskUserQuestion dialog: normalize → emit → await → allow(updatedInput.answers) ---
  private async handleUserQuestion(
    input: Record<string, unknown>,
    opts: { signal: AbortSignal },
    // Task 7: set when handleToolRequest's claimToolCallAudit found the observation seam
    // got there first — this call's own logToolCall writes below must all be skipped.
    alreadyAudited: boolean
  ): Promise<
    | { behavior: 'allow'; updatedInput: Record<string, unknown> }
    | { behavior: 'deny'; message: string }
  > {
    const passthroughQuestions = Array.isArray(input.questions) ? input.questions : []
    // No renderer means no one can answer the dialog, and PendingDialogs has no timeout.
    // Returned as a clean allow carrying a `response` (never a deny) for the same reason the
    // dismissed path below does: a deny surfaces as an is_error tool_result and makes the
    // agent retry the question, which in a background run would loop.
    if (this.deps.unattended) {
      if (!alreadyAudited) this.logToolCall('AskUserQuestion', input, 'LOW', 'cancelled', 0)
      return {
        behavior: 'allow',
        updatedInput: {
          questions: passthroughQuestions,
          answers: {},
          response: 'Unattended run: no user is present. Proceed with your best judgment.'
        }
      }
    }
    const started = Date.now()
    const dialogId = crypto.randomUUID()
    const questions = normalizeQuestions(input)
    this.emit(makeEvent(this.ctx(), 'dialog.opened', { dialogId, questions }))
    const outcome = await this.dialogs.open(dialogId, opts.signal)
    this.emit(makeEvent(this.ctx(), 'dialog.resolved', { dialogId, behavior: outcome.behavior }))

    if (outcome.behavior === 'completed') {
      if (!alreadyAudited)
        this.logToolCall('AskUserQuestion', input, 'LOW', 'answered', Date.now() - started)
      const updatedInput: Record<string, unknown> = {
        questions: passthroughQuestions,
        answers: outcome.result.answers
      }
      if (outcome.result.response) updatedInput.response = outcome.result.response
      return { behavior: 'allow', updatedInput }
    }
    // Skip / cancel / drain: return a CLEAN allow carrying a freeform response, not a deny.
    // A deny surfaces as an is_error tool_result and can make the agent retry the question;
    // an allow with `response` yields "The user responded: …" and the agent moves on.
    if (!alreadyAudited)
      this.logToolCall('AskUserQuestion', input, 'LOW', 'cancelled', Date.now() - started)
    return {
      behavior: 'allow',
      updatedInput: {
        questions: passthroughQuestions,
        answers: {},
        response: 'The user dismissed the question without selecting an answer.'
      }
    }
  }

  /** Resolve a pending Question dialog from the renderer (mirrors respond → approvals.resolve). */
  answerDialog(a: {
    dialogId: string
    behavior: 'completed' | 'cancelled'
    result?: { answers: Record<string, string>; response?: string }
  }): boolean {
    return this.dialogs.resolve(
      a.dialogId,
      a.behavior === 'completed'
        ? { behavior: 'completed', result: a.result ?? { answers: {} } }
        : { behavior: 'cancelled' }
    )
  }

  // --- turn result + stream consumption --------------------------------------

  // Per-turn DB accounting + auth verdict, driven by the driver-extracted TurnResult
  // (the token/cost/model resolution and the auth-shape discrimination now live in the
  // driver). The turn is the ONLY thing that actually authenticates against the API — the
  // handshake-only probe never does — so its outcome is the source of truth: an auth-shaped
  // failure clears the cached credentials, a clean turn proves they work, and a plain
  // (non-auth) error leaves the auth state untouched.
  private handleTurnResult(r: TurnResult): void {
    if (this.currentTurnRow != null) {
      // Claude only (sdkTotalCostUsd defined): a mid-turn send moves currentTurnRow first, and
      // the CLI may run it as its own turn or fold it in (`queued_turn_count`), so results can't
      // be paired with rows. A second result on a finished row ADDS cost, tokens and duration;
      // only the session SUM(cost_usd) is exact. Other drivers overwrite (Copilot reports once
      // per `assistant.turn_end`; the last result stands).
      const prior =
        r.sdkTotalCostUsd === undefined
          ? undefined
          : (this.deps.db
              .prepare(
                `SELECT status, cost_usd AS c, input_tokens AS i, output_tokens AS o,
                   duration_ms AS d
                 FROM turns WHERE id = ?`
              )
              .get(this.currentTurnRow) as
              | {
                  status: string
                  c: number | null
                  i: number | null
                  o: number | null
                  d: number | null
                }
              | undefined)
      const finished = prior != null && prior.status !== 'running'
      const add = (a: number | null | undefined, b: number | null): number | null =>
        finished && a != null ? a + (b ?? 0) : b
      // A no-cost error (zeroed crash/startup result) keeps a finished row's status.
      const status =
        finished && r.isError && !(r.costUsd != null && r.costUsd > 0)
          ? prior.status
          : r.isError
            ? 'error'
            : 'success'
      // Total and cursor are written only as a pair, so a missing one can't erase or split the
      // next resume's baseline.
      const total = r.sdkTotalCostUsd ?? null
      const cursor = r.sdkCostCursor ?? null
      this.deps.db
        .prepare(
          `UPDATE turns SET status = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, duration_ms = ?, model = ?,
             sdk_cost_cursor = CASE WHEN ? IS NULL OR ? IS NULL THEN sdk_cost_cursor ELSE ? END,
             sdk_total_cost_usd =
               CASE WHEN ? IS NULL OR ? IS NULL THEN sdk_total_cost_usd ELSE ? END,
             provider_anchor_id = ?
           WHERE id = ?`
        )
        .run(
          status,
          add(prior?.i, r.inputTokens),
          add(prior?.o, r.outputTokens),
          add(prior?.c, r.costUsd),
          add(prior?.d, r.durationMs),
          r.model,
          total,
          cursor,
          cursor,
          total,
          cursor,
          total,
          r.providerAnchorId ?? null,
          this.currentTurnRow
        )
    }
    if (!r.isError) this.turnsCompleted++
    this.deps.db
      .prepare(`UPDATE sessions SET turn_count = turn_count + 1, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), this.sessionId)
    if (r.authFailure) {
      this.deps.onAuthFailure?.()
    } else if (!r.isError) {
      this.deps.onAuthVerified?.()
    }
    this.activeTurn = false
  }

  private async consume(): Promise<void> {
    try {
      for await (const ev of this.driverSession.events()) {
        // tool-name backfill + cursor/turn-result extraction happen inside the driver;
        // CaseSession keeps only the mirror-index hook and the live/mirror broadcast.
        if (ev.type === 'assistant.message') {
          this.deps.mirror?.indexText('assistant', ev.payload.text, this.currentTurnRow)
        }
        // Task 7 fix round 1: captured here, ahead of the `emit` below, so it is set before
        // this loop can even reach a later message. `session.started` normalizes from the
        // SDK's init message, which is always the first message on the stream — no tool_use
        // block (and therefore no onToolObserved call, which the driver fires synchronously
        // while walking the SAME message-by-message loop this async generator drives) can
        // arrive before it. See the field doc on `effectivePermissionMode` above.
        if (ev.type === 'session.started') {
          this.effectivePermissionMode = ev.payload.effectivePermissionMode
        }
        this.emit(ev)
      }
      if (this.state !== 'dead') {
        this.state = 'dead'
        this.emit(makeEvent(this.ctx(), 'session.exited', { reason: 'stopped' }))
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const interrupted = /abort|interrupt/i.test(message)
      // Prefer the active driver's own auth-error classifier when it has one (Copilot
      // reports auth failure via a typed channel + a distinct message substring); fall
      // back to the Claude heuristic, which remains correct for the Claude driver.
      const authFailed = this.deps.driver.isAuthErrorMessage
        ? this.deps.driver.isAuthErrorMessage(message)
        : isAuthFailure(message)
      if (!interrupted && authFailed) this.deps.onAuthFailure?.()
      if (this.state !== 'dead') {
        this.state = 'dead'
        if (!interrupted) {
          this.emit(makeEvent(this.ctx(), 'session.error', { message }))
        }
        this.emit(
          makeEvent(this.ctx(), 'session.exited', { reason: interrupted ? 'stopped' : 'crashed' })
        )
      }
    } finally {
      this.activeTurn = false
      this.releaseSpawnedPids()
    }
  }
}

/**
 * The last SDK running total recorded for conversation `cursor` — the baseline a resumed
 * query() continues from (see agent/drivers/claude/turnCost.ts). Keyed on the conversation,
 * not the session, because a session's cursor can move to a new conversation before it reports
 * a total. Null when none was recorded (including rows from before `sdk_cost_cursor` existed).
 */
function lastSdkTotalCost(db: DatabaseSync, sessionId: number, cursor: string): number | null {
  const row = db
    .prepare(
      `SELECT sdk_total_cost_usd AS t FROM turns
       WHERE session_id = ? AND sdk_cost_cursor = ? AND sdk_total_cost_usd IS NOT NULL
       ORDER BY id DESC LIMIT 1`
    )
    .get(sessionId, cursor) as { t: number } | undefined
  return row?.t ?? null
}
