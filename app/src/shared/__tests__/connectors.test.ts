import { describe, it, expect } from 'vitest'
import {
  connectorsSchema,
  connectorConfig,
  classifyToolName,
  connectorToolRisk,
  destructiveToolKeys,
  isSecretRef,
  collectSecretRefs,
  resolveSecretRefs,
  CONNECTOR_FORMS,
  ROVO_FORM_EXTRAS,
  DEFAULT_PRESETS,
  ROVO_V2_URL,
  isRetiringRovoUrl,
  presetsSchema,
  type StdioConnectorConfig,
  type HttpConnectorConfig
} from '../connectors'

describe('connectors registry schema', () => {
  it('parses {} to an empty registry', () => {
    expect(connectorsSchema.parse({})).toEqual({})
  })

  it('fills instance defaults and round-trips unknown kinds and keys', () => {
    const m = connectorsSchema.parse({
      rovo: { kind: 'http', config: { url: 'https://x' } },
      weird: { kind: 'future-kind', config: { blob: [1] }, futureKey: true }
    })
    expect(m.rovo.enabled).toBe(true)
    expect(m.weird.kind).toBe('future-kind')
    expect(m.weird.config).toEqual({ blob: [1] })
    expect((m.weird as Record<string, unknown>).futureKey).toBe(true)
  })

  it('keeps the lastDiscovered tool cache', () => {
    const m = connectorsSchema.parse({
      a: {
        kind: 'stdio',
        lastDiscovered: { at: '2026-07-10T00:00:00Z', tools: [{ name: 'get_x', risk: 'low' }] }
      }
    })
    expect(m.a.lastDiscovered?.tools[0]).toMatchObject({ name: 'get_x', risk: 'low' })
  })

  it('connectorConfig validates per kind; unknown kind → {}; invalid → defaults', () => {
    const s = connectorConfig<StdioConnectorConfig>('stdio', { command: 'npx', args: ['-y'] })
    expect(s.command).toBe('npx')
    expect(s.args).toEqual(['-y'])
    expect(s.env).toEqual({})
    const h = connectorConfig<HttpConnectorConfig>('http', { url: 'https://x' })
    expect(h.transport).toBe('http')
    expect(h.oauth).toBe(false)
    expect(connectorConfig('no-such-kind', { anything: 1 })).toEqual({})
    const bad = connectorConfig<HttpConnectorConfig>('http', { url: 42 })
    expect(bad.url).toBe('')
  })
})

describe('classifyToolName (spec 2.5 conventions)', () => {
  it.each([
    ['getJiraIssue', 'low'],
    ['get_ticket', 'low'],
    ['searchJiraIssuesUsingJql', 'low'],
    ['listSprints', 'low'],
    ['readFile', 'low'],
    ['viewBoard', 'low'],
    ['fetchPage', 'low'],
    ['createJiraIssue', 'medium'],
    ['update_case', 'medium'],
    ['addCommentToJiraIssue', 'medium'],
    ['commentOnPage', 'medium'],
    ['editPage', 'medium'],
    ['deleteJiraIssue', 'high'],
    ['transitionJiraIssue', 'high'],
    ['removeWatcher', 'high'],
    ['mergeBranch', 'high'],
    ['frobnicate', 'medium'], // unmatched → MEDIUM (safe default)
    ['gettingStarted', 'medium'], // 'get' must be a whole first word
    ['getRemovedItems', 'high'], // HIGH verbs win anywhere (over-classifying is the safe direction; overridable)
    // Rovo v2 generic dispatchers: the operation is in the ARGS ({name, inputs}), and the server
    // only runs destructive operations through executeDestructive.
    ['executeDestructive', 'high'],
    ['executeWrite', 'medium'], // creates/edits only, like v1's named creates
    ['executeRead', 'medium'],
    ['execute_destructive', 'medium'] // exact-name match only: not a widened verb
  ])('%s → %s', (name, expected) => {
    expect(classifyToolName(name)).toBe(expected)
  })
})

describe('connectorToolRisk (server destructiveHint raises, never lowers)', () => {
  it('a destructive hint raises a neutrally named tool to HIGH', () => {
    expect(connectorToolRisk('doThing', undefined, false)).toBe('medium')
    expect(connectorToolRisk('doThing', undefined, true)).toBe('high')
  })

  it('a destructive hint raises a LOW-named tool to HIGH', () => {
    expect(connectorToolRisk('getReport', undefined, true)).toBe('high')
  })

  it('no hint leaves a name-convention HIGH alone', () => {
    expect(connectorToolRisk('deleteThing', undefined, false)).toBe('high')
  })

  it("the user's override wins over the hint, in both directions", () => {
    expect(connectorToolRisk('doThing', 'low', true)).toBe('low')
    expect(connectorToolRisk('getReport', 'high', false)).toBe('high')
  })
})

