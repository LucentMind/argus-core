import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../db'
import { createCase } from '../caseService'
import { addBinding } from '../prBindings'
import { worktreesRoot } from '../workspaces'
import { TRASH_PREFIX } from '../worktreeLifecycle'

/** Synchronous real git, for arranging and asserting. Throws on a non-zero exit. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

/**
 * A plain `git init` repository at `dir` with one commit that exists nowhere else. Not a linked
 * worktree: its `.git` is a directory, and its own branch is what "contains" HEAD.
 */
export function initStandaloneRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 't@t')
  git(dir, 'config', 'user.name', 't')
  fs.writeFileSync(path.join(dir, 'only-here.txt'), 'x\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'only here')
}

export interface WorktreeFixture {
  tmp: string
  argusHome: string
  /** The "remote": has `main`, `feature/x`, and `refs/pull/1/head` one commit ahead of main. */
  origin: string
  /** The user's clone of `origin`; the repository cases link. Ignores `build/`. */
  repo: string
  db: DatabaseSync
  /** Bind PR `number` of `repo` to the case, the way the PR picker does. Returns the binding id. */
  bindPr(slug: string, number?: number): number
  /** Is `dir` still a registered worktree of `repo`? */
  isRegistered(dir: string): boolean
  /** Names of `.trash-*` directories currently under `worktrees/`. */
  trashDirs(): string[]
  /** Does `refs/argus/pr/1` exist in `repo`? */
  hasPrRef(): boolean
  cleanup(): void
}

/**
 * A real origin, a real clone, an Argus home with a database and one case, `NAV-1`.
 * Real git on purpose: every claim in worktreeLifecycle.ts is a claim about what git does.
 */
export function makeWorktreeFixture(): WorktreeFixture {
  // Canonical, because git reports canonical paths and `isRegistered` compares against them:
  // macOS's tmpdir is `/var/…` behind the `/private/var` symlink, and the Windows CI runner's is
  // the 8.3 short name `RUNNER~1`. Uncanonicalized, every `isRegistered(...) === true` fails there
  // and every `=== false` passes vacuously.
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-wtlife-')))
  const argusHome = path.join(tmp, 'ArgusHome')

  const origin = path.join(tmp, 'origin')
  fs.mkdirSync(origin, { recursive: true })
  git(origin, 'init', '-b', 'main')
  git(origin, 'config', 'user.email', 't@t')
  git(origin, 'config', 'user.name', 't')
  fs.writeFileSync(path.join(origin, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(origin, '.gitignore'), 'build/\n')
  git(origin, 'add', '.')
  git(origin, 'commit', '-m', 'c1')
  git(origin, 'branch', 'feature/x')
  git(origin, 'checkout', '-b', 'pr-work')
  fs.writeFileSync(path.join(origin, 'a.txt'), 'two\n')
  git(origin, 'commit', '-am', 'pr commit')
  git(origin, 'update-ref', 'refs/pull/1/head', git(origin, 'rev-parse', 'HEAD'))
  git(origin, 'checkout', 'main')

  const repo = path.join(tmp, 'repo')
  git(tmp, 'clone', origin, repo)
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'branch', 'feature/x', 'origin/feature/x')

  const db = openDb(path.join(argusHome, 'argus.db'))
  createCase(db, argusHome, { slug: 'NAV-1', title: 'one' })

  return {
    tmp,
    argusHome,
    origin,
    repo,
    db,
    bindPr: (slug, number = 1) =>
      addBinding(db, slug, {
        repoPath: repo,
        owner: 'acme',
        repo: 'widget',
        number,
        url: `https://example.test/acme/widget/pull/${number}`,
        source: 'manual'
      }).id,
    isRegistered: (dir) =>
      git(repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
        .some(
          (l) =>
            path.resolve(l.slice('worktree '.length)).toLowerCase() ===
            path.resolve(dir).toLowerCase()
        ),
    trashDirs: () =>
      fs.existsSync(worktreesRoot(argusHome))
        ? fs.readdirSync(worktreesRoot(argusHome)).filter((n) => n.startsWith(TRASH_PREFIX))
        : [],
    hasPrRef: () =>
      git(repo, 'for-each-ref', '--format=%(refname)', 'refs/argus/pr/1') === 'refs/argus/pr/1',
    cleanup: () => {
      db.close()
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  }
}
