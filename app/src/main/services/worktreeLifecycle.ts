import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { caseWorktreeDir, worktreesRoot } from './workspaces'
import { casePrWorktreeDir, type GitRunner } from './prWorktree'
import type { WorktreeState } from '../../shared/worktrees'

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
