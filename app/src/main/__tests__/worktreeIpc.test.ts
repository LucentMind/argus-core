import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { IPC } from '../../shared/ipc'

/**
 * `main/index.ts` and `preload/index.ts` import `electron` at module scope, so neither can be
 * imported into a Vitest test. Like main/__tests__/caseArchiveIpc.test.ts, this file reads them
 * as source text and asserts the WIRING only.
 *
 * SOURCE TEXT IS A WEAK ASSERTION. What these handlers decide is tested for real, against real
 * git, in the services/__tests__/worktree*.test.ts files. What is only assertable here is that
 * index.ts binds those functions in, in the order that keeps them correct.
 */
const MAIN = path.resolve(__dirname, '..')
const indexSrc = fs.readFileSync(path.join(MAIN, 'index.ts'), 'utf8')
const preloadSrc = fs.readFileSync(path.join(MAIN, '..', 'preload', 'index.ts'), 'utf8')

/** Where `channel`'s handler is registered. Fails the test when there is no such handler. */
function handlerStart(channelExpr: string): number {
  const start = indexSrc.search(
    new RegExp(`ipcMain\\.handle\\(\\s*${channelExpr.replace('.', '\\.')}\\b`)
  )
  expect(start, channelExpr).toBeGreaterThan(-1)
  return start
}

/** The handler body for `channel`, bounded by the NEXT `ipcMain.handle(`. */
function handlerBody(channelExpr: string): string {
  const start = handlerStart(channelExpr)
  const next = indexSrc.indexOf('ipcMain.handle(', start + 1)
  return indexSrc.slice(start, next === -1 ? undefined : next)
}

describe('the worktree IPC channels', () => {
  it('are distinct, real channel strings (guards against a vacuous pass below)', () => {
    const channels = [
      IPC.worktreesList,
      IPC.worktreesForCase,
      IPC.worktreesSize,
      IPC.worktreesRemove,
      IPC.worktreesReveal
    ]
    expect(channels).toEqual([
      'worktrees:list',
      'worktrees:for-case',
      'worktrees:size',
      'worktrees:remove',
      'worktrees:reveal'
    ])
    expect(new Set(channels).size).toBe(channels.length)
  })

  it('every renderer-supplied name goes through findWorktree, never onto a path', () => {
    for (const ch of ['IPC.worktreesSize', 'IPC.worktreesReveal']) {
      const body = handlerBody(ch)
      expect(body).toContain('findWorktree(db, argusHome, name)')
      expect(body).not.toMatch(/path\.join\([^)]*name/)
    }
    const remove = handlerBody('IPC.worktreesRemove')
    expect(remove).toContain('removeNamedWorktree(db, argusHome, name')
    expect(remove).not.toMatch(/path\.join\([^)]*name/)
  })

  it('worktrees:remove forces only on an explicit true and passes the busy check', () => {
    const body = handlerBody('IPC.worktreesRemove')
    expect(body).toContain('force: opts?.force === true')
    expect(body).toContain('isCaseBusy: caseIsBusy')
  })

  it('worktrees:for-case validates the slug', () => {
    expect(handlerBody('IPC.worktreesForCase')).toContain('assertSlug(slug)')
  })
})

describe('the boot sweep', () => {
  it('PLANS above every handler that can start a removal, and removes nothing on the startup path', () => {
    const plan = indexSrc.indexOf('planWorktreeSweep(db, argusHome)')
    const run = indexSrc.indexOf('runWorktreeSweep(db, argusHome, worktreeSweep)')
    expect(plan).toBeGreaterThan(-1)
    expect(run).toBeGreaterThan(plan)
    // The plan is taken where the staging sweep is. registerIpc() is synchronous, so no handler
    // can RUN before it returns; what source text can pin is that the plan also sits above
    // every handler that can start a removal of this process, which is what makes a `.trash-*`
    // directory debris. (Other handlers register above it; none of them removes a checkout.)
    expect(plan).toBeGreaterThan(indexSrc.indexOf('sweepStaleStagingDirs(argusHome)'))
    for (const ch of [
      'IPC.workspacesUnlink',
      'IPC.prLink',
      'IPC.prUnlink',
      'IPC.casesDelete',
      'IPC.casesArchive',
      'IPC.worktreesRemove'
    ]) {
      expect(handlerStart(ch), ch).toBeGreaterThan(plan)
    }
    // The removal is deferred, never awaited inline.
    const between = indexSrc.slice(plan, run)
    expect(between).toContain('setTimeout(')
    expect(indexSrc.slice(run, run + 600)).toContain('.unref()')
  })
})

