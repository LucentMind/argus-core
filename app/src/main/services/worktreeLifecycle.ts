import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { caseWorktreeDir, withRepoLock, worktreesRoot } from './workspaces'
import { casePrWorktreeDir, type GitRunner } from './prWorktree'
import { appendDeletionAudit } from './deletionAudit'
import type {
  WorktreeListItem,
  WorktreeReleaseResult,
  WorktreeRemoveOutcome,
  WorktreeState
} from '../../shared/worktrees'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 60_000

const realGit: GitRunner = async (cwd, args, timeoutMs) => {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: timeoutMs ?? GIT_TIMEOUT_MS })
  return stdout.trim()
}

/** Debris prefix. A `.trash-*` directory is a checkout that was renamed out of the way and
 *  whose deletion did not finish; nothing refers to it, so it is removable on sight. */
export const TRASH_PREFIX = '.trash-'

export type WorktreeOwner =
  | { caseSlug: string; kind: 'branch'; repoPath: string }
  | { caseSlug: string; kind: 'pr'; repoPath: string; prNumber: number }

export interface WorktreeEntry {
  /** Directory name under `worktrees/`. */
  name: string
  dir: string
  /** Empty for an orphan. */
  owners: WorktreeOwner[]
}

/**
 * Every directory name a case is entitled to, derived FORWARD from the rows with the same two
 * naming functions that create the directories. Nothing here, or anywhere else, splits a
 * directory name to guess a slug: `<repo>-<slug>-pr<N>` is ambiguous in two known ways, and a
 * name this function produced itself cannot be misread.
 */
export function expectedWorktrees(
  db: DatabaseSync,
  argusHome: string
): Map<string, WorktreeOwner[]> {
  const out = new Map<string, WorktreeOwner[]>()
  const add = (dir: string, owner: WorktreeOwner): void => {
    const name = path.basename(dir)
    const list = out.get(name)
    if (list) list.push(owner)
    else out.set(name, [owner])
  }
  const cases = db.prepare(`SELECT slug, workspaces FROM cases`).all() as unknown as {
    slug: string
    workspaces: string
  }[]
  for (const c of cases) {
    let stored: { path?: unknown }[] = []
    try {
      const parsed: unknown = JSON.parse(c.workspaces)
      if (Array.isArray(parsed)) stored = parsed as { path?: unknown }[]
    } catch {
      // A corrupt workspaces column owns nothing. The directory then reads as an orphan, and an
      // orphan is only ever removed when it is clean, so this cannot destroy work.
    }
    for (const w of stored) {
      if (typeof w.path !== 'string' || w.path === '') continue
      add(caseWorktreeDir(argusHome, c.slug, w.path), {
        caseSlug: c.slug,
        kind: 'branch',
        repoPath: w.path
      })
    }
  }
  const bindings = db
    .prepare(
      `SELECT c.slug AS slug, b.repo_path AS repo_path, b.number AS number
         FROM pr_bindings b JOIN cases c ON c.id = b.case_id
        WHERE b.repo_path IS NOT NULL`
    )
    .all() as unknown as { slug: string; repo_path: string; number: number }[]
  for (const b of bindings) {
    add(casePrWorktreeDir(argusHome, b.slug, b.repo_path, Number(b.number)), {
      caseSlug: b.slug,
      kind: 'pr',
      repoPath: b.repo_path,
      prNumber: Number(b.number)
    })
  }
  return out
}

function readRoot(argusHome: string): fs.Dirent[] {
  try {
    return fs.readdirSync(worktreesRoot(argusHome), { withFileTypes: true })
  } catch {
    return []
  }
}

/** Every checkout directory on disk, with whoever owns it. Dot-prefixed entries are never
 *  checkouts: `.trash-*` is this module's own debris. */
export function listWorktrees(db: DatabaseSync, argusHome: string): WorktreeEntry[] {
  const expected = expectedWorktrees(db, argusHome)
  return readRoot(argusHome)
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({
      name: e.name,
      dir: path.join(worktreesRoot(argusHome), e.name),
      owners: expected.get(e.name) ?? []
    }))
}

