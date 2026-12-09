import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parsePrRef, remoteToOwnerRepo, type PrBinding, type PrRef } from '../../shared/pr'
import type { PrUnlinkResult, WorktreeRemoveOutcome } from '../../shared/worktrees'
import { assertSlug } from './caseFiles'
import { listStoredWorkspaces } from './workspaces'
import {
  addBinding,
  getBinding,
  listBindings,
  materializePrBindings,
  removeBinding,
  type PrMaterializer
} from './prBindings'
import { casePrWorktreeDir } from './prWorktree'
import { findWorktree, type WorktreeEntry } from './worktreeLifecycle'

export interface LinkPrForCaseDeps {
  db: DatabaseSync
  argusHome: string
  materialize: PrMaterializer
  /**
   * Asks one checkout to leave, without force, and ONLY if no row owns it any more (`skipped`
   * otherwise). Absent means checkouts are never touched, which is what every test that is not
   * about them wants. Production binds it to `releaseWorktrees` with `ifUnowned` and the
   * case's busy check (main/index.ts).
   */
  release?: (entry: WorktreeEntry) => Promise<WorktreeRemoveOutcome>
  /** Repo chips read worktree state and need telling that a PR was just (re)checked out. */
  broadcast: (caseSlug: string) => void
}

export interface LinkPrForCaseResult {
  binding: PrBinding
  /**
   * The checkout, still running. Resolves when the worktree (and the `argus:prs` region of
   * CLAUDE.md) is on disk; never rejects — `materializePrBindings` swallows and logs every
   * failure by design, and the `.catch` below covers anything it might ever stop swallowing.
   *
   * Callers that need the binding — every production caller — must NOT await this. It exists
   * so tests can observe the deferred work, and so the IPC handler can hang its second
   * broadcast off it.
   */
  materialized: Promise<void>
}

/**
 * The body of the `pr:link` IPC handler (main/index.ts), pulled out so the picker-vs-manual
 * parsing split is testable without booting Electron. Same DI-first posture as
 * reviewRunCompose.ts/reviewActionCompose.ts: `ipcMain.handle` is a thin wrapper that supplies
 * the live deps and calls this.
 *
 * Free text (the Repos rail's manual field) is parsed here; a picker selection already arrives
 * as a resolved `PrRef` — the shape is how the two sources are told apart. Both paths now share
 * the same side effect: materialize the worktree, then broadcast `workspacesChanged`. They used
 * to differ (only a picker selection did either) back when linking only ever ADDED a PR — the
 * `argus:prs` region of CLAUDE.md (materializePrBindings also writes it) just omitted whatever
 * a manual link hadn't materialized yet. Now that `addBinding` REPLACES the case's one binding,
 * skipping this on the manual path would leave that region naming the PR that is no longer
 * bound while the agent still reads it. The call is lazy and never fatal by design (a binding
 * with no local clone is skipped, a git failure is logged and stepped over — see
 * materializePrBindings), so unifying costs the manual path exactly the fetch the picker path
 * already pays.
 *
 * That checkout is NOT awaited before returning. On a first link the worktree does not exist
 * yet, so `ensurePrWorktree` takes its slow path — `git fetch pull/N/head` (60s budget) then
 * `git worktree add`, a full working-tree write — which is unbounded in practice on a large
 * repo. `addBinding` has already committed by then and materialization is best-effort, so
 * nothing in the returned binding depends on it; awaiting only held the caller open. It held
 * the PR picker open specifically: `PrPickerDialog` closes on this resolving, and locks its
 * own Escape/✕/backdrop/buttons while it is in flight, so a cold fetch presented as a modal
 * the whole app sat behind with no progress shown and no way out.
 *
 * `broadcast` therefore fires TWICE, and both are load-bearing: once here, because the
 * binding is committed and the rail must stop showing the PR that is no longer bound, and
 * again when the checkout lands, because repo chips read worktree state that did not exist
 * at the first one. Both consumers treat it as "refetch what you own", so the repeat is a
 * cheap second refresh rather than a state change.
 */
