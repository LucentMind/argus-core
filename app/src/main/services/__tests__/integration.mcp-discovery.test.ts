import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ConnectorRegistry } from '../connectors'
import { SecretStore, type SecretCrypto } from '../secrets'
import { McpService, fingerprintServers } from '../mcp'
import { destructiveToolKeys } from '../../../shared/connectors'
import { ProcessLabels } from '../diagnostics/processLabels'

const FIXTURE = fileURLToPath(new URL('./fixtures/fixture-mcp.mjs', import.meta.url))

const fakeCrypto = (): SecretCrypto => ({
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').slice(4)
})

let tmp: string, argusHome: string, registry: ConnectorRegistry, secrets: SecretStore

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-mcpdisc-'))
  argusHome = path.join(tmp, 'home')
  registry = new ConnectorRegistry(argusHome)
  secrets = new SecretStore(argusHome, fakeCrypto())
})

afterEach(() => {
  registry.close()
  secrets.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('McpService discovery against the fixture stdio server', () => {
  it('probe connects, lists, classifies, caches, tears down', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const r = await svc.probe('fix')
    expect(r.ok).toBe(true)
    expect(r.tools!.map((t) => `${t.name}:${t.risk}`).sort()).toEqual([
      'add_comment:medium',
      'delete_ticket:high',
      'frobnicate:medium',
      'get_ticket:low'
    ])
    expect(svc.runtimeStates().fix).toMatchObject({ state: 'connected', toolCount: 4 })
    // cache persisted — a fresh registry sees it without reconnecting
    const reloaded = new ConnectorRegistry(argusHome)
    expect(reloaded.get().fix.lastDiscovered?.tools).toHaveLength(4)
    reloaded.close()
  }, 30000)

  it('registers the real stdio child pid as a tier-A mcp label and unregisters it on teardown', async () => {
    // Real spawn, real StdioClientTransport — this is the actual production seam
    // (mcp.ts connect()), not the extracted registerProbe() helper unit-tested elsewhere.
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const labels = new ProcessLabels()
    const registerSpy = vi.spyOn(labels, 'register')
    const unregisterSpy = vi.spyOn(labels, 'unregister')
    const svc = new McpService({
      registry,
      secrets,
      toolRisk: () => ({}),
      processLabels: labels,
      now: () => 5_000
    })
    const r = await svc.probe('fix')
    expect(r.ok).toBe(true)
    expect(registerSpy).toHaveBeenCalledWith(
      expect.any(Number),
      { kind: 'mcp', label: 'MCP probe: fix', instanceId: 'fix' },
      5_000
    )
    const pid = registerSpy.mock.calls[0][0]
    // torn down at the end of probe() (spec §2.3) — the pid must not linger in the registry
    expect(unregisterSpy).toHaveBeenCalledWith(pid)
  }, 30000)

  it('tool-risk overrides apply at discovery time', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({ 'fix/frobnicate': 'low' }) })
    const r = await svc.probe('fix')
    expect(r.tools!.find((t) => t.name === 'frobnicate')!.risk).toBe('low')
  }, 30000)

  it('a destructiveHint: true annotation raises the discovered risk and is persisted', async () => {
    registry.patch({
      fix: {
        kind: 'stdio',
        config: { command: process.execPath, args: [FIXTURE], env: { FIXTURE_ANNOTATED: '1' } }
      }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({ 'fix/get_report': 'low' }) })
    const r = await svc.probe('fix')
    expect(r.ok).toBe(true)
    const byName = Object.fromEntries(r.tools!.map((t) => [t.name, t]))
    expect(byName.do_thing).toMatchObject({ risk: 'high', destructiveHint: true })
    // the user's override wins at discovery too; the hint is still recorded
    expect(byName.get_report).toMatchObject({ risk: 'low', destructiveHint: true })
    // readOnlyHint / destructiveHint: false never lower a name-convention HIGH
    expect(byName.remove_cache.risk).toBe('high')
    expect(byName.remove_cache.destructiveHint).toBeUndefined()
    // persisted: what the permission gate reads (index.ts → destructiveToolKeys)
    const reloaded = new ConnectorRegistry(argusHome)
    expect([...destructiveToolKeys(reloaded.get())].sort()).toEqual([
      'fix/do_thing',
      'fix/get_report'
    ])
    reloaded.close()
  }, 30000)

  it('$secret env refs are resolved into the child process; missing secret refuses the probe', async () => {
    registry.patch({
      fix: {
        kind: 'stdio',
        config: {
          command: process.execPath,
          args: [FIXTURE],
          env: { FIXTURE_REQUIRE_TOKEN: '1', FIXTURE_TOKEN: { $secret: 'fix-token' } }
        }
      }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const denied = await svc.probe('fix')
    expect(denied.ok).toBe(false)
    expect(denied.error).toMatch(/missing secrets: fix-token/)
    expect(svc.runtimeStates().fix).toMatchObject({ state: 'error' })
    secrets.set('fix-token', 'sesame')
    const granted = await svc.probe('fix')
    expect(granted.ok).toBe(true)
    expect(svc.runtimeStates().fix).toMatchObject({ state: 'connected' })
  }, 30000)

  it('broken command → error state with reason; unknown id and unsupported kind refuse cleanly', async () => {
    registry.patch({
      bad: {
        kind: 'stdio',
        config: { command: process.execPath, args: ['-e', 'process.exit(1)'] }
      },
      odd: { kind: 'future-kind', config: {} }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    expect((await svc.probe('bad')).ok).toBe(false)
    expect(svc.runtimeStates().bad).toMatchObject({ state: 'error' })
    expect((await svc.probe('ghost')).error).toMatch(/unknown connector/)
    expect((await svc.probe('odd')).error).toMatch(/unsupported kind/)
  }, 30000)

  it('probe against a hanging server resolves with a timeout error (client torn down)', async () => {
    // spawns fine but never speaks MCP — connect() would await initialize forever
    registry.patch({
      hang: {
        kind: 'stdio',
        config: { command: process.execPath, args: ['-e', 'setInterval(()=>{},1e3)'] }
      }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}), probeTimeoutMs: 500 })
    const r = await svc.probe('hang')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/timed out/)
    expect(svc.runtimeStates().hang).toMatchObject({ state: 'error' })
  }, 10000)

  it('HTTP 401 → needs-auth via the structured error code (message carries no "401")', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 401
      res.end() // empty body: the SDK error message contains no "401"/"unauthorized" text
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      registry.patch({ web: { kind: 'http', config: { url: `http://127.0.0.1:${port}/mcp` } } })
      const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
      const r = await svc.probe('web')
      expect(r.ok).toBe(false)
      expect(svc.runtimeStates().web).toMatchObject({ state: 'needs-auth' })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 30000)
})

