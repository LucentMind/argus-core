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

// Atlassian Rovo v2 (`https://mcp.atlassian.com/v2/mcp`) defers many operations to two generic
// dispatchers, `executeRead` and `executeWrite`, which take `{cloudId, name, inputs}`. A
// transition or delete that v1 exposed as a named tool (and so rated HIGH by name) arrives here
// as `executeWrite`. These tests drive the real CaseSession seams — the interactive canUseTool
// path and BOTH unattended deny seams — so a regression in any one of them shows up, not just in
// the classifier (see the unattended-session boundary notes: killing one seam leaves the other's
// tests green).

const TOOL = 'mcp__rovo__executeWrite'
const INPUT = {
  cloudId: 'cloud-1',
  name: 'transitionJiraIssue',
  inputs: { issueIdOrKey: 'NAV-1', transition: { id: '31' } }
}

let h: SessionHarness

beforeEach(() => {
  h = createHarness()
})

afterEach(() => {
  h.cleanup()
})

function auditRows(): { risk: string; decision: string }[] {
  return h.db
    .prepare(`SELECT risk, decision FROM tool_calls WHERE tool = ? ORDER BY id`)
    .all(TOOL) as { risk: string; decision: string }[]
}

describe('Rovo v2 executeWrite is gated as HIGH', () => {
  it('interactive: opens a HIGH card with no session grant, so allow-session covers nothing', async () => {
    const sdk = fakeSdk()
    const s = h.makeSession(sdk)
    s.send('go')
    const canUse = await canUseToolOf(sdk)

    const p1 = canUse(TOOL, INPUT, { signal: new AbortController().signal })
    await flush()
    const first = h.events.filter((e) => e.type === 'request.opened')
    expect(first).toHaveLength(1)
    expect(first[0].payload).toMatchObject({ tool: TOOL, risk: 'HIGH', grantKey: null })
    // Even if the reviewer picks "allow for session", a HIGH verdict carries no grant key —
    // the next executeWrite (which could be a delete) must ask again.
    s.respond({
      requestId: (first[0].payload as { requestId: string }).requestId,
      kind: 'allow-session'
    })
    expect((await p1).behavior).toBe('allow')

    const p2 = canUse(
      TOOL,
      { ...INPUT, name: 'deleteJiraIssue' },
      {
        signal: new AbortController().signal
      }
    )
    await flush()
    const opened = h.events.filter((e) => e.type === 'request.opened')
    expect(opened).toHaveLength(2)
    s.respond({ requestId: (opened[1].payload as { requestId: string }).requestId, kind: 'deny' })
    expect((await p2).behavior).toBe('deny')

    // The first row's decision is the reviewer's pick as session.ts labels it ('grant' for any
    // allow-session); what proves no grant was stored is the second card above.
    expect(auditRows()).toEqual([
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
    const out = await canUse(TOOL, INPUT, { signal: new AbortController().signal })
    expect(out.behavior).toBe('deny')
    expect(out.message).toMatch(/unattended/i)
    expect(h.events.some((e) => e.type === 'request.opened')).toBe(false)
    expect(auditRows()).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })

  it('unattended, seam 2 (classifyOnly): denied and audited as HIGH', async () => {
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { unattended: true, driver: cap.driver })
    s.send('go')
    await flush()
    const verdict = cap.ctx().classifyOnly!(TOOL, INPUT)
    expect(verdict.action).toBe('deny')
    expect(verdict.reason).toMatch(/unattended/i)
    expect(auditRows()).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })

  it('control: executeRead stays MEDIUM on the same path', async () => {
    const sdk = fakeSdk()
    const s = h.makeSession(sdk)
    s.send('go')
    const canUse = await canUseToolOf(sdk)
    const p = canUse(
      'mcp__rovo__executeRead',
      { cloudId: 'cloud-1', name: 'getJiraIssue' },
      {
        signal: new AbortController().signal
      }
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
