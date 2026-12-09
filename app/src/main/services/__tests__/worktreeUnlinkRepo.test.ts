import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase } from '../caseService'
import { ensurePrWorktree } from '../prWorktree'
import {
  ensureWorktree,
  linkWorkspace,
  listStoredWorkspaces,
  unlinkWorkspace,
  type UnlinkWorkspaceDeps
} from '../workspaces'
import { removeSoleOwnedWorktree } from '../worktreeLifecycle'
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

describe('unlinking a repository', () => {
  // What main/index.ts binds: the real removal, which takes the repo lock itself.
  const deps = (over: Partial<UnlinkWorkspaceDeps> = {}): UnlinkWorkspaceDeps => ({
    remove: (dir, o) => removeSoleOwnedWorktree(db, argusHome, dir, o),
    ...over
  })

  it('removes a clean checkout and drops the link', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')

    expect(await unlinkWorkspace(db, argusHome, 'NAV-1', repo, deps())).toEqual({ unlinked: true })

    expect(fs.existsSync(wt)).toBe(false)
    expect(f.isRegistered(wt)).toBe(false)
    expect(listStoredWorkspaces(db, 'NAV-1')).toEqual([])
  })

  it('refuses a checkout with uncommitted work, leaving the link and the work as they were', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    fs.writeFileSync(path.join(wt, 'note.txt'), 'work in progress\n')

    expect(await unlinkWorkspace(db, argusHome, 'NAV-1', repo, deps())).toEqual({
      unlinked: false,
      reason: 'needs-confirm',
      state: 'dirty'
    })

    expect(fs.readFileSync(path.join(wt, 'note.txt'), 'utf8')).toBe('work in progress\n')
    expect(listStoredWorkspaces(db, 'NAV-1')).toHaveLength(1)
  })

  it('the confirmed retry forces the checkout out and unlinks', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    fs.writeFileSync(path.join(wt, 'note.txt'), 'x\n')

    expect(await unlinkWorkspace(db, argusHome, 'NAV-1', repo, deps(), { force: true })).toEqual({
      unlinked: true
    })

    expect(fs.existsSync(wt)).toBe(false)
    expect(listStoredWorkspaces(db, 'NAV-1')).toEqual([])
  })

  it('offers no force while the case has work in flight', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    const remove = vi.fn(deps().remove)

    expect(
      await unlinkWorkspace(
        db,
        argusHome,
        'NAV-1',
        repo,
        { remove, isBusy: () => true },
        {
          force: true
        }
      )
    ).toEqual({ unlinked: false, reason: 'busy' })

    expect(remove).not.toHaveBeenCalled()
    expect(fs.existsSync(wt)).toBe(true)
    expect(listStoredWorkspaces(db, 'NAV-1')).toHaveLength(1)
  })

  it('stays linked when the checkout would not leave', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')

    const res = await unlinkWorkspace(
      db,
      argusHome,
      'NAV-1',
      repo,
      deps({
        remove: (dir, o) =>
          removeSoleOwnedWorktree(db, argusHome, dir, { ...o, rename: refusedRename })
      })
    )

    expect(res).toMatchObject({ unlinked: false, reason: 'failed' })
    expect(fs.existsSync(wt)).toBe(true)
    expect(listStoredWorkspaces(db, 'NAV-1')).toHaveLength(1)
  })

  it('just drops the link when the case never checked the repository out', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    const remove = vi.fn(deps().remove)

    expect(await unlinkWorkspace(db, argusHome, 'NAV-1', repo, { remove })).toEqual({
      unlinked: true
    })

    expect(remove).not.toHaveBeenCalled()
    expect(listStoredWorkspaces(db, 'NAV-1')).toEqual([])
  })
})

describe('unlinking a repository whose checkout name another case shares', () => {
  it('drops the link and leaves the directory, which is not its alone to remove', async () => {
    // Case `NAV-1-pr1`'s branch checkout and case `NAV-1`'s PR 1 share one directory name.
    createCase(db, argusHome, { slug: 'NAV-1-pr1', title: 'collides' })
    await linkWorkspace(db, argusHome, 'NAV-1-pr1', repo)
    f.bindPr('NAV-1')
    const shared = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    expect(
      await unlinkWorkspace(
        db,
        argusHome,
        'NAV-1-pr1',
        repo,
        { remove: (dir, o) => removeSoleOwnedWorktree(db, argusHome, dir, o) },
        { force: true }
      )
    ).toEqual({ unlinked: true })

    expect(fs.existsSync(shared)).toBe(true)
    expect(listStoredWorkspaces(db, 'NAV-1-pr1')).toEqual([])
  })
})
