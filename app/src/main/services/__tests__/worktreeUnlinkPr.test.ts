import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase } from '../caseService'
import { getBinding, type PrMaterializer } from '../prBindings'
import { linkPrForCase, unlinkPrForCase, type LinkPrForCaseDeps } from '../prLink'
import { ensurePrWorktree } from '../prWorktree'
import { linkWorkspace } from '../workspaces'
import { caseWorktrees, listWorktrees, releaseWorktrees } from '../worktreeLifecycle'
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

describe('unlinking a pull request', () => {
  let broadcast: ReturnType<typeof vi.fn<(slug: string) => void>>
  const deps = (
    over: { busy?: boolean; release?: LinkPrForCaseDeps['release'] } = {}
  ): Pick<LinkPrForCaseDeps, 'db' | 'argusHome' | 'release' | 'broadcast'> => ({
    db,
    argusHome,
    broadcast,
    // What main/index.ts binds.
    release:
      over.release ??
      ((entry) =>
        releaseWorktrees(db, argusHome, [entry], {
          ifUnowned: true,
          isBusy: () => over.busy === true
        }).then(([r]) => r.outcome))
  })

  beforeEach(() => {
    broadcast = vi.fn<(slug: string) => void>()
  })

  it('a clean checkout leaves with the binding, and the PR ref goes with it', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    expect(await unlinkPrForCase(deps(), 'NAV-1', id)).toEqual({
      removed: true,
      checkout: { name: 'repo-NAV-1-pr1', outcome: { result: 'removed' } }
    })

    expect(getBinding(db, 'NAV-1')).toBeNull()
    expect(fs.existsSync(wt)).toBe(false)
    expect(f.isRegistered(wt)).toBe(false)
    expect(f.hasPrRef()).toBe(false)
    expect(broadcast).toHaveBeenCalledWith('NAV-1')
  })

  it('a checkout with uncommitted work is kept, reported, and becomes an orphan', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'note.txt'), 'work in progress\n')

    expect(await unlinkPrForCase(deps(), 'NAV-1', id)).toEqual({
      removed: true,
      checkout: { name: 'repo-NAV-1-pr1', outcome: { result: 'kept', state: 'dirty' } }
    })

    expect(getBinding(db, 'NAV-1')).toBeNull() // the unlink itself never waits on the checkout
    expect(fs.readFileSync(path.join(wt, 'note.txt'), 'utf8')).toBe('work in progress\n')
    expect(listWorktrees(db, argusHome)).toEqual([{ name: 'repo-NAV-1-pr1', dir: wt, owners: [] }])
  })

  it('a checkout holding a commit no branch keeps is kept', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'fix.txt'), 'the fix\n')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'local fix')

    const res = await unlinkPrForCase(deps(), 'NAV-1', id)

    expect(res.checkout?.outcome).toEqual({ result: 'kept', state: 'local-commits' })
    expect(fs.existsSync(path.join(wt, 'fix.txt'))).toBe(true)
  })

  it('reports busy and leaves the checkout while the case is working', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const res = await unlinkPrForCase(deps({ busy: true }), 'NAV-1', id)

    expect(res).toEqual({
      removed: true,
      checkout: { name: 'repo-NAV-1-pr1', outcome: { result: 'busy' } }
    })
    expect(fs.existsSync(wt)).toBe(true)
  })

  it('has no checkout to report when the PR was never checked out', async () => {
    const id = f.bindPr('NAV-1')
    expect(await unlinkPrForCase(deps(), 'NAV-1', id)).toEqual({ removed: true, checkout: null })
  })

  it('does nothing for a binding id the case does not have', async () => {
    f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    expect(await unlinkPrForCase(deps(), 'NAV-1', 9999)).toEqual({ removed: false, checkout: null })

    expect(getBinding(db, 'NAV-1')?.number).toBe(1)
    expect(fs.existsSync(wt)).toBe(true)
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('still unlinks when releasing the checkout blows up', async () => {
    const id = f.bindPr('NAV-1')
    await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const release = vi.fn(async () => {
      throw new Error('boom')
    })

    const res = await unlinkPrForCase(deps({ release }), 'NAV-1', id)

    expect(res).toEqual({
      removed: true,
      checkout: { name: 'repo-NAV-1-pr1', outcome: { result: 'failed', error: 'boom' } }
    })
    expect(getBinding(db, 'NAV-1')).toBeNull()
  })

  it('leaves a directory another case also maps to', async () => {
    // Case `NAV-1-pr1`'s branch checkout and case `NAV-1`'s PR 1 share one directory name.
    createCase(db, argusHome, { slug: 'NAV-1-pr1', title: 'collides' })
    await linkWorkspace(db, argusHome, 'NAV-1-pr1', repo)
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    expect(await unlinkPrForCase(deps(), 'NAV-1', id)).toEqual({ removed: true, checkout: null })
    expect(fs.existsSync(wt)).toBe(true)
  })
})

describe('linking a different pull request', () => {
  const materialize: PrMaterializer = (b) =>
    ensurePrWorktree(argusHome, 'NAV-1', b.repoPath!, b.number)
  const deps = (): LinkPrForCaseDeps => ({
    db,
    argusHome,
    materialize,
    broadcast: vi.fn(),
    release: (entry) =>
      releaseWorktrees(db, argusHome, [entry], { ifUnowned: true }).then(([r]) => r.outcome)
  })

  beforeEach(() => {
    // A second PR to switch to, and a remote that parses as acme/widget so the binding finds
    // the local clone (the fixture's real remote is a filesystem path).
    git(f.origin, 'update-ref', 'refs/pull/2/head', git(f.origin, 'rev-parse', 'main'))
    db.prepare(`UPDATE cases SET workspaces = ? WHERE slug = ?`).run(
      JSON.stringify([
        { path: repo, remote: 'https://github.com/acme/widget.git', branch: 'main' }
      ]),
      'NAV-1'
    )
  })

  it('releases the checkout of the PR it replaced', async () => {
    f.bindPr('NAV-1', 1)
    const first = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const { binding, materialized } = await linkPrForCase(
      deps(),
      'NAV-1',
      'https://github.com/acme/widget/pull/2'
    )
    await materialized

    expect(binding.number).toBe(2)
    expect(fs.existsSync(first)).toBe(false)
    expect(caseWorktrees(db, argusHome, 'NAV-1').map((e) => e.name)).toEqual(['repo-NAV-1-pr2'])
  })

  it('keeps a replaced checkout that holds work', async () => {
    f.bindPr('NAV-1', 1)
    const first = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(first, 'note.txt'), 'x\n')

    const { materialized } = await linkPrForCase(
      deps(),
      'NAV-1',
      'https://github.com/acme/widget/pull/2'
    )
    await materialized

    expect(fs.readFileSync(path.join(first, 'note.txt'), 'utf8')).toBe('x\n')
  })

  it('linking the SAME pull request again leaves its checkout alone', async () => {
    f.bindPr('NAV-1', 1)
    const first = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const marker = path.join(first, 'build')
    fs.mkdirSync(marker) // ignored, so the checkout is clean and WOULD be removed if released

    const { materialized } = await linkPrForCase(
      deps(),
      'NAV-1',
      'https://github.com/acme/widget/pull/1'
    )
    await materialized

    expect(fs.existsSync(marker)).toBe(true)
  })
})
