import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createCase } from '../caseService'
import { ensureWorktree, linkWorkspace, worktreesRoot } from '../workspaces'
import { defaultGitRunner, ensurePrWorktree, type GitRunner } from '../prWorktree'
import {
  caseWorktrees,
  expectedWorktrees,
  inspectWorktree,
  listWorktrees,
  TRASH_PREFIX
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
let argusHome: string, repo: string, db: DatabaseSync

beforeEach(() => {
  f = makeWorktreeFixture()
  ;({ argusHome, repo, db } = f)
})

afterEach(() => f.cleanup())

describe('ownership is derived from rows', () => {
  it('names a linked repo checkout and a bound PR checkout for their case', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    f.bindPr('NAV-1')
    const expected = expectedWorktrees(db, argusHome)
    expect(expected.get('repo-NAV-1')).toEqual([
      { caseSlug: 'NAV-1', kind: 'branch', repoPath: repo }
    ])
    expect(expected.get('repo-NAV-1-pr1')).toEqual([
      { caseSlug: 'NAV-1', kind: 'pr', repoPath: repo, prNumber: 1 }
    ])
  })

  it('reports a directory no row accounts for as an orphan, and skips dot entries', async () => {
    await linkWorkspace(db, argusHome, 'NAV-1', repo)
    await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    fs.mkdirSync(path.join(worktreesRoot(argusHome), 'left-behind'))
    fs.mkdirSync(path.join(worktreesRoot(argusHome), `${TRASH_PREFIX}old-1234`))

    const byName = new Map(listWorktrees(db, argusHome).map((e) => [e.name, e]))
    expect([...byName.keys()].sort()).toEqual(['left-behind', 'repo-NAV-1'])
    expect(byName.get('left-behind')!.owners).toEqual([])
    expect(byName.get('repo-NAV-1')!.owners).toHaveLength(1)
  })

  it('an archived case still owns its checkouts', async () => {
    f.bindPr('NAV-1')
    await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    db.prepare(`UPDATE cases SET archived_at = ? WHERE slug = ?`).run(
      new Date().toISOString(),
      'NAV-1'
    )
    expect(caseWorktrees(db, argusHome, 'NAV-1').map((e) => e.name)).toEqual(['repo-NAV-1-pr1'])
  })

  it('a name two cases map to belongs to neither alone, until one of them lets go', async () => {
    // The known collision: case `NAV-1` PR 1 and case `NAV-1-pr1`'s branch checkout share a name.
    createCase(db, argusHome, { slug: 'NAV-1-pr1', title: 'collides' })
    await linkWorkspace(db, argusHome, 'NAV-1-pr1', repo)
    f.bindPr('NAV-1')
    await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)

    const entry = listWorktrees(db, argusHome).find((e) => e.name === 'repo-NAV-1-pr1')!
    expect(entry.owners.map((o) => o.caseSlug).sort()).toEqual(['NAV-1', 'NAV-1-pr1'])
    expect(caseWorktrees(db, argusHome, 'NAV-1')).toEqual([])
    expect(caseWorktrees(db, argusHome, 'NAV-1-pr1')).toEqual([])

    db.prepare(`UPDATE cases SET workspaces = '[]' WHERE slug = ?`).run('NAV-1-pr1')
    expect(caseWorktrees(db, argusHome, 'NAV-1').map((e) => e.name)).toEqual(['repo-NAV-1-pr1'])
  })
})

describe('inspectWorktree', () => {
  it('a pristine PR checkout is clean', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    expect(await inspectWorktree(wt)).toBe('clean')
  })

  it('an untracked file makes it dirty', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'note.txt'), 'x\n')
    expect(await inspectWorktree(wt)).toBe('dirty')
  })

  it('a modified tracked file makes it dirty', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n')
    expect(await inspectWorktree(wt)).toBe('dirty')
  })

  it('ignored files alone leave it clean', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.mkdirSync(path.join(wt, 'build'))
    fs.writeFileSync(path.join(wt, 'build', 'out.bin'), 'x')
    expect(await inspectWorktree(wt)).toBe('clean')
  })

  it('a commit on a detached checkout that no ref reaches is local-commits', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.writeFileSync(path.join(wt, 'fix.txt'), 'the fix\n')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'local fix')
    // The hole this predicate closes: git itself would remove this checkout without a word.
    expect(git(wt, 'status', '--porcelain')).toBe('')
    expect(await inspectWorktree(wt)).toBe('local-commits')
  })

  it('a commit on a NAMED branch checkout is clean, because the branch keeps it', async () => {
    const wt = await ensureWorktree(argusHome, 'NAV-1', repo, 'feature/x')
    expect(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature/x')
    fs.writeFileSync(path.join(wt, 'fix.txt'), 'the fix\n')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'on the branch')
    expect(await inspectWorktree(wt)).toBe('clean')
  })

  it('is unknown when the source repository is gone', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    fs.rmSync(repo, { recursive: true, force: true })
    expect(await inspectWorktree(wt)).toBe('unknown')
  })

  it('is unknown for a directory that is not a checkout, even inside a clean repository', async () => {
    // Placed INSIDE a real, clean repository on purpose. Without its own `.git`, git walks up
    // and answers for the enclosing repository, which here would say "clean": a plain folder
    // of someone's files would be declared safe to remove.
    const dir = path.join(repo, 'build', 'not-a-checkout')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x')
    expect(git(dir, 'status', '--porcelain')).toBe('')
    expect(await inspectWorktree(dir)).toBe('unknown')
  })

  it('is unknown for a standalone repository, whose commits no other repository keeps', async () => {
    // Nothing uncommitted, and its own branch contains HEAD: exactly what reads as `clean` for a
    // linked worktree. Here that branch is the ONLY copy, and it goes with the directory.
    const dir = path.join(worktreesRoot(argusHome), 'standalone')
    initStandaloneRepo(dir)
    expect(git(dir, 'status', '--porcelain')).toBe('')
    expect(fs.statSync(path.join(dir, '.git')).isDirectory()).toBe(true)
    expect(await inspectWorktree(dir)).toBe('unknown')
  })

  it('reads status without taking optional locks', async () => {
    const wt = await ensurePrWorktree(argusHome, 'NAV-1', repo, 1)
    const calls: string[][] = []
    const run: GitRunner = (cwd, args, t) => {
      calls.push(args)
      return defaultGitRunner(cwd, args, t)
    }
    expect(await inspectWorktree(wt, { run })).toBe('clean')
    expect(calls[0]).toEqual(['--no-optional-locks', 'status', '--porcelain'])
  })
})

describe('the default git runner', () => {
  it('reads more than execFile’s 1 MB default without overflowing', async () => {
    // A large untracked tree makes `git status --porcelain` this long; overflowing would read
    // as `unknown`. A 2 MB blob printed back is the cheap way to produce the same volume.
    fs.writeFileSync(path.join(repo, 'big.txt'), 'y'.repeat(2 * 1024 * 1024))
    const sha = git(repo, 'hash-object', '-w', 'big.txt')
    const out = await defaultGitRunner(repo, ['cat-file', '-p', sha])
    expect(out.length).toBe(2 * 1024 * 1024)
  })
})