describe('the triggers', () => {
  it('workspaces:unlink removes through the sole-owner remover and forces only on an explicit true', () => {
    const body = handlerBody('IPC.workspacesUnlink')
    // The remover takes the case slug (it acts only on a name owned by this case alone) and
    // re-checks busy inside the repo lock.
    expect(body.replace(/\s+/g, ' ')).toContain(
      'removeSoleOwnedWorktree(db, argusHome, caseSlug, dir, { ...o, isBusy: () => caseIsBusy(caseSlug) })'
    )
    expect(body).toContain('isBusy: () => caseIsBusy(caseSlug)')
    expect(body).toContain('force: opts?.force === true')
    // A refusal returns BEFORE the demotion and the broadcast: nothing changed.
    const refuse = body.indexOf('if (!res.unlinked) return res')
    expect(refuse).toBeGreaterThan(-1)
    expect(body.indexOf('demoteIfModeUnavailable')).toBeGreaterThan(refuse)
    expect(body.indexOf('broadcast(IPC.workspacesChanged')).toBeGreaterThan(refuse)
  })

  it('workspaces:unlink validates the slug and the repository path before anything else', () => {
    const body = handlerBody('IPC.workspacesUnlink')
    const slug = body.indexOf('assertSlug(caseSlug)')
    const repoPath = body.indexOf('assertRepoPath(repoPath)')
    expect(slug).toBeGreaterThan(-1)
    expect(repoPath).toBeGreaterThan(-1)
    expect(body.indexOf('unlinkWorkspace(')).toBeGreaterThan(Math.max(slug, repoPath))
  })

  it('pr:unlink and pr:link both release through the unowned-only, busy-aware seam', () => {
    for (const ch of ['IPC.prUnlink', 'IPC.prLink']) {
      expect(handlerBody(ch)).toContain('release: releaseUnowned(caseSlug)')
    }
    expect(handlerBody('IPC.prUnlink')).toContain('unlinkPrForCase(')
    const seam = indexSrc.slice(indexSrc.indexOf('const releaseUnowned ='))
    expect(seam.slice(0, 400)).toContain('ifUnowned: true')
    expect(seam.slice(0, 400)).toContain('isBusy: () => caseIsBusy(caseSlug)')
  })

  it('cases:archive releases WITHOUT force', () => {
    const body = handlerBody('IPC.casesArchive')
    expect(body).toContain('releaseWorktrees: (s) =>')
    const call = body.slice(body.indexOf('releaseWorktrees: (s) =>'))
    expect(call.slice(0, 200)).toContain('caseWorktrees(db, argusHome, s)')
    expect(call.slice(0, 200)).not.toContain('force')
  })

  it('cases:delete reads the owned checkouts BEFORE deleteCase and discards them LAST', () => {
    const body = handlerBody('IPC.casesDelete')
    const owned = body.indexOf('caseWorktrees(db, argusHome, slug)')
    const del = body.indexOf('deleteCase(db, argusHome, slug')
    const closeApps = body.indexOf('externalAppHost?.closeCase(slug)')
    const discard = body.indexOf('discardDeletedCaseWorktrees(db, argusHome, slug, ownedWorktrees)')
    expect(owned).toBeGreaterThan(-1)
    expect(del).toBeGreaterThan(owned)
    expect(closeApps).toBeGreaterThan(del)
    expect(discard).toBeGreaterThan(closeApps)
    expect(body.slice(discard - 6, discard)).toBe('await ')
  })
})

describe('the preload bridge', () => {
  it('exposes the worktrees surface and forwards the remove options', () => {
    expect(preloadSrc).toContain('invoke(IPC.worktreesList)')
    expect(preloadSrc).toContain('invoke(IPC.worktreesForCase, slug)')
    expect(preloadSrc).toContain('invoke(IPC.worktreesSize, name)')
    expect(preloadSrc).toContain('invoke(IPC.worktreesRemove, name, opts)')
    expect(preloadSrc).toContain('invoke(IPC.worktreesReveal, name)')
  })

  it('passes the unlink options through instead of dropping them', () => {
    expect(preloadSrc).toContain('invoke(IPC.workspacesUnlink, caseSlug, repoPath, opts)')
  })
})