/** The on-disk checkouts this case owns AND no other case also claims. A name two cases map to
 *  (the naming collisions) is left alone by anything acting for just one of them. */
export function caseWorktrees(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string
): WorktreeEntry[] {
  return listWorktrees(db, argusHome).filter(
    (e) => e.owners.length > 0 && e.owners.every((o) => o.caseSlug === caseSlug)
  )
}

/**
 * What removing this checkout would lose.
 *
 * `local-commits` is why this exists instead of leaning on git's own refusal: plain
 * `git worktree remove` protects modified and untracked files and nothing else. It removes a
 * detached checkout holding a commit no ref reaches without complaint, and every PR checkout is
 * detached. Ignored files do not count: build output is disposable.
 */
export async function inspectWorktree(
  dir: string,
  deps: { run?: GitRunner } = {}
): Promise<WorktreeState> {
  const run = deps.run ?? realGit
  // Without its own `.git` this is not a checkout, and git would walk UP and answer for
  // whatever repository happens to contain the data root.
  if (!fs.existsSync(path.join(dir, '.git'))) return 'unknown'
  try {
    if ((await run(dir, ['status', '--porcelain'])) !== '') return 'dirty'
    const ref = await run(dir, [
      'for-each-ref',
      '--contains',
      'HEAD',
      '--count=1',
      '--format=%(refname)'
    ])
    return ref === '' ? 'local-commits' : 'clean'
  } catch {
    return 'unknown'
  }
}

// — removal —

