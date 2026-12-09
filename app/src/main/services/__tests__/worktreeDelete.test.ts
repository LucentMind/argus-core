import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase, deleteCase } from '../caseService'
import { readDeletionAudit } from '../deletionAudit'
import { ensurePrWorktree } from '../prWorktree'
import { ensureWorktree, linkWorkspace } from '../workspaces'
import { caseWorktrees, discardDeletedCaseWorktrees } from '../worktreeLifecycle'
import { makeWorktreeFixture, type WorktreeFixture } from './worktreeFixtures'

// Every test here spawns real git several times; the defaults are tuned for in-process work.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let f: WorktreeFixture
let argusHome: string, repo: string, db: DatabaseSync

beforeEach(() => {
  f = makeWorktreeFixture()
  ;({ argusHome, repo, db } = f)
})

afterEach(() => f.cleanup())

const refusedRename = (): never => {
  throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
}

describe('deleting a case', () => {
  it('forces every owned checkout out and the audit says what was discarded', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    f.bindPr('NAV-1')
    const branchWt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x\n')

    // The order the handler uses: the owned list is read while the rows still exist.
    const owned = caseWorktrees(db, argusHome, 'NAV-1')
    deleteCase(db, argusHome, 'NAV-1')
    expect(caseWorktrees(db, argusHome, 'NAV-1')).toEqual([]) // too late to ask now
    await discardDeletedCaseWorktrees(db, argusHome, 'NAV-1', owned)

    expect(fs.existsSync(branchWt)).toBe(false)
    expect(fs.existsSync(prWt)).toBe(false)
    expect(f.isRegistered(branchWt)).toBe(false)
    expect(f.isRegistered(prWt)).toBe(false)
    expect(f.hasPrRef()).toBe(false)

    const line = readDeletionAudit(argusHome).find((e) => e.op === 'case.delete.worktrees')!
    expect(line.caseSlug).toBe('NAV-1')
    const recorded = (
      line.detail.worktrees as { name: string; removed: boolean; discarded: string | null }[]
    ).sort((a, b) => a.name.localeCompare(b.name))
    expect(recorded.map(({ name, removed, discarded }) => ({ name, removed, discarded }))).toEqual([
      { name: 'repo-NAV-1', removed: true, discarded: null },
      { name: 'repo-NAV-1-pr1', removed: true, discarded: 'dirty' }
    ])
  })

  it('completes when a checkout would not leave, and records it as still there', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const owned = caseWorktrees(db, argusHome, 'NAV-1')
    deleteCase(db, argusHome, 'NAV-1')

    const res = await discardDeletedCaseWorktrees(db, argusHome, 'NAV-1', owned, {
      rename: refusedRename
    })

    expect(res.map((r) => r.outcome.result)).toEqual(['failed'])
    expect(fs.existsSync(prWt)).toBe(true)
    const line = readDeletionAudit(argusHome).find((e) => e.op === 'case.delete.worktrees')!
    expect(line.detail.worktrees).toMatchObject([{ name: 'repo-NAV-1-pr1', removed: false }])
  })

  it('leaves a checkout whose case came back under the same slug before the discard ran', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x\n')
    const owned = caseWorktrees(db, argusHome, 'NAV-1')
    deleteCase(db, argusHome, 'NAV-1')
    // Re-created and bound again while the delete's last step was still waiting for the lock.
    createCase(db, argusHome, { slug: 'NAV-1', title: 'again' })
    f.bindPr('NAV-1')

    const res = await discardDeletedCaseWorktrees(db, argusHome, 'NAV-1', owned)

    expect(res.map((r) => r.outcome)).toEqual([{ result: 'skipped' }])
    expect(fs.readFileSync(path.join(prWt, 'note.txt'), 'utf8')).toBe('x\n')
  })

  it('writes no audit line for a case that owned no checkout', async () => {
    deleteCase(db, argusHome, 'NAV-1')
    expect(await discardDeletedCaseWorktrees(db, argusHome, 'NAV-1', [])).toEqual([])
    expect(readDeletionAudit(argusHome).some((e) => e.op === 'case.delete.worktrees')).toBe(false)
  })
})