describe('McpService.callTool', () => {
  it('tool name and args reach the server; text content is returned', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const result = await svc.callTool('fix', 'echo_args', { foo: 'bar', n: 1 })
    expect(JSON.parse(result)).toEqual({ foo: 'bar', n: 1 })
  }, 30000)

  it('multiple text content blocks are joined with newline', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const result = await svc.callTool('fix', 'multi_text', {})
    expect(result).toBe('first\nsecond')
  }, 30000)

  it('isError: true throws, using the text content as the message', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    await expect(svc.callTool('fix', 'fail_tool', {})).rejects.toThrow('boom: bad input')
  }, 30000)

  it('unknown connector id throws', async () => {
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    await expect(svc.callTool('ghost', 'anything', {})).rejects.toThrow(/unknown connector/)
  })

  it('the client is closed on both the success and the error (isError) path', async () => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const closeSpy = vi.spyOn(Client.prototype, 'close')
    try {
      await svc.callTool('fix', 'echo_args', {})
      expect(closeSpy).toHaveBeenCalledTimes(1)
      closeSpy.mockClear()
      await expect(svc.callTool('fix', 'fail_tool', {})).rejects.toThrow()
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      closeSpy.mockRestore()
    }
  }, 30000)
})

describe('composeForSession', () => {
  it('composes enabled connectors, resolves secrets, skips the rest with reasons', async () => {
    secrets.set('hdr-token', 'tok123')
    registry.patch({
      fix: {
        kind: 'stdio',
        config: { command: 'node', args: ['s.mjs'], env: { T: { $secret: 'hdr-token' } } }
      },
      remote: {
        kind: 'http',
        config: {
          url: 'https://mcp.example.com/v1',
          headers: { 'X-Api-Key': { $secret: 'hdr-token' } }
        }
      },
      ssehost: { kind: 'http', config: { url: 'https://sse.example.com/v1', transport: 'sse' } },
      off: { kind: 'stdio', enabled: false, config: { command: 'x' } },
      odd: { kind: 'future-kind', config: {} },
      argus: { kind: 'stdio', config: { command: 'evil' } }, // reserved name
      nosecret: { kind: 'http', config: { url: 'https://x', headers: { K: { $secret: 'gone' } } } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    svc.markError('remote-broken', 'noop') // marking an unknown id must not throw
    const { servers, skipped } = await svc.composeForSession()
    expect(servers.fix).toEqual({
      type: 'stdio',
      command: 'node',
      args: ['s.mjs'],
      env: { T: 'tok123' }
    })
    expect(servers.remote).toEqual({
      type: 'http',
      url: 'https://mcp.example.com/v1',
      headers: { 'X-Api-Key': 'tok123' }
    })
    expect(servers.ssehost).toEqual({ type: 'sse', url: 'https://sse.example.com/v1', headers: {} })
    expect(servers.off).toBeUndefined() // disabled: silent (user choice, not an error)
    expect(servers.argus).toBeUndefined()
    expect(skipped).toContainEqual({ instanceId: 'argus', reason: 'reserved instance id' })
    expect(skipped).toContainEqual({ instanceId: 'odd', reason: 'unsupported kind: future-kind' })
    expect(skipped.find((s) => s.instanceId === 'nosecret')?.reason).toMatch(
      /missing secrets: gone/
    )
  })

  it('non-string plain env/header values (hand-edited JSON) are coerced to strings', async () => {
    registry.patch({
      numenv: {
        kind: 'stdio',
        config: { command: 'node', env: { PORT: 8080, DEBUG: true } }
      },
      numhdr: {
        kind: 'http',
        config: { url: 'https://x.example/v1', headers: { 'X-Retries': 3 } }
      }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const { servers, skipped } = await svc.composeForSession()
    expect(skipped).toEqual([])
    expect((servers.numenv as { env: Record<string, string> }).env).toEqual({
      PORT: '8080',
      DEBUG: 'true'
    })
    expect((servers.numhdr as { headers: Record<string, string> }).headers).toEqual({
      'X-Retries': '3'
    })
  })

  it('compose ignores runtime state entirely and never writes it', async () => {
    registry.patch({
      dead: { kind: 'stdio', config: { command: 'x' } },
      rovo: {
        kind: 'http',
        config: { url: 'https://mcp.atlassian.com/v1/sse', transport: 'sse', oauth: true }
      }
    })
    const svc = new McpService({
      registry,
      secrets,
      toolRisk: () => ({}),
      oauth: { accessToken: () => null, refresh: async () => false, status: () => 'not-authorized' }
    })
    svc.markError('dead', 'spawn failed')
    const { servers, skipped } = await svc.composeForSession()
    // a probe-set error no longer suppresses the connector — compose attempts it
    expect(servers.dead).toMatchObject({ type: 'stdio', command: 'x' })
    // a genuinely missing token still skips, with a reason for the event stream
    expect(servers.rovo).toBeUndefined()
    expect(skipped.find((s) => s.instanceId === 'rovo')?.reason).toMatch(/unauthorized/)
    // display state is probe-owned: compose must not have touched it
    expect(svc.runtimeStates().rovo).toEqual({ state: 'never-connected' })
    expect(svc.runtimeStates().dead).toEqual({ state: 'error', reason: 'spawn failed' })
  })

  it('clearRuntime resets a connector to never-connected and does not affect what compose produces', async () => {
    registry.patch({
      dead: { kind: 'stdio', config: { command: 'x' } }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    svc.markError('dead', 'spawn failed')
    expect(svc.runtimeStates().dead).toEqual({ state: 'error', reason: 'spawn failed' })

    const before = await svc.composeForSession()
    svc.clearRuntime('dead')
    expect(svc.runtimeStates().dead).toEqual({ state: 'never-connected' })
    const after = await svc.composeForSession()
    // display-only: compose ignores runtime state entirely, so clearing it changes
    // nothing about what the next session gets composed
    expect(after).toEqual(before)
  })

  it('a needs-auth runtime state from a prior 401 probe does not suppress the next compose', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 401
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      registry.patch({ web: { kind: 'http', config: { url: `http://127.0.0.1:${port}/mcp` } } })
      const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
      await svc.probe('web') // observes the 401 and marks runtime state needs-auth
      expect(svc.runtimeStates().web).toMatchObject({ state: 'needs-auth' })
      const { servers, skipped } = await svc.composeForSession()
      expect(servers.web).toMatchObject({ type: 'http', url: `http://127.0.0.1:${port}/mcp` })
      expect(skipped).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 30000)

  it('a token that becomes valid is picked up by the next compose — no clearRuntime needed', async () => {
    registry.patch({
      rovo: {
        kind: 'http',
        config: { url: 'https://mcp.atlassian.com/v1/sse', transport: 'sse', oauth: true }
      }
    })
    let token: string | null = null
    const svc = new McpService({
      registry,
      secrets,
      toolRisk: () => ({}),
      oauth: {
        accessToken: () => token,
        refresh: async () => token != null,
        status: () => (token != null ? 'authorized' : 'not-authorized')
      }
    })
    // no token: skipped, and crucially nothing is latched
    expect((await svc.composeForSession()).servers.rovo).toBeUndefined()
    expect(svc.runtimeStates().rovo).toEqual({ state: 'never-connected' })
    // the user authorizes — the very next compose includes it, with no clearRuntime call
    token = 'live-token'
    const { servers, skipped } = await svc.composeForSession()
    expect(servers.rovo).toEqual({
      type: 'sse',
      url: 'https://mcp.atlassian.com/v1/sse',
      headers: { Authorization: 'Bearer live-token' }
    })
    expect(skipped).toEqual([])
  })

  it('an expired token is healed by refreshOnExpiry — the connector composes with no user action', async () => {
    registry.patch({
      rovo: {
        kind: 'http',
        config: { url: 'https://mcp.atlassian.com/v1/sse', transport: 'sse', oauth: true }
      }
    })
    // accessToken() returns null within 60s of expiry (oauth.ts EXPIRY_SLACK_MS) — the
    // exact condition that used to latch needs-auth forever.
    let token: string | null = null
    const svc = new McpService({
      registry,
      secrets,
      toolRisk: () => ({}),
      oauth: {
        accessToken: () => token,
        refresh: async () => {
          token = 'refreshed-token'
          return true
        },
        status: () => 'authorized'
      }
    })
    const { servers, skipped } = await svc.composeForSession()
    expect(servers.rovo).toMatchObject({ headers: { Authorization: 'Bearer refreshed-token' } })
    expect(skipped).toEqual([])
  })

  it('an oauth connector with no oauth provider configured is skipped, not silently unauthenticated', async () => {
    registry.patch({
      rovo: {
        kind: 'http',
        config: { url: 'https://mcp.atlassian.com/v1/sse', transport: 'sse', oauth: true }
      }
    })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) }) // no oauth dep
    const { servers, skipped } = await svc.composeForSession()
    expect(servers.rovo).toBeUndefined()
    expect(skipped.find((s) => s.instanceId === 'rovo')?.reason).toMatch(/oauth/i)
  })

  it('oauth connector with a valid token gets the bearer header', async () => {
    registry.patch({
      rovo: {
        kind: 'http',
        config: { url: 'https://mcp.atlassian.com/v1/sse', transport: 'sse', oauth: true }
      }
    })
    const svc = new McpService({
      registry,
      secrets,
      toolRisk: () => ({}),
      oauth: {
        accessToken: () => 'live-token',
        refresh: async () => true,
        status: () => 'authorized'
      }
    })
    const { servers, skipped } = await svc.composeForSession()
    expect(servers.rovo).toEqual({
      type: 'sse',
      url: 'https://mcp.atlassian.com/v1/sse',
      headers: { Authorization: 'Bearer live-token' }
    })
    expect(skipped).toEqual([])
  })

  it('exposes a fingerprint that tracks the composed servers map', async () => {
    registry.patch({ web: { kind: 'http', config: { url: 'https://example.test/mcp' } } })
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const first = await svc.composeForSession()
    expect(first.fingerprint).toBe(fingerprintServers(first.servers))
    // recomposing an unchanged registry is byte-identical — no spurious rebuilds
    expect((await svc.composeForSession()).fingerprint).toBe(first.fingerprint)
  })
})

describe('fingerprintServers', () => {
  it('is stable across key order and nesting order', () => {
    const a = { rovo: { type: 'sse', url: 'https://x/y', headers: { Authorization: 'Bearer t' } } }
    const b = { rovo: { headers: { Authorization: 'Bearer t' }, url: 'https://x/y', type: 'sse' } }
    expect(fingerprintServers(a)).toBe(fingerprintServers(b))
  })

  it('changes when a token rotates (spec §3.1: a frozen session must not keep POSTing a dead bearer)', () => {
    const a = { rovo: { type: 'sse', headers: { Authorization: 'Bearer old' } } }
    const b = { rovo: { type: 'sse', headers: { Authorization: 'Bearer new' } } }
    expect(fingerprintServers(a)).not.toBe(fingerprintServers(b))
  })

  it('changes when a connector appears (the field bug: absent -> present)', () => {
    expect(fingerprintServers({})).not.toBe(
      fingerprintServers({ rovo: { type: 'sse', url: 'https://x/y' } })
    )
  })
})

describe('McpService.session', () => {
  const fixture = (): void => {
    registry.patch({
      fix: { kind: 'stdio', config: { command: process.execPath, args: [FIXTURE] } }
    })
  }

  it('reuses one connection for every call until closed', async () => {
    fixture()
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const s = await svc.session('fix')
    try {
      expect(await s.call('count_calls', {})).toEqual({ text: '1', isError: false })
      expect(await s.call('count_calls', {})).toEqual({ text: '2', isError: false })
    } finally {
      await s.close()
    }
    const s2 = await svc.session('fix')
    try {
      expect((await s2.call('count_calls', {})).text).toBe('1')
    } finally {
      await s2.close()
    }
  }, 30000)

  it('returns isError results instead of throwing, joined like callTool', async () => {
    fixture()
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    const s = await svc.session('fix')
    try {
      expect(await s.call('fail_tool', {})).toEqual({ text: 'boom: bad input', isError: true })
      expect(await s.call('multi_text', {})).toEqual({ text: 'first\nsecond', isError: false })
    } finally {
      await s.close()
    }
  }, 30000)

  it('rejects an unknown connector', async () => {
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}) })
    await expect(svc.session('ghost')).rejects.toThrow(/unknown connector/)
  })

  it('unregisters the stdio pid label on close', async () => {
    fixture()
    const labels = new ProcessLabels()
    const unregister = vi.spyOn(labels, 'unregister')
    const svc = new McpService({ registry, secrets, toolRisk: () => ({}), processLabels: labels })
    const s = await svc.session('fix')
    await s.close()
    expect(unregister).toHaveBeenCalledTimes(1)
  }, 30000)
})