/** The repository a checkout was made from, or null when git cannot say (moved, deleted). */
async function sourceRepoOf(dir: string, run: GitRunner): Promise<string | null> {
  if (!fs.existsSync(path.join(dir, '.git'))) return null
  try {
    const common = await run(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (common === '') return null
    return path.basename(common) === '.git' ? path.dirname(common) : common
  } catch {
    return null
  }
}

export interface RemoveWorktreeOptions {
  /** Remove whatever the verdict says. Only ever set after the user was told what is lost. */
  force?: boolean
  /** The source repository when the caller knows it (an owned checkout). It is the lock key,
   *  and it must be the same string `ensureWorktree` locks on. Derived from git when absent. */
  repoPath?: string
  /** Re-checked INSIDE the repo lock. False means the world changed and nothing is touched. */
  precondition?: () => boolean
  /** Whether any case still binds PR `prNumber` of `repoPath`. Absent means leave PR refs alone. */
  prStillBound?: (repoPath: string, prNumber: number) => boolean
  run?: GitRunner
  /** Seam for the one failure no test can produce portably. */
  rename?: (from: string, to: string) => void
}

const PR_REF = /^refs\/argus\/pr\/(\d+)$/

/**
 * Make one checkout leave. Rename first: a directory rename fails WHOLE when anything holds the
 * tree (EPERM for an open file, EBUSY for a process standing in it), leaving a tree that still
 * reads clean. Deleting in place can stop halfway, and the half-deleted tree then reads as
 * dirty for ever after.
 */
export async function removeWorktree(
  argusHome: string,
  dir: string,
  opts: RemoveWorktreeOptions = {}
): Promise<WorktreeRemoveOutcome> {
  const run = opts.run ?? realGit
  if (!fs.existsSync(dir)) return { result: 'absent' }
  const repo = opts.repoPath ?? (await sourceRepoOf(dir, run))

  const work = async (): Promise<WorktreeRemoveOutcome> => {
    if (opts.precondition && !opts.precondition()) return { result: 'skipped' }
    if (!fs.existsSync(dir)) return { result: 'absent' }
    // Taken even when forcing, so a forced removal can say what it took with it.
    const state = await inspectWorktree(dir, { run })
    if (state !== 'clean' && !opts.force) return { result: 'kept', state }
    // Before the rename, while HEAD can still be read: which of OUR pr refs sit on this HEAD.
    let prRefs: string[] = []
    if (repo && opts.prStillBound) {
      prRefs = await run(dir, [
        'for-each-ref',
        '--points-at',
        'HEAD',
        '--format=%(refname)',
        'refs/argus/pr/'
      ])
        .then((out) => out.split('\n').filter((l) => PR_REF.test(l)))
        .catch(() => [])
    }
    const trash = path.join(
      worktreesRoot(argusHome),
      `${TRASH_PREFIX}${path.basename(dir)}-${crypto.randomBytes(4).toString('hex')}`
    )
    try {
      ;(opts.rename ?? fs.renameSync)(dir, trash)
    } catch (err) {
      return { result: 'failed', error: (err as Error).message }
    }
    if (repo) {
      await run(repo, ['worktree', 'prune']).catch((err) =>
        console.warn(`[worktrees] prune in ${repo} failed:`, err)
      )
      for (const ref of prRefs) await dropPrRef(repo, ref, opts.prStillBound!, run)
    }
    try {
      fs.rmSync(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch (err) {
      // Debris by construction; the boot sweep removes every `.trash-*`.
      console.warn(`[worktrees] left ${path.basename(trash)} for the next launch:`, err)
    }
    return state === 'clean' ? { result: 'removed' } : { result: 'removed', discarded: state }
  }

  return repo ? withRepoLock(repo, work) : work()
}

/**
 * Delete `refs/argus/pr/<N>` once nothing needs it: no case binds that PR, and no remaining
 * checkout of this repository sits on it. The second half matters. Two orphans of one PR both
 * read clean BECAUSE of this ref; dropping it with the first would turn the second into
 * `local-commits` and strand it.
 */
async function dropPrRef(
  repo: string,
  ref: string,
  stillBound: (repoPath: string, prNumber: number) => boolean,
  run: GitRunner
): Promise<void> {
  const n = Number(PR_REF.exec(ref)![1])
  try {
    if (stillBound(repo, n)) return
    const sha = await run(repo, ['rev-parse', '--verify', `${ref}^{commit}`])
    const listing = await run(repo, ['worktree', 'list', '--porcelain'])
    const inUse = listing.split('\n').some((l) => l.trim() === `HEAD ${sha}`)
    if (!inUse) await run(repo, ['update-ref', '-d', ref])
  } catch (err) {
    console.warn(`[worktrees] could not tidy ${ref} in ${repo}:`, err)
  }
}

/** Same repository? Stored paths and git's answers differ in separators and, on Windows, in
 *  drive-letter and folder case. */
export function sameRepoPath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = path.resolve(p)
    return process.platform === 'win32' ? r.toLowerCase() : r
  }
  return norm(a) === norm(b)
}

/** `prStillBound` backed by the bindings table. */
export function prBoundInDb(db: DatabaseSync): (repoPath: string, prNumber: number) => boolean {
  return (repoPath, prNumber) => {
    const rows = db
      .prepare(`SELECT repo_path FROM pr_bindings WHERE number = ? AND repo_path IS NOT NULL`)
      .all(prNumber) as unknown as { repo_path: string }[]
    return rows.some((r) => sameRepoPath(r.repo_path, repoPath))
  }
}

// — release and sizes —

/** Bytes under a checkout. Symlinks are counted as links, never followed. */
export async function worktreeBytes(dir: string): Promise<number> {
  let total = 0
  const walk = async (d: string): Promise<void> => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else {
        try {
          total += (await fs.promises.lstat(p)).size
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
  await walk(dir)
  return total
}

export interface ReleaseOptions {
  force?: boolean
  /** Measure each checkout before it leaves. Costs a full walk, so off unless a number is shown. */
  measure?: boolean
  /** The owning case has work in flight: report `busy` and touch nothing. */
  isBusy?: () => boolean
  /** Act only on a checkout no row owns, re-checked inside the repo lock (`skipped` otherwise).
   *  For callers that just dropped a row and must not race the same row coming back. */
  ifUnowned?: boolean
  run?: GitRunner
  rename?: (from: string, to: string) => void
}

/** Ask a set of checkouts to leave. Never throws; one outcome per entry. */
export async function releaseWorktrees(
  db: DatabaseSync,
  argusHome: string,
  entries: WorktreeEntry[],
  opts: ReleaseOptions = {}
): Promise<WorktreeReleaseResult[]> {
  const out: WorktreeReleaseResult[] = []
  for (const e of entries) {
    if (opts.isBusy?.()) {
      out.push({ name: e.name, outcome: { result: 'busy' }, bytes: null })
      continue
    }
    let bytes: number | null = null
    let outcome: WorktreeRemoveOutcome
    try {
      if (opts.measure) bytes = await worktreeBytes(e.dir)
      outcome = await removeWorktree(argusHome, e.dir, {
        force: opts.force,
        repoPath: e.owners[0]?.repoPath,
        precondition: opts.ifUnowned
          ? () => !expectedWorktrees(db, argusHome).has(e.name)
          : undefined,
        prStillBound: prBoundInDb(db),
        run: opts.run,
        rename: opts.rename
      })
    } catch (err) {
      outcome = { result: 'failed', error: (err as Error).message }
    }
    out.push({ name: e.name, outcome, bytes: outcome.result === 'removed' ? bytes : null })
  }
  return out
}

/** Summed size of the checkouts archiving this case would actually free: its clean ones. */
export async function caseWorktreeBytes(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  deps: { run?: GitRunner } = {}
): Promise<number> {
  let total = 0
  for (const e of caseWorktrees(db, argusHome, caseSlug)) {
    if ((await inspectWorktree(e.dir, deps)) === 'clean') total += await worktreeBytes(e.dir)
  }
  return total
}

export interface SweepPlan {
  /** Absolute `.trash-*` directories present at boot. */
  trash: string[]
  /** Absolute orphan checkout directories present at boot. */
  orphans: string[]
}

/**
 * Phase 1 of the boot sweep. Synchronous and cheap (one readdir, two queries), and it deletes
 * nothing. SAFE ONLY AT STARTUP, before the IPC handlers register: taking the trash list here is
 * what makes it debris by construction, because no removal of this process can have started.
 */
export function planWorktreeSweep(db: DatabaseSync, argusHome: string): SweepPlan {
  const root = worktreesRoot(argusHome)
  const trash = readRoot(argusHome)
    .filter((e) => e.isDirectory() && e.name.startsWith(TRASH_PREFIX))
    .map((e) => path.join(root, e.name))
  const orphans = listWorktrees(db, argusHome)
    .filter((e) => e.owners.length === 0)
    .map((e) => e.dir)
  return { trash, orphans }
}

/** Phase 2: off the startup path. Clean orphans leave; the rest stay for the Settings list. */
export async function runWorktreeSweep(
  db: DatabaseSync,
  argusHome: string,
  plan: SweepPlan,
  deps: { run?: GitRunner } = {}
): Promise<{ trashRemoved: number; orphansRemoved: number; orphansKept: number }> {
  let trashRemoved = 0
  for (const t of plan.trash) {
    try {
      fs.rmSync(t, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      trashRemoved++
    } catch (err) {
      console.warn(`[worktrees] could not remove ${path.basename(t)}:`, err)
    }
  }
  let orphansRemoved = 0
  let orphansKept = 0
  for (const dir of plan.orphans) {
    const name = path.basename(dir)
    let outcome: WorktreeRemoveOutcome
    try {
      outcome = await removeWorktree(argusHome, dir, {
        // Ownership again, inside the repo lock: a PR linked to the same case while this walk
        // is still going writes its binding row before its checkout starts.
        precondition: () => !expectedWorktrees(db, argusHome).has(name),
        prStillBound: prBoundInDb(db),
        run: deps.run
      })
    } catch (err) {
      outcome = { result: 'failed', error: (err as Error).message }
    }
    if (outcome.result === 'removed') orphansRemoved++
    else if (outcome.result !== 'absent' && outcome.result !== 'skipped') orphansKept++
  }
  return { trashRemoved, orphansRemoved, orphansKept }
}

/** Whether a case has work in flight that may be standing in one of its checkouts. */
export type CaseBusy = (caseSlug: string) => boolean

/**
 * The checkout called `name`, or null. `name` comes from a renderer, and it is never joined
 * onto a path: it is only ever COMPARED with the names `listWorktrees` read off the directory.
 * So a path, a `..`, or this module's own `.trash-*` debris cannot match anything.
 */
export function findWorktree(
  db: DatabaseSync,
  argusHome: string,
  name: string
): WorktreeEntry | null {
  return listWorktrees(db, argusHome).find((e) => e.name === name) ?? null
}

/** Each entry with its verdict and whether an owning case is busy. One `git status` apiece. */
export async function describeWorktrees(
  entries: WorktreeEntry[],
  deps: { isCaseBusy?: CaseBusy; run?: GitRunner } = {}
): Promise<WorktreeListItem[]> {
  return Promise.all(
    entries.map(async (e) => {
      const caseSlugs = [...new Set(e.owners.map((o) => o.caseSlug))]
      return {
        name: e.name,
        caseSlugs,
        state: await inspectWorktree(e.dir, { run: deps.run }),
        busy: caseSlugs.some((s) => deps.isCaseBusy?.(s) ?? false)
      }
    })
  )
}

/** Remove one checkout by name, for the surfaces where the user points at a row. */
export async function removeNamedWorktree(
  db: DatabaseSync,
  argusHome: string,
  name: string,
  opts: { force?: boolean; isCaseBusy?: CaseBusy; run?: GitRunner } = {}
): Promise<WorktreeRemoveOutcome> {
  const entry = findWorktree(db, argusHome, name)
  if (!entry) return { result: 'absent' }
  const [res] = await releaseWorktrees(db, argusHome, [entry], {
    force: opts.force,
    isBusy: () => entry.owners.some((o) => opts.isCaseBusy?.(o.caseSlug) ?? false),
    run: opts.run
  })
  return res.outcome
}

// — letting go while a row still exists —

/**
 * `removeWorktree` for a checkout a case is letting go of while its own row still exists (a
 * repository being unlinked). It acts only when no OTHER row also maps to the directory name:
 * a name two cases share is not either one's to remove alone.
 */
export function removeSoleOwnedWorktree(
  db: DatabaseSync,
  argusHome: string,
  dir: string,
  opts: Pick<RemoveWorktreeOptions, 'force' | 'repoPath' | 'run' | 'rename'> = {}
): Promise<WorktreeRemoveOutcome> {
  const name = path.basename(dir)
  return removeWorktree(argusHome, dir, {
    ...opts,
    precondition: () => (expectedWorktrees(db, argusHome).get(name) ?? []).length <= 1,
    prStillBound: prBoundInDb(db)
  })
}

// — deleting a case —

/**
 * The last step of deleting a case: its checkouts go, forced, and the audit says what went.
 * `owned` MUST have been computed before `deleteCase` ran. Afterwards no row says what the case
 * owned, and the same directories read as orphans.
 */
export async function discardDeletedCaseWorktrees(
  db: DatabaseSync,
  argusHome: string,
  caseSlug: string,
  owned: WorktreeEntry[],
  deps: { run?: GitRunner; rename?: (from: string, to: string) => void } = {}
): Promise<WorktreeReleaseResult[]> {
  if (owned.length === 0) return []
  const results = await releaseWorktrees(db, argusHome, owned, {
    force: true,
    measure: true,
    run: deps.run,
    rename: deps.rename
  })
  try {
    appendDeletionAudit(argusHome, 'case.delete.worktrees', caseSlug, {
      worktrees: results.map((r) => ({
        name: r.name,
        left: r.outcome.result === 'removed',
        // What a forced removal took with it; null when the checkout was clean.
        discarded: r.outcome.result === 'removed' ? (r.outcome.discarded ?? null) : null,
        bytes: r.bytes,
        ...(r.outcome.result === 'failed' ? { error: r.outcome.error } : {})
      }))
    })
  } catch (err) {
    console.warn(`[worktrees] deletion audit for ${caseSlug} failed:`, err)
  }
  return results
}
