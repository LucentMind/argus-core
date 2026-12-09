import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createClaudeDriver } from '../drivers/claude'
import {
  fakeSdk,
  flush,
  canUseToolOf,
  capturingDriver,
  createHarness,
  type SessionHarness
} from './helpers/fakeSdk'

// Atlassian Rovo v2 (`https://mcp.atlassian.com/v2/mcp`) runs its deferred operations through
// three dispatchers, `executeRead` / `executeWrite` / `executeDestructive`, each taking
// `{cloudId, name, inputs}`. The server only lets a destructive operation through
// `executeDestructive` and a write through `executeWrite` (it answers 403 otherwise), so the two
// write dispatchers are where v1's named destructive and write tools went. These tests drive the
// real CaseSession seams — the interactive canUseTool path and BOTH unattended deny seams — so a
// regression in any one of them shows up, not just in the classifier (see the unattended-session
// boundary notes: killing one seam leaves the other's tests green).
//
// Operation names are ones the live server routes to each dispatcher; every input is synthetic.

const CASES = [
  {
    tool: 'mcp__rovo__executeDestructive',
    first: { cloudId: 'cloud-1', name: 'removeConfluenceReaction', inputs: { contentId: '100' } },
    second: { cloudId: 'cloud-1', name: 'manageJiraSprint', inputs: { action: 'close' } }
  },
  {
    tool: 'mcp__rovo__executeWrite',
    first: { cloudId: 'cloud-1', name: 'createJiraIssueLink', inputs: { type: 'Blocks' } },
    second: { cloudId: 'cloud-1', name: 'convertJiraIssueHierarchy', inputs: { issue: 'DEMO-1' } }
  }
] as const

let h: SessionHarness

beforeEach(() => {
  h = createHarness()
})

afterEach(() => {
  h.cleanup()
})

function auditRows(tool: string): { risk: string; decision: string }[] {
  return h.db
    .prepare(`SELECT risk, decision FROM tool_calls WHERE tool = ? ORDER BY id`)
    .all(tool) as { risk: string; decision: string }[]
}

describe.each(CASES)('Rovo v2 $tool is gated as HIGH', ({ tool, first, second }) => {
  it('interactive: opens a HIGH card with no session grant, so allow-session covers nothing', async () => {
    const sdk = fakeSdk()
    const s = h.makeSession(sdk)
    s.send('go')
    const canUse = await canUseToolOf(sdk)

    const p1 = canUse(tool, first, { signal: new AbortController().signal })
    await flush()
    const opened1 = h.events.filter((e) => e.type === 'request.opened')
    expect(opened1).toHaveLength(1)
    expect(opened1[0].payload).toMatchObject({ tool, risk: 'HIGH', grantKey: null })
    // Even if the reviewer picks "allow for session", a HIGH verdict carries no grant key —
    // the next call through the same dispatcher, a different operation, must ask again.
    s.respond({
      requestId: (opened1[0].payload as { requestId: string }).requestId,
      kind: 'allow-session'
    })
    expect((await p1).behavior).toBe('allow')

    const p2 = canUse(tool, second, { signal: new AbortController().signal })
    await flush()
    const opened = h.events.filter((e) => e.type === 'request.opened')
    expect(opened).toHaveLength(2)
    s.respond({ requestId: (opened[1].payload as { requestId: string }).requestId, kind: 'deny' })
    expect((await p2).behavior).toBe('deny')

    // The first row's decision is the reviewer's pick as session.ts labels it ('grant' for any
    // allow-session); what proves no grant was stored is the second card above.
    expect(auditRows(tool)).toEqual([
      expect.objectContaining({ risk: 'HIGH' }),
      expect.objectContaining({ risk: 'HIGH', decision: 'denied' })
    ])
    await s.stop('stopped')
  })

  it('unattended, seam 1 (canUseTool): denied and audited as HIGH', async () => {
    const sdk = fakeSdk()
    const s = h.makeSession(sdk, { unattended: true })
    s.send('go')
    const canUse = await canUseToolOf(sdk)
    const out = await canUse(tool, first, { signal: new AbortController().signal })
    expect(out.behavior).toBe('deny')
    expect(out.message).toMatch(/unattended/i)
    expect(h.events.some((e) => e.type === 'request.opened')).toBe(false)
    expect(auditRows(tool)).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })

  it('unattended, seam 2 (classifyOnly): denied and audited as HIGH', async () => {
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { unattended: true, driver: cap.driver })
    s.send('go')
    await flush()
    const verdict = cap.ctx().classifyOnly!(tool, first)
    expect(verdict.action).toBe('deny')
    expect(verdict.reason).toMatch(/unattended/i)
    expect(auditRows(tool)).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })
})

describe('Rovo v2 executeRead', () => {
  it('control: stays MEDIUM on the same path', async () => {
    const sdk = fakeSdk()
    const s = h.makeSession(sdk)
    s.send('go')
    const canUse = await canUseToolOf(sdk)
    const p = canUse(
      'mcp__rovo__executeRead',
      { cloudId: 'cloud-1', name: 'listJiraBoards' },
      { signal: new AbortController().signal }
    )
    await flush()
    const opened = h.events.find((e) => e.type === 'request.opened')!
    expect(opened.payload).toMatchObject({
      risk: 'MEDIUM',
      grantKey: 'medium:mcp__rovo__executeRead'
    })
    s.respond({ requestId: (opened.payload as { requestId: string }).requestId, kind: 'deny' })
    await p
    await s.stop('stopped')
  })
})
