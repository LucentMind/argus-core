import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase } from '../caseService'
import { removeBinding } from '../prBindings'
import { ensureWorktree, linkWorkspace, worktreesRoot } from '../workspaces'
import { casePrWorktreeDir, ensurePrWorktree } from '../prWorktree'
import {
  caseWorktreeBytes,
  caseWorktrees,
  describeWorktrees,
  findWorktree,
  listWorktrees,
  planWorktreeSweep,
  releaseWorktrees,
  removeNamedWorktree,
  runWorktreeSweep,
  TRASH_PREFIX,
  worktreeBytes
} from '../worktreeLifecycle'
import {
  git,
  initStandaloneRepo,
  makeWorktreeFixture,
  type WorktreeFixture
} from './worktreeFixtures'

// Every test here spawns real git several times; the defaults are tuned for in-process work.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let f: WorktreeFixture
let tmp: string, argusHome: string, repo: string, db: DatabaseSync

beforeEach(() => {
  f = makeWorktreeFixture()
  ;({ tmp, argusHome, repo, db } = f)
})

afterEach(() => f.cleanup())

describe('releaseWorktrees', () => {
  it('reports busy and touches nothing while the case has work in flight', async () => {
    f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const res = await releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, 'NAV-1'), {
      isBusy: () => true
    })

    expect(res).toEqual([{ name: 'repo-NAV-1-pr1', outcome: { result: 'busy' }, bytes: null }])
    expect(fs.existsSync(wt)).toBe(true)
  })

  it('asks whether the case is busy again inside the repo lock, after the wait for it', async () => {
    f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    // Idle at the early check, busy by the time the lock is held (a turn started meanwhile).
    let asked = 0
    const res = await releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, 'NAV-1'), {
      isBusy: () => asked++ > 0
    })

    expect(res.map((r) => r.outcome)).toEqual([{ result: 'busy' }])
    expect(fs.existsSync(wt)).toBe(true)
  })

  it('removes the clean one, keeps the dirty one, and measures only what left', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    f.bindPr('NAV-1')
    const branchWt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x\n')

    const res = await releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, 'NAV-1'), {
      measure: true
    })
    const byName = new Map(res.map((r) => [r.name, r]))

    expect(byName.get('repo-NAV-1')!.outcome).toEqual({ result: 'removed' })
    expect(byName.get('repo-NAV-1')!.bytes).toBeGreaterThan(0)
    expect(byName.get('repo-NAV-1-pr1')!.outcome).toEqual({ result: 'kept', state: 'dirty' })
    expect(byName.get('repo-NAV-1-pr1')!.bytes).toBeNull()
    expect(fs.existsSync(branchWt)).toBe(false)
    expect(fs.existsSync(prWt)).toBe(true)
  })

  it('force removes everything it is given', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x\n')

    const res = await releaseWorktrees(db, argusHome, caseWorktrees(db, argusHome, 'NAV-1'), {
      force: true
    })

    expect(res.map((r) => r.outcome)).toEqual([{ result: 'removed', discarded: 'dirty' }])
    expect(fs.existsSync(prWt)).toBe(false)
  })

  it('ifUnowned leaves a checkout a row still owns, and takes it once the row is gone', async () => {
    const id = f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const entries = caseWorktrees(db, argusHome, 'NAV-1')

    const owned = await releaseWorktrees(db, argusHome, entries, { ifUnowned: true })
    expect(owned.map((r) => r.outcome)).toEqual([{ result: 'skipped' }])
    expect(fs.existsSync(wt)).toBe(true)

    removeBinding(db, 'NAV-1', id)
    const unowned = await releaseWorktrees(db, argusHome, entries, { ifUnowned: true })
    expect(unowned.map((r) => r.outcome)).toEqual([{ result: 'removed' }])
    expect(fs.existsSync(wt)).toBe(false)
  })
})

describe('checkouts by name, for the surfaces where the user points at a row', () => {
  it('describes each checkout: owner, verdict, and whether its case is busy', async () => {
    f.bindPr('NAV-1')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x\n')
    createCase(db, argusHome, { slug: 'NAV-2', title: 'two' })
    await ensurePrWorktree(argusHome, 'NAV-2', repo, 1) // no binding: an orphan

    const items = await describeWorktrees(listWorktrees(db, argusHome), {
      isCaseBusy: (slug) => slug === 'NAV-1'
    })

    expect(items.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'repo-NAV-1-pr1', caseSlugs: ['NAV-1'], state: 'dirty', busy: true },
      { name: 'repo-NAV-2-pr1', caseSlugs: [], state: 'clean', busy: false }
    ])
  })

  it('finds only a plain directory entry of worktrees/, never a path or its own debris', async () => {
    await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.mkdirSync(path.join(worktreesRoot(argusHome), `${TRASH_PREFIX}x-1234`))

    expect(findWorktree(db, argusHome, 'repo-NAV-1-pr1')?.name).toBe('repo-NAV-1-pr1')
    expect(findWorktree(db, argusHome, '../worktrees/repo-NAV-1-pr1')).toBeNull()
    expect(
      findWorktree(db, argusHome, path.join(worktreesRoot(argusHome), 'repo-NAV-1-pr1'))
    ).toBeNull()
    expect(findWorktree(db, argusHome, `${TRASH_PREFIX}x-1234`)).toBeNull()
    expect(findWorktree(db, argusHome, '')).toBeNull()
    expect(findWorktree(db, argusHome, 'never-was')).toBeNull()
  })

  it('removes by name with the same rules: kept unless forced, busy while the owner works', async () => {
    f.bindPr('NAV-1')
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'note.txt'), 'x\n')
    const name = 'repo-NAV-1-pr1'

    expect(
      await removeNamedWorktree(db, argusHome, name, { force: true, isCaseBusy: () => true })
    ).toEqual({ result: 'busy' })
    expect(await removeNamedWorktree(db, argusHome, name)).toEqual({
      result: 'kept',
      state: 'dirty'
    })
    expect(fs.existsSync(wt)).toBe(true)
    expect(await removeNamedWorktree(db, argusHome, '../' + name, { force: true })).toEqual({
      result: 'absent'
    })
    expect(fs.existsSync(wt)).toBe(true)

    expect(await removeNamedWorktree(db, argusHome, name, { force: true })).toEqual({
      result: 'removed',
      discarded: 'dirty'
    })
    expect(fs.existsSync(wt)).toBe(false)
  })
})

