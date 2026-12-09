import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase } from '../caseService'
import { removeBinding } from '../prBindings'
import { worktreesRoot } from '../workspaces'
import { ensurePrWorktree } from '../prWorktree'
import { inspectWorktree, prBoundInDb, removeWorktree } from '../worktreeLifecycle'
import { git, makeWorktreeFixture, type WorktreeFixture } from './worktreeFixtures'

// Every test here spawns real git several times; the defaults are tuned for in-process work.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let f: WorktreeFixture
let argusHome: string, repo: string, db: DatabaseSync

beforeEach(() => {
  f = makeWorktreeFixture()
  ;({ argusHome, repo, db } = f)
})

afterEach(() => f.cleanup())

describe('removeWorktree', () => {
  it('removes a clean checkout, prunes its registration and leaves no trash', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(f.isRegistered(wt)).toBe(true)

    expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'removed' })

    expect(fs.existsSync(wt)).toBe(false)
    expect(f.isRegistered(wt)).toBe(false)
    expect(f.trashDirs()).toEqual([])
  })

  it('keeps a dirty checkout untouched and says why', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'note.txt'), 'work in progress\n')

    expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'kept', state: 'dirty' })

    expect(fs.readFileSync(path.join(wt, 'note.txt'), 'utf8')).toBe('work in progress\n')
    expect(f.isRegistered(wt)).toBe(true)
  })

  it('keeps a checkout holding an unreachable commit', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'fix.txt'), 'the fix\n')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'local fix')
    const sha = git(wt, 'rev-parse', 'HEAD')

    expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'kept', state: 'local-commits' })

    expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha)
  })

  it('force removes a dirty checkout', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'note.txt'), 'x\n')
    expect(await removeWorktree(argusHome, wt, { force: true })).toEqual({
      result: 'removed',
      discarded: 'dirty'
    })
    expect(fs.existsSync(wt)).toBe(false)
    expect(f.isRegistered(wt)).toBe(false)
  })

  it('a forced removal of a clean checkout reports nothing discarded', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(await removeWorktree(argusHome, wt, { force: true })).toEqual({ result: 'removed' })
  })

  it('a refused rename leaves the whole tree in place and still clean, and a retry succeeds', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const before = fs.readdirSync(wt).sort()

    const refused = await removeWorktree(argusHome, wt, {
      rename: () => {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
    })

    expect(refused.result).toBe('failed')
    expect(fs.readdirSync(wt).sort()).toEqual(before)
    expect(await inspectWorktree(wt)).toBe('clean')
    expect(f.isRegistered(wt)).toBe(true)
    expect(f.trashDirs()).toEqual([])

    expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'removed' })
    expect(fs.existsSync(wt)).toBe(false)
  })

  // The real thing the seam above stands in for. Windows refuses to rename a directory while a
  // file inside it is open; POSIX does not, so this claim is only checkable there.
  it.runIf(process.platform === 'win32')(
    'an open file handle inside the checkout refuses the removal whole (Windows)',
    async () => {
      const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
      const fd = fs.openSync(path.join(wt, 'a.txt'), 'r')
      try {
        const refused = await removeWorktree(argusHome, wt)
        expect(refused.result).toBe('failed')
        expect(fs.existsSync(path.join(wt, 'a.txt'))).toBe(true)
        expect(await inspectWorktree(wt)).toBe('clean')
      } finally {
        fs.closeSync(fd)
      }
      expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'removed' })
    }
  )

  it('does nothing when the precondition no longer holds', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(await removeWorktree(argusHome, wt, { precondition: () => false })).toEqual({
      result: 'skipped'
    })
    expect(fs.existsSync(wt)).toBe(true)
  })

  it('reports absent for a directory that is not there', async () => {
    expect(
      await removeWorktree(argusHome, path.join(worktreesRoot(argusHome), 'never-was'))
    ).toEqual({ result: 'absent' })
  })

  it('keeps a checkout whose repository is gone, and removes it only when forced', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.rmSync(repo, { recursive: true, force: true })

    expect(await removeWorktree(argusHome, wt)).toEqual({ result: 'kept', state: 'unknown' })
    expect(fs.existsSync(wt)).toBe(true)

    expect(await removeWorktree(argusHome, wt, { force: true })).toEqual({
      result: 'removed',
      discarded: 'unknown'
    })
    expect(fs.existsSync(wt)).toBe(false)
  })
})

describe('PR ref hygiene', () => {
  it('deletes refs/argus/pr/N with the last checkout once no case binds that PR', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(f.hasPrRef()).toBe(true)
    removeBinding(db, 'NAV-1', id)

    await removeWorktree(argusHome, wt, { prStillBound: prBoundInDb(db) })

    expect(f.hasPrRef()).toBe(false)
  })

  it('keeps the ref while a case still binds the PR', async () => {
    f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    await removeWorktree(argusHome, wt, { prStillBound: prBoundInDb(db) })

    expect(fs.existsSync(wt)).toBe(false)
    expect(f.hasPrRef()).toBe(true)
  })

  it('keeps the ref while another checkout of the same PR remains, so that one stays clean', async () => {
    createCase(db, argusHome, { slug: 'NAV-2', title: 'two' })
    const first = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const second = await ensurePrWorktree(argusHome, 'NAV-2', repo, 1)
    // No bindings at all: both are orphans, and only the ref makes either of them clean.

    expect(await removeWorktree(argusHome, first, { prStillBound: prBoundInDb(db) })).toEqual({
      result: 'removed'
    })
    expect(f.hasPrRef()).toBe(true)
    expect(await inspectWorktree(second)).toBe('clean')

    expect(await removeWorktree(argusHome, second, { prStillBound: prBoundInDb(db) })).toEqual({
      result: 'removed'
    })
    expect(f.hasPrRef()).toBe(false)
  })

  it('leaves PR refs alone when the caller does not ask', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    await removeWorktree(argusHome, wt)
    expect(f.hasPrRef()).toBe(true)
  })
})
