/**
 * Worktree lifecycle shapes, in `shared/` because they cross the IPC boundary: the delete
 * dialog, the PR section, the repo chips and Settings all name them.
 */

/** What a checkout holds that removing it would lose. Only `clean` may leave without asking. */
export type WorktreeState = 'clean' | 'dirty' | 'local-commits' | 'unknown'

/** A state that is not `clean`: the checkout holds something, or nobody can tell. */
export type WorktreeRisk = Exclude<WorktreeState, 'clean'>

/**
 * What happened when a checkout was asked to leave. A value, never a throw: no operation that
 * triggers a removal may fail because a checkout would not go.
 *  - `removed`: gone from disk, registration pruned. `discarded` is set only when a FORCED
 *    removal took away a checkout that was not clean, and says what went with it.
 *  - `kept`: not clean and not forced. `state` says what it holds.
 *  - `busy`: the owning case has work in flight; nothing was inspected.
 *  - `skipped`: the caller's precondition no longer held inside the repo lock, or the
 *    directory is not a direct child of the worktrees folder. Nothing was touched.
 *  - `failed`: the rename was refused (something holds the tree). The tree is intact.
 *  - `absent`: there was no such directory.
 */
export type WorktreeRemoveOutcome =
  | { result: 'removed'; discarded?: WorktreeRisk }
  | { result: 'kept'; state: WorktreeRisk }
  | { result: 'busy' }
  | { result: 'skipped' }
  | { result: 'failed'; error: string }
  | { result: 'absent' }

/** One checkout on disk. `caseSlugs` is empty for an orphan. */
export interface WorktreeListItem {
  name: string
  caseSlugs: string[]
  state: WorktreeState
  /** An owning case has an agent turn, a routine run or an external app in flight. */
  busy: boolean
}

/** What one release attempt did to one checkout. `bytes` is null unless it was measured AND
 *  the checkout actually left. */
export interface WorktreeReleaseResult {
  name: string
  outcome: WorktreeRemoveOutcome
  bytes: number | null
}

/** Why a checkout is still on disk after it was asked to leave. */
export type WorktreeKeptState = WorktreeRisk | 'busy' | 'failed'

export interface WorktreeKept {
  name: string
  state: WorktreeKeptState
}

export interface WorktreeReleaseSummary {
  removed: number
  /** Sum over the checkouts that left AND were measured. */
  bytesFreed: number
  kept: WorktreeKept[]
}

/** Why the checkout is still on disk, or null when it is not there for this caller to worry
 *  about: it left, it never existed, or it was not this caller's to act on. */
export function keptStateOf(outcome: WorktreeRemoveOutcome): WorktreeKeptState | null {
  if (outcome.result === 'kept') return outcome.state
  if (outcome.result === 'busy' || outcome.result === 'failed') return outcome.result
  return null
}

/** Fold release results into the three facts every caller reports. */
export function summarizeRelease(
  results: readonly WorktreeReleaseResult[]
): WorktreeReleaseSummary {
  const out: WorktreeReleaseSummary = { removed: 0, bytesFreed: 0, kept: [] }
  for (const r of results) {
    if (r.outcome.result === 'removed') {
      out.removed++
      out.bytesFreed += r.bytes ?? 0
      continue
    }
    const state = keptStateOf(r.outcome)
    if (state) out.kept.push({ name: r.name, state })
  }
  return out
}

/** Completes the sentence "<name> …". One wording, so no two surfaces describe a state apart. */
export function describeWorktreeState(state: WorktreeState | WorktreeKeptState): string {
  switch (state) {
    case 'clean':
      return 'has nothing to lose'
    case 'dirty':
      return 'has uncommitted changes'
    case 'local-commits':
      return 'has commits that no branch keeps'
    case 'unknown':
      return 'could not be checked, so it may hold work that exists nowhere else'
    case 'busy':
      return 'is in use by work in progress'
    case 'failed':
      return 'is held open by another program'
  }
}

/** `workspaces:unlink`. A value rather than a rejection: an Electron IPC rejection carries only
 *  a message string, and the repo chip has to tell "ask the user" from "say why not". */
export type WorkspaceUnlinkResult =
  | { unlinked: true }
  | { unlinked: false; reason: 'needs-confirm'; state: WorktreeRisk }
  | { unlinked: false; reason: 'busy' }
  | { unlinked: false; reason: 'failed'; error: string }

/** `pr:unlink`. `checkout` is null when there was no checkout of this PR to act on. */
export interface PrUnlinkResult {
  removed: boolean
  checkout: { name: string; outcome: WorktreeRemoveOutcome } | null
}