export async function linkPrForCase(
  deps: LinkPrForCaseDeps,
  caseSlug: string,
  input: string | PrRef
): Promise<LinkPrForCaseResult> {
  assertSlug(caseSlug)
  const stored = listStoredWorkspaces(deps.db, caseSlug) // throws `Unknown case` for a bad slug
  const manual = typeof input === 'string'
  const ref = manual ? parsePrRef(input, stored[0]?.remote ?? null) : input
  if (!ref) throw new Error(`Not a pull request reference: ${input}`)
  // Match the parsed owner/repo against the linked remotes so the binding knows which
  // local clone to make its worktree from. null stays supported (manual linking of a
  // PR in an unlinked repo) — the agent falls back to `gh pr diff`.
  const repoPath =
    stored.find((w) => {
      const or = w.remote ? remoteToOwnerRepo(w.remote) : null
      return or?.owner === ref.owner && or?.repo === ref.repo
    })?.path ?? null
  // `addBinding` REPLACES the case's one binding. Whatever PR was bound a moment ago loses its
  // row here, so its checkout has to be found now, while a row still says the case owns it.
  const superseded = prCheckout(deps, caseSlug, getBinding(deps.db, caseSlug))
  const binding = addBinding(deps.db, caseSlug, {
    ...ref,
    repoPath,
    source: manual ? 'manual' : 'search'
  })
  deps.broadcast(caseSlug)
  const materialized = releaseIfUnowned(deps, superseded)
    .then(() => materializePrBindings(deps.db, deps.argusHome, caseSlug, deps.materialize))
    .catch((err) => {
      console.warn(`[pr] materialize after link for ${caseSlug} failed: ${(err as Error).message}`)
    })
    .then(() => {
      deps.broadcast(caseSlug)
    })
  return { binding, materialized }
}

/** The on-disk checkout this binding has, or null. Call it BEFORE the binding's row goes: the
 *  entry's owners are where the removal later learns which repository to lock. */
function prCheckout(
  deps: Pick<LinkPrForCaseDeps, 'db' | 'argusHome'>,
  caseSlug: string,
  binding: PrBinding | null
): WorktreeEntry | null {
  if (!binding?.repoPath) return null
  const dir = casePrWorktreeDir(deps.argusHome, caseSlug, binding.repoPath, binding.number)
  return findWorktree(deps.db, deps.argusHome, path.basename(dir))
}

/**
 * Ask a checkout whose binding just changed to leave. Never throws.
 *
 * `deps.release` only acts once NO row owns the name any more, and reports `skipped`
 * otherwise. That is what makes this safe after any binding change: relinking the same PR
 * leaves the name owned, and so does a name another case also maps to. Both come back null
 * here, "nothing of ours to act on".
 */
async function releaseIfUnowned(
  deps: Pick<LinkPrForCaseDeps, 'release'>,
  entry: WorktreeEntry | null
): Promise<{ name: string; outcome: WorktreeRemoveOutcome } | null> {
  if (!entry || !deps.release) return null
  try {
    const outcome = await deps.release(entry)
    if (outcome.result === 'skipped' || outcome.result === 'absent') return null
    return { name: entry.name, outcome }
  } catch (err) {
    return { name: entry.name, outcome: { result: 'failed', error: (err as Error).message } }
  }
}

/**
 * The body of the `pr:unlink` IPC handler. The binding goes first and unconditionally: unlinking
 * never waits on, or fails because of, a checkout. The checkout is then asked to leave WITHOUT
 * force. A clean one goes. One holding work stays as an orphan, and the outcome returned here
 * is how the PR section learns to say so.
 */
export async function unlinkPrForCase(
  deps: Pick<LinkPrForCaseDeps, 'db' | 'argusHome' | 'release' | 'broadcast'>,
  caseSlug: string,
  bindingId: number
): Promise<PrUnlinkResult> {
  assertSlug(caseSlug)
  const binding = listBindings(deps.db, caseSlug).find((b) => b.id === bindingId) ?? null
  if (!binding) return { removed: false, checkout: null }
  const entry = prCheckout(deps, caseSlug, binding)
  removeBinding(deps.db, caseSlug, bindingId)
  const checkout = await releaseIfUnowned(deps, entry)
  deps.broadcast(caseSlug)
  return { removed: true, checkout }
}