describe('sizes', () => {
  it('worktreeBytes sums file sizes under a directory', async () => {
    const dir = path.join(tmp, 'sized')
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'a'), 'x'.repeat(10))
    fs.writeFileSync(path.join(dir, 'sub', 'b'), 'x'.repeat(32))
    expect(await worktreeBytes(dir)).toBe(42)
  })

  it('caseWorktreeBytes counts only the checkouts an archive would free', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    f.bindPr('NAV-1')
    const branchWt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    const prWt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const cleanOnly = await worktreeBytes(branchWt)
    expect(await caseWorktreeBytes(db, argusHome, 'NAV-1')).toBe(
      cleanOnly + (await worktreeBytes(prWt))
    )

    fs.writeFileSync(path.join(prWt, 'note.txt'), 'x'.repeat(5000))
    expect(await caseWorktreeBytes(db, argusHome, 'NAV-1')).toBe(cleanOnly)
  })
})

describe('the boot sweep', () => {
  it('plans without deleting, then removes trash and clean orphans and keeps dirty ones', async () => {
    const cleanOrphan = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    createCase(db, argusHome, { slug: 'NAV-2', title: 'two' })
    const dirtyOrphan = await ensurePrWorktree(argusHome, 'NAV-2', repo, 1)
    fs.writeFileSync(path.join(dirtyOrphan, 'note.txt'), 'x\n')
    const trash = path.join(worktreesRoot(argusHome), `${TRASH_PREFIX}gone-abcd1234`)
    fs.mkdirSync(trash)
    fs.writeFileSync(path.join(trash, 'f'), 'x')

    const plan = planWorktreeSweep(db, argusHome)
    expect(plan.trash).toEqual([trash])
    expect(plan.orphans.sort()).toEqual([cleanOrphan, dirtyOrphan].sort())
    expect(fs.existsSync(trash)).toBe(true)
    expect(fs.existsSync(cleanOrphan)).toBe(true)

    const res = await runWorktreeSweep(db, argusHome, plan)

    expect(res).toEqual({ trashRemoved: 1, orphansRemoved: 1, orphansKept: 1 })
    expect(fs.existsSync(trash)).toBe(false)
    expect(fs.existsSync(cleanOrphan)).toBe(false)
    expect(fs.readFileSync(path.join(dirtyOrphan, 'note.txt'), 'utf8')).toBe('x\n')
  })

  it('never plans an owned checkout', async () => {
    f.bindPr('NAV-1')
    await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(planWorktreeSweep(db, argusHome).orphans).toEqual([])
  })

  it('leaves an orphan that became owned between the plan and the walk', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const plan = planWorktreeSweep(db, argusHome)
    expect(plan.orphans).toEqual([wt])

    f.bindPr('NAV-1') // the user links the same PR again while the sweep is still walking

    const res = await runWorktreeSweep(db, argusHome, plan)
    expect(res).toEqual({ trashRemoved: 0, orphansRemoved: 0, orphansKept: 0 })
    expect(fs.existsSync(wt)).toBe(true)
    expect(fs.existsSync(casePrWorktreeDir(argusHome, 'NAV-1', repo, 1))).toBe(true)
  })

  it('keeps a standalone repository placed under worktrees/: its commits exist nowhere else', async () => {
    const dir = path.join(worktreesRoot(argusHome), 'standalone')
    initStandaloneRepo(dir)
    const plan = planWorktreeSweep(db, argusHome)
    expect(plan.orphans).toEqual([dir])

    expect(await runWorktreeSweep(db, argusHome, plan)).toEqual({
      trashRemoved: 0,
      orphansRemoved: 0,
      orphansKept: 1
    })
    expect(git(dir, 'log', '--format=%s')).toBe('only here')
  })

  it('deletes leftover trash without the synchronous delete that blocks every window', async () => {
    const trash = path.join(worktreesRoot(argusHome), `${TRASH_PREFIX}gone-abcd1234`)
    fs.mkdirSync(path.join(trash, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(trash, 'sub', 'f'), 'x')
    const rmSync = vi.spyOn(fs, 'rmSync')
    try {
      const res = await runWorktreeSweep(db, argusHome, planWorktreeSweep(db, argusHome))
      expect(res.trashRemoved).toBe(1)
      expect(rmSync).not.toHaveBeenCalled()
    } finally {
      rmSync.mockRestore()
    }
    expect(fs.existsSync(trash)).toBe(false)
  })

  it('plans nothing when there is no worktrees directory at all', () => {
    expect(planWorktreeSweep(db, argusHome)).toEqual({ trash: [], orphans: [] })
  })
})
