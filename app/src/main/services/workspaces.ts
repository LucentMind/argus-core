import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { WorkspaceInfo } from '../../shared/types'
import type { WorkspaceUnlinkResult, WorktreeRemoveOutcome } from '../../shared/worktrees'
import { getCase } from './caseService'
import { caseDir } from './paths'
import { updateClaudeMdWorkspaces } from './skillsDir'

const execFileAsync = promisify(execFile)

export interface StoredWorkspace {
  path: string
  remote: string | null
  branch: string | null
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

export function worktreesRoot(argusHome: string): string {
  return path.join(argusHome, 'worktrees')
}

export function caseWorktreeDir(argusHome: string, caseSlug: string, repoPath: string): string {
  return path.join(worktreesRoot(argusHome), `${path.basename(repoPath)}-${caseSlug}`)
}

// --- per-repo mutex: chain promises per canonical repo path ---
// Exported so prWorktree.ts serializes against branch checkouts on the SAME map. A
// second lock map in that module would let a PR checkout and a branch checkout run
// concurrently against one repo, which is exactly what this guards.
const repoLocks = new Map<string, Promise<unknown>>()
export async function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(repoPath)
  const prev = repoLocks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  repoLocks.set(
    key,
    run.catch(() => undefined)
  )
  return run
}

export function listStoredWorkspaces(db: DatabaseSync, caseSlug: string): StoredWorkspace[] {
  const row = db.prepare(`SELECT workspaces FROM cases WHERE slug = ?`).get(caseSlug) as
    { workspaces: string } | undefined
  if (!row) throw new Error(`Unknown case: ${caseSlug}`)
  return JSON.parse(row.workspaces) as StoredWorkspace[]
}

function writeStored(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  list: StoredWorkspace[]
): void {
  db.prepare(`UPDATE cases SET workspaces = ?, updated_at = ? WHERE slug = ?`).run(
    JSON.stringify(list),
    new Date().toISOString(),
    caseSlug
  )
  const cj = path.join(caseDir(argusHome, caseSlug), 'case.json')
  if (fs.existsSync(cj)) {
    const data = JSON.parse(fs.readFileSync(cj, 'utf8'))
    data.workspaces = list
    fs.writeFileSync(cj, JSON.stringify(data, null, 2))
  }
  updateClaudeMdWorkspaces(
    argusHome,
    caseSlug,
    list.map((w) => ({ path: w.path, branch: w.branch }))
  )
}

async function describeWorkspace(
  argusHome: string,
  caseSlug: string,
  stored: StoredWorkspace
): Promise<WorkspaceInfo> {
  const wt = caseWorktreeDir(argusHome, caseSlug, stored.path)
  const worktreePath = fs.existsSync(wt) ? wt : null
  const tree = worktreePath ?? stored.path
  const currentRef = await friendlyRef(tree)
  const porcelain = await git(tree, 'status', '--porcelain')
  return { ...stored, currentRef, dirty: porcelain.length > 0, worktreePath }
}

/** Human-readable ref for the chip. On a named branch this is the branch; a
 *  detached tree (the common worktree case — tags/PRs/already-checked-out
 *  branches all detach) otherwise reports the bare string "HEAD", so resolve
 *  the exact ref (tag → "v3.16.0", PR → "pull/123/head", branch → "feature/x")
 *  and fall back to a short SHA when nothing points at the commit. */