describe('destructiveToolKeys', () => {
  it('collects instance/tool for tools discovered with destructiveHint: true only', () => {
    const map = connectorsSchema.parse({
      acme: {
        kind: 'http',
        lastDiscovered: {
          at: '2026-12-09T00:00:00.000Z',
          tools: [
            { name: 'doThing', risk: 'high', destructiveHint: true },
            { name: 'getReport', risk: 'low', destructiveHint: false },
            { name: 'listThings', risk: 'low' }
          ]
        }
      },
      // never probed: contributes nothing, so its tools keep the name convention
      other: { kind: 'stdio' }
    })
    expect([...destructiveToolKeys(map)]).toEqual(['acme/doThing'])
  })

  it('a persisted destructiveHint: false still parses (it does not fail the registry)', () => {
    const r = connectorsSchema.safeParse({
      acme: {
        kind: 'http',
        lastDiscovered: { at: 'x', tools: [{ name: 't', risk: 'low', destructiveHint: false }] }
      }
    })
    expect(r.success).toBe(true)
  })
})

describe('$secret references', () => {
  it('isSecretRef and collectSecretRefs walk deep', () => {
    expect(isSecretRef({ $secret: 'a' })).toBe(true)
    expect(isSecretRef({ secret: 'a' })).toBe(false)
    expect(isSecretRef('x')).toBe(false)
    const cfg = { env: { TOKEN: { $secret: 't1' } }, headers: [{ $secret: 't2' }], url: 'x' }
    expect(collectSecretRefs(cfg).sort()).toEqual(['t1', 't2'])
  })

  it('resolveSecretRefs substitutes values and reports missing, without mutating', () => {
    const cfg = {
      env: { TOKEN: { $secret: 't1' }, PLAIN: 'v' },
      nested: { k: { $secret: 'gone' } }
    }
    const r = resolveSecretRefs(cfg, (n) => (n === 't1' ? 'sesame' : null))
    expect(r.value).toEqual({ env: { TOKEN: 'sesame', PLAIN: 'v' }, nested: { k: '' } })
    expect(r.missing).toEqual(['gone'])
    expect(cfg.env.TOKEN).toEqual({ $secret: 't1' })
  })
})

describe('forms and preset', () => {
  it('per-kind forms are ordered; none are sensitive; the Rovo card is Authorize-only (Part 3a)', () => {
    for (const form of Object.values(CONNECTOR_FORMS)) {
      const orders = Object.values(form).map((a) => a.order)
      expect(orders).toEqual([...orders].sort((a, b) => a - b))
      for (const a of Object.values(form)) expect(a.sensitive).toBeFalsy()
    }
    expect(ROVO_FORM_EXTRAS).toEqual({})
  })

  it('DEFAULT_PRESETS carries the preconfigurable rovo defaults', () => {
    const rovo = DEFAULT_PRESETS.rovo
    expect(rovo.kind).toBe('http')
    expect(rovo.displayName).toBe('Atlassian Rovo')
    expect(rovo.config).toMatchObject({
      url: 'https://mcp.atlassian.com/v2/mcp',
      transport: 'http',
      oauth: true
    })
    expect(presetsSchema.parse(DEFAULT_PRESETS)).toMatchObject(DEFAULT_PRESETS)
  })

  it('isRetiringRovoUrl flags only /v1/ paths', () => {
    expect(isRetiringRovoUrl('https://mcp.atlassian.com/v1/mcp/authv2')).toBe(true)
    expect(isRetiringRovoUrl('https://mcp.atlassian.com/v1/sse')).toBe(true)
    expect(isRetiringRovoUrl(ROVO_V2_URL)).toBe(false)
    expect(isRetiringRovoUrl('')).toBe(false)
    expect(isRetiringRovoUrl(undefined)).toBe(false)
    expect(isRetiringRovoUrl('not a url')).toBe(false)
  })

  it('presetsSchema round-trips unknown presets and keys', () => {
    const p = presetsSchema.parse({
      s3: { displayName: 'S3 traces', kind: 'future-kind', config: { bucket: 'x' }, extra: 1 }
    })
    expect(p.s3.kind).toBe('future-kind')
    expect((p.s3 as Record<string, unknown>).extra).toBe(1)
    expect(p.s3.links).toEqual({})
  })
})
