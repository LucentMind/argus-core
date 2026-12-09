import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createClaudeDriver } from '../drivers/claude'
import { ConnectorRegistry } from '../../connectors'
import { destructiveToolKeys, type RiskLevel } from '../../../../shared/connectors'
import {
  fakeSdk,
  flush,
  canUseToolOf,
  capturingDriver,
  createHarness,
  type SessionHarness
} from './helpers/fakeSdk'

// A connector tool's MCP server can say `destructiveHint: true` in its tool annotations. Argus
// reads that at discovery (McpService.probe → registry.setDiscovered) and the permission gate
// raises such a tool to HIGH, never lowering anything. These tests drive the real CaseSession
// seams — the interactive canUseTool path and BOTH unattended deny seams — through a real
// ConnectorRegistry and the same `destructiveToolKeys(registry.get())` thunk index.ts wires, so
// a seam that stops passing the set shows up here and not only in the classifier.
//
// Tool names are deliberately neutral (`doThing`) or read-shaped (`getReport`): the name
// convention rates them MEDIUM and LOW, so only the annotation can make them HIGH.

let h: SessionHarness
let registry: ConnectorRegistry

beforeEach(() => {
  h = createHarness()
  registry = new ConnectorRegistry(h.argusHome)
  registry.patch({ acme: { kind: 'http', config: { url: 'https://mcp.example.test/mcp' } } })
})

afterEach(() => {
  registry.close()
  h.cleanup()
})

/** What McpService.probe persists for a server that annotated these two tools destructive. */
function discover(): void {
  registry.setDiscovered('acme', [
    { name: 'doThing', risk: 'high', destructiveHint: true },
    { name: 'getReport', risk: 'high', destructiveHint: true },
    { name: 'listThings', risk: 'low' }
  ])
}

const live = (): ReadonlySet<string> => destructiveToolKeys(registry.get())

function auditRows(tool: string): { risk: string; decision: string }[] {
  return h.db
    .prepare(`SELECT risk, decision FROM tool_calls WHERE tool = ? ORDER BY id`)
    .all(tool) as { risk: string; decision: string }[]
}

const CASES = [
  // MEDIUM by name: an annotation-blind gate would offer a session grant.
  { tool: 'mcp__acme__doThing' },
  // LOW by name: an annotation-blind gate would allow it with no card at all, unattended too.
  { tool: 'mcp__acme__getReport' }
] as const

describe.each(CASES)('$tool with destructiveHint: true gates as HIGH', ({ tool }) => {
  it('interactive: opens a HIGH card with no session grant, so allow-session covers nothing', async () => {
    discover()
    const sdk = fakeSdk()
    const s = h.makeSession(sdk, { destructiveTools: live })
    s.send('go')
    const canUse = await canUseToolOf(sdk)

    const p1 = canUse(tool, { id: '1' }, { signal: new AbortController().signal })
    await flush()
    const opened1 = h.events.filter((e) => e.type === 'request.opened')
    expect(opened1).toHaveLength(1)
    expect(opened1[0].payload).toMatchObject({ tool, risk: 'HIGH', grantKey: null })
    s.respond({
      requestId: (opened1[0].payload as { requestId: string }).requestId,
      kind: 'allow-session'
    })
    expect((await p1).behavior).toBe('allow')

    // No grant was stored: the next call asks again.
    const p2 = canUse(tool, { id: '2' }, { signal: new AbortController().signal })
    await flush()
    const opened = h.events.filter((e) => e.type === 'request.opened')
    expect(opened).toHaveLength(2)
    s.respond({ requestId: (opened[1].payload as { requestId: string }).requestId, kind: 'deny' })
    expect((await p2).behavior).toBe('deny')
    expect(auditRows(tool)).toEqual([
      expect.objectContaining({ risk: 'HIGH' }),
      expect.objectContaining({ risk: 'HIGH', decision: 'denied' })
    ])
    await s.stop('stopped')
  })

  it('unattended, seam 1 (canUseTool): denied and audited as HIGH', async () => {
    discover()
    const sdk = fakeSdk()
    const s = h.makeSession(sdk, { unattended: true, destructiveTools: live })
    s.send('go')
    const canUse = await canUseToolOf(sdk)
    const out = await canUse(tool, { id: '1' }, { signal: new AbortController().signal })
    expect(out.behavior).toBe('deny')
    expect(out.message).toMatch(/unattended/i)
    expect(h.events.some((e) => e.type === 'request.opened')).toBe(false)
    expect(auditRows(tool)).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })

  it('unattended, seam 2 (classifyOnly): denied and audited as HIGH', async () => {
    discover()
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { unattended: true, driver: cap.driver, destructiveTools: live })
    s.send('go')
    await flush()
    const verdict = cap.ctx().classifyOnly!(tool, { id: '1' })
    expect(verdict.action).toBe('deny')
    expect(verdict.reason).toMatch(/unattended/i)
    expect(auditRows(tool)).toEqual([expect.objectContaining({ risk: 'HIGH', decision: 'denied' })])
    await s.stop('stopped')
  })
})

describe('destructiveHint at the session seams: controls', () => {
  it('no discovery yet: the name convention is the floor (getReport is LOW, allowed)', async () => {
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { driver: cap.driver, destructiveTools: live })
    s.send('go')
    await flush()
    expect(cap.ctx().classifyOnly!('mcp__acme__getReport', {}).action).toBe('allow')
    expect(cap.ctx().classifyOnly!('mcp__acme__deleteThing', {}).action).toBe('ask')
    expect(auditRows('mcp__acme__deleteThing')).toEqual([expect.objectContaining({ risk: 'HIGH' })])
    await s.stop('stopped')
  })

  it('re-read per decision: a discovery after the session started takes effect on the next call', async () => {
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { driver: cap.driver, destructiveTools: live })
    s.send('go')
    await flush()
    expect(cap.ctx().classifyOnly!('mcp__acme__getReport', {}).action).toBe('allow')
    discover()
    expect(cap.ctx().classifyOnly!('mcp__acme__getReport', {}).action).toBe('ask')
    expect(auditRows('mcp__acme__getReport')).toEqual([
      expect.objectContaining({ risk: 'LOW' }),
      expect.objectContaining({ risk: 'HIGH' })
    ])
    await s.stop('stopped')
  })

  it("a tool-risk.json override still wins: the user's MEDIUM keeps its session grant", async () => {
    discover()
    const overrides: Record<string, RiskLevel> = { 'acme/doThing': 'medium' }
    const sdk = fakeSdk()
    const s = h.makeSession(sdk, { destructiveTools: live, toolRisk: () => overrides })
    s.send('go')
    const canUse = await canUseToolOf(sdk)
    const p = canUse('mcp__acme__doThing', {}, { signal: new AbortController().signal })
    await flush()
    const opened = h.events.find((e) => e.type === 'request.opened')!
    expect(opened.payload).toMatchObject({ risk: 'MEDIUM', grantKey: 'medium:mcp__acme__doThing' })
    s.respond({ requestId: (opened.payload as { requestId: string }).requestId, kind: 'deny' })
    await p
    await s.stop('stopped')
  })

  it('a tool the server did not mark destructive is unaffected (listThings stays LOW)', async () => {
    discover()
    const sdk = fakeSdk()
    const cap = capturingDriver(createClaudeDriver(sdk.createQuery))
    const s = h.makeSession(sdk, { unattended: true, driver: cap.driver, destructiveTools: live })
    s.send('go')
    await flush()
    expect(cap.ctx().classifyOnly!('mcp__acme__listThings', {}).action).toBe('allow')
    await s.stop('stopped')
  })
})
