import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { archiveCase, restoreCase } from '../caseArchive'
import { resetFreezeRegistryForTests } from '../caseFreeze'
import { readDeletionAudit } from '../deletionAudit'
import { createImmediateQueue } from '../ingestQueue'
import { materializePrBindings, type PrMaterializer } from '../prBindings'
import { ensurePrWorktree } from '../prWorktree'
import { ensureWorktree, linkWorkspace } from '../workspaces'
import { caseWorktrees, releaseWorktrees } from '../worktreeLifecycle'
import { git, makeWorktreeFixture, type WorktreeFixture } from './worktreeFixtures'

// Every test here spawns real git several times; the defaults are tuned for in-process work.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let f: WorktreeFixture
let argusHome: string, repo: string, db: DatabaseSync

beforeEach(() => {
  f = makeWorktreeFixture()
  ;({ argusHome, repo, db } = f)
})

afterEach(() => {
  resetFreezeRegistryForTests()
  f.cleanup()
})

const refusedRename = (): never => {
  throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
}

describe('an archived case checks nothing out', () => {
  it('materializePrBindings is a no-op while the case is archived', async () => {
    f.bindPr('NAV-1')
    const materialize = vi.fn<PrMaterializer>(async () => '/wt')

    // Control first: the same call on a live case DOES materialize.
    await materializePrBindings(db, argusHome, 'NAV-1', materialize)
    expect(materialize).toHaveBeenCalledTimes(1)

    db.prepare(`UPDATE cases SET archived_at = ? WHERE slug = ?`).run(
      new Date().toISOString(),
      'NAV-1'
    )
    await materializePrBindings(db, argusHome, 'NAV-1', materialize)
    expect(materialize).toHaveBeenCalledTimes(1)
  })
})

describe('archiving a case', () => {
  // What main/index.ts binds.
  const release = (slug: string): ReturnType<typeof releaseWorktrees> =>
    releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, slug), { measure: true })

  it('removes the clean checkout, keeps the one holding work, and restore finds it intact', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    f.bindPr('NAV-1')
    const branchWt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const work = Buffer.from([0, 1, 2, 250, 251, 252, 10, 13])
    fs.writeFileSync(path.join(prWt, 'work.bin'), work)

    const res = await archiveCase(
      db,
      argusHome,
      'NAV-1',
      { argusVersion: '0.0.0-test' },
      { releaseWorktrees: release }
    )

    expect(res.worktreesRemoved).toBe(1)
    expect(res.worktreeBytesFreed).toBeGreaterThan(0)
    expect(res.worktreesKept).toEqual([{ name: 'repo-NAV-1-pr1', state: 'dirty' }])
    expect(fs.existsSync(branchWt)).toBe(false)
    expect(f.isRegistered(branchWt)).toBe(false)
    expect(
      readDeletionAudit(argusHome).find((e) => e.op === 'case.archive.worktrees')?.detail
    ).toEqual({
      worktreesRemoved: 1,
      worktreeBytesFreed: res.worktreeBytesFreed,
      worktreesKept: [{ name: 'repo-NAV-1-pr1', state: 'dirty' }]
    })
    // Still the archived case's own, not an orphan the next launch would look at.
    expect(caseWorktrees(db, argusHome, 'NAV-1').map((e) => e.name)).toEqual(['repo-NAV-1-pr1'])

    await restoreCase(db, argusHome, 'NAV-1', createImmediateQueue(db, argusHome))

    expect(fs.readFileSync(path.join(prWt, 'work.bin')).equals(work)).toBe(true)
  })

  it('a removed PR checkout stays away while archived and returns after a restore', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const head = git(prWt, 'rev-parse', 'HEAD')
    const materialize: PrMaterializer = (b) =>
      ensurePrWorktree(argusHome, 'NAV-1', b.repoPath!, b.number)

    await archiveCase(
      db,
      argusHome,
      'NAV-1',
      { argusVersion: '0.0.0-test' },
      { releaseWorktrees: release }
    )
    expect(fs.existsSync(prWt)).toBe(false)

    await materializePrBindings(db, argusHome, 'NAV-1', materialize) // review-mode entry
    expect(fs.existsSync(prWt)).toBe(false)

    await restoreCase(db, argusHome, 'NAV-1', createImmediateQueue(db, argusHome))
    await materializePrBindings(db, argusHome, 'NAV-1', materialize)
    expect(git(prWt, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('completes when a checkout would not leave, and says which', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const res = await archiveCase(
      db,
      argusHome,
      'NAV-1',
      { argusVersion: '0.0.0-test' },
      {
        releaseWorktrees: (slug) =>
          releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, slug), {
            measure: true,
            rename: refusedRename
          })
      }
    )

    expect(res.worktreesRemoved).toBe(0)
    expect(res.worktreesKept).toEqual([{ name: 'repo-NAV-1-pr1', state: 'failed' }])
    expect(fs.existsSync(prWt)).toBe(true)
  })
})

describe('archiving a case: the seam itself', () => {
  it('a release that throws does not fail the archive', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const res = await archiveCase(
      db,
      argusHome,
      'NAV-1',
      { argusVersion: '0.0.0-test' },
      {
        releaseWorktrees: async () => {
          throw new Error('boom')
        }
      }
    )

    expect(res.worktreesRemoved).toBe(0)
    expect(res.worktreeBytesFreed).toBe(0)
    expect(res.worktreesKept).toEqual([])
    expect(fs.existsSync(prWt)).toBe(true)
    expect(
      (
        db.prepare(`SELECT archived_at FROM cases WHERE slug = 'NAV-1'`).get() as {
          archived_at: string | null
        }
      ).archived_at
    ).toBeTruthy()
  })

  it('runs only after the case is archived, and is handed the slug', async () => {
    let archivedWhenCalled: unknown = 'never called'
    const seam = vi.fn(async (slug: string) => {
      archivedWhenCalled = (
        db.prepare(`SELECT archived_at FROM cases WHERE slug = ?`).get(slug) as {
          archived_at: string | null
        }
      ).archived_at
      return []
    })

    await archiveCase(
      db,
      argusHome,
      'NAV-1',
      { argusVersion: '0.0.0-test' },
      {
        releaseWorktrees: seam
      }
    )

    expect(seam).toHaveBeenCalledExactlyOnceWith('NAV-1')
    expect(archivedWhenCalled).toBeTruthy()
    // Nothing left and nothing kept: no line worth writing.
    expect(readDeletionAudit(argusHome).some((e) => e.op === 'case.archive.worktrees')).toBe(false)
  })

  it('without the seam, checkouts are not touched at all', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const res = await archiveCase(db, argusHome, 'NAV-1', { argusVersion: '0.0.0-test' })

    expect(fs.existsSync(prWt)).toBe(true)
    expect(res.worktreesRemoved).toBe(0)
    expect(res.worktreesKept).toEqual([])
  })
})