async function friendlyRef(tree: string): Promise<string> {
  const ref = await git(tree, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (ref !== 'HEAD') return ref
  const exact = await git(tree, 'describe', '--all', '--exact-match', 'HEAD').catch(() => '')
  if (exact) return exact.replace(/^(heads|tags|remotes)\//, '')
  return git(tree, 'rev-parse', '--short', 'HEAD')
}

export async function linkWorkspace(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  repoPath: string
): Promise<WorkspaceInfo> {
  if (!getCase(db, caseSlug)) throw new Error(`Unknown case: ${caseSlug}`)
  try {
    await git(repoPath, 'rev-parse', '--git-dir')
  } catch {
    throw new Error(`Not a git repository: ${repoPath}`)
  }
  const branch = await git(repoPath, 'rev-parse', '--abbrev-ref', 'HEAD')
  let remote: string | null = null
  try {
    remote = await git(repoPath, 'remote', 'get-url', 'origin')
  } catch {
    remote = null
  }
  const stored = listStoredWorkspaces(db, caseSlug).filter((w) => w.path !== repoPath)
  const entry: StoredWorkspace = { path: repoPath, remote, branch }
  writeStored(db, argusHome, caseSlug, [...stored, entry])
  return describeWorkspace(argusHome, caseSlug, entry)
}

export interface UnlinkWorkspaceDeps {
  /**
   * Makes the case's checkout of this repository leave. Injected, not imported:
   * worktreeLifecycle.ts imports this module, and it takes the repo lock itself, so it must
   * NOT be called from inside `withRepoLock` here (the lock is not reentrant).
   */
  remove: (
    dir: string,
    opts: { force: boolean; repoPath: string }
  ) => Promise<WorktreeRemoveOutcome>
  /** The case has work in flight that may be standing in the checkout. */
  isBusy?: () => boolean
}

/**
 * Unlink a repository from a case. The checkout goes first and the link only afterwards, so a
 * refusal leaves the case exactly as it was: still linked, checkout untouched.
 *
 * This used to run `git worktree remove --force` unconditionally, which discarded whatever the
 * checkout held without a word. Now a checkout that is not clean comes back as `needs-confirm`,
 * and only a call with `force` (made after the user was asked) removes it.
 *
 * The stored links are read FIRST: an unknown case throws before anything is touched, and a
 * repository this case never linked has nothing to unlink, so nothing on disk is acted on for it.
 */
export async function unlinkWorkspace(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  repoPath: string,
  deps: UnlinkWorkspaceDeps,
  opts: { force?: boolean } = {}
): Promise<WorkspaceUnlinkResult> {
  if (!listStoredWorkspaces(db, caseSlug).some((w) => w.path === repoPath)) {
    return { unlinked: true }
  }
  const wt = caseWorktreeDir(argusHome, caseSlug, repoPath)
  if (fs.existsSync(wt)) {
    // No force past this one: while the case is working, even a confirmed discard would pull
    // the tree out from under the agent.
    if (deps.isBusy?.()) return { unlinked: false, reason: 'busy' }
    const outcome = await deps.remove(wt, { force: opts.force === true, repoPath })
    if (outcome.result === 'kept') {
      return { unlinked: false, reason: 'needs-confirm', state: outcome.state }
    }
    if (outcome.result === 'busy') return { unlinked: false, reason: 'busy' }
    if (outcome.result === 'failed') {
      return { unlinked: false, reason: 'failed', error: outcome.error }
    }
    // removed, absent, skipped: nothing of this link's is left on disk to protect.
  }
  writeStored(
    db,
    argusHome,
    caseSlug,
    listStoredWorkspaces(db, caseSlug).filter((w) => w.path !== repoPath)
  )
  return { unlinked: true }
}

export async function listWorkspaces(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string
): Promise<WorkspaceInfo[]> {
  // Each describeWorkspace is two subprocesses (rev-parse + status --porcelain) against a
  // different repo, so they have nothing to serialize on. Promise.all preserves input order.
  return Promise.all(
    listStoredWorkspaces(db, caseSlug).map((s) => describeWorkspace(argusHome, caseSlug, s))
  )
}

export async function ensureWorktree(
  argusHome: string,
  caseSlug: string,
  repoPath: string,
  ref: string
): Promise<string> {
  return withRepoLock(repoPath, async () => {
    const wt = caseWorktreeDir(argusHome, caseSlug, repoPath)
    if (fs.existsSync(wt)) {
      // Check if already at the requested ref; if so, skip switching to avoid detaching
      const current = await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')
      if (current === ref) return wt

      const [curSha, refSha] = await Promise.all([
        git(wt, 'rev-parse', 'HEAD'),
        git(wt, 'rev-parse', '--verify', `${ref}^{commit}`).catch(() => '')
      ])
      if (refSha && curSha === refSha) return wt

      await git(wt, 'switch', '--detach', ref).catch(async () => git(wt, 'switch', ref))
      return wt
    }
    fs.mkdirSync(worktreesRoot(argusHome), { recursive: true })
    try {
      await git(repoPath, 'worktree', 'add', wt, ref)
    } catch (err) {
      const msg = String(
        (err as { message?: string; stderr?: string })?.stderr ?? (err as Error)?.message ?? ''
      )
      if (/already used by worktree|already checked out/i.test(msg)) {
        // ref is checked out elsewhere (e.g. the primary checkout) — materialize
        // a detached checkout instead of stealing the branch from that worktree.
        await git(repoPath, 'worktree', 'add', '--detach', wt, ref)
      } else {
        await git(repoPath, 'fetch', '--all')
        await git(repoPath, 'worktree', 'add', wt, ref)
      }
    }
    return wt
  })
}

export async function workspaceSandboxRoots(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string
): Promise<string[]> {
  return [...listStoredWorkspaces(db, caseSlug).map((w) => w.path), worktreesRoot(argusHome)]
}

/** Auto-link the settings-default repos at case creation. Best-effort PER ENTRY:
 *  one failure (missing dir, not a git repo) warn-logs and the rest still link.
 *
 *  Sequential on purpose — NOT `Promise.all`. `linkWorkspace` is a read-modify-write of the
 *  single `cases.workspaces` JSON column (listStoredWorkspaces → writeStored), so concurrent
 *  links against one case lose all but the last write.
 *
 *  Deliberately calls `linkWorkspace` directly rather than going through the `workspaces:link`
 *  IPC handler: the handler is where `recordLink` lives, and an auto-link must never count
 *  toward the promote-to-default threshold. */
export async function autoLinkDefaultRepo(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  defaultRepos: readonly string[]
): Promise<void> {
  for (const repoPath of defaultRepos) {
    try {
      await linkWorkspace(db, argusHome, caseSlug, repoPath)
    } catch (err) {
      console.warn(
        `[workspaces] default-repo auto-link failed for ${repoPath}: ${(err as Error).message}`
      )
    }
  }
}
