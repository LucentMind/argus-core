import os from 'node:os'
import { describe, it, expect, vi } from 'vitest'
import { createClaudeDriver, type CreateQueryFn } from '..'
import { runClaudeHeadless } from '../headless'
import { agentScratchCwd } from '../../../scratchCwd'

/** A scripted query handle: yields the given SDK messages, then a success result. `result`
 *  lets a test control what the terminal `result` message itself carries (usage, cost) —
 *  omitted means a bare `{ type: 'result', subtype: 'success' }`, mirroring a real result
 *  message with no usage field. */
function scriptedQuery(
  texts: string[],
  result: Record<string, unknown> = {}
): {
  fn: CreateQueryFn
  interrupts: number
  opts: () => Record<string, unknown>
} {
  let interrupts = 0
  let captured: Record<string, unknown> = {}
  const fn: CreateQueryFn = (args) => {
    captured = args.options
    return {
      async *[Symbol.asyncIterator]() {
        for (const t of texts) {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: t }] } }
        }
        yield { type: 'result', subtype: 'success', ...result }
      },
      interrupt: async () => {
        interrupts++
      }
    }
  }
  return {
    fn,
    get interrupts() {
      return interrupts
    },
    opts: () => captured
  } as never
}

/** A query handle whose iterator never yields, so nothing but the timeout or an abort can
 *  settle the run's race. Counts interrupts, which is how the run reaps the CLI.
 *  Written as a plain object with a hand-rolled `next()` rather than an `async *` generator:
 *  a generator body with no `yield` in it trips eslint's `require-yield`. */
function hangingQuery(): { fn: CreateQueryFn; interrupts: () => number } {
  let interrupts = 0
  const fn: CreateQueryFn = () =>
    ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
      interrupt: async () => {
        interrupts++
      }
    }) as never
  return { fn, interrupts: () => interrupts }
}

describe('claude runHeadless', () => {
  it('declares the capability and exposes the method', () => {
    const d = createClaudeDriver()
    expect(d.capabilities.headlessOneShot).toBe(true)
    expect(typeof d.runHeadless).toBe('function')
  })

  it('returns the last assistant text and passes the model through', async () => {
    const q = scriptedQuery(['first', 'final answer'])
    const d = createClaudeDriver(q.fn)
    const result = await d.runHeadless!('prompt', {
      argusHome: '/tmp/argus',
      model: 'claude-sonnet-5'
    })
    expect(result.text).toBe('final answer')
    expect(q.opts()).toMatchObject({ model: 'claude-sonnet-5', maxTurns: 1, allowedTools: [] })
  })

  it('extracts usage (tokens, cost, duration) from a result message that reports them', async () => {
    const q = scriptedQuery(['final answer'], {
      usage: { input_tokens: 123, output_tokens: 45 },
      total_cost_usd: 0.0067
    })
    const d = createClaudeDriver(q.fn)
    const result = await d.runHeadless!('prompt', { argusHome: '/tmp/argus' })
    expect(result.usage).toMatchObject({ inputTokens: 123, outputTokens: 45, costUsd: 0.0067 })
    expect(result.usage?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('leaves token/cost fields undefined (never a fabricated 0) when the result message carries no usage', async () => {
    const q = scriptedQuery(['final answer']) // bare { type: 'result', subtype: 'success' }
    const d = createClaudeDriver(q.fn)
    const result = await d.runHeadless!('prompt', { argusHome: '/tmp/argus' })
    expect(result.usage?.inputTokens).toBeUndefined()
    expect(result.usage?.outputTokens).toBeUndefined()
    expect(result.usage?.costUsd).toBeUndefined()
    expect(result.usage).not.toHaveProperty('inputTokens')
    expect(result.usage).not.toHaveProperty('outputTokens')
    expect(result.usage).not.toHaveProperty('costUsd')
    expect(typeof result.usage?.durationMs).toBe('number')
  })

  it('omits model and cliPath when not supplied', async () => {
    const q = scriptedQuery(['ok'])
    const d = createClaudeDriver(q.fn)
    await d.runHeadless!('prompt', { argusHome: '/tmp/argus' })
    expect(q.opts()).not.toHaveProperty('model')
    expect(q.opts()).not.toHaveProperty('pathToClaudeCodeExecutable')
  })

  it('interrupts the query even when the run throws', async () => {
    const q = scriptedQuery([]) // no assistant text -> throws
    const d = createClaudeDriver(q.fn)
    await expect(d.runHeadless!('prompt', { argusHome: '/tmp/argus' })).rejects.toThrow(
      /returned no text/
    )
    expect(q.interrupts).toBe(1)
  })

  it('falls back to resolveCliPath when opts.cliPath is absent (packaged-build escape)', async () => {
    const q = scriptedQuery(['ok'])
    const resolveCliPath = vi.fn(() => '/asar-unpacked/claude.exe')
    const result = await runClaudeHeadless(
      'prompt',
      { argusHome: '/tmp/argus' },
      q.fn,
      resolveCliPath
    )
    expect(result.text).toBe('ok')
    expect(resolveCliPath).toHaveBeenCalledTimes(1)
    expect(q.opts()).toMatchObject({ pathToClaudeCodeExecutable: '/asar-unpacked/claude.exe' })
  })

  it('prefers opts.cliPath over the resolver fallback, and never calls the resolver', async () => {
    const q = scriptedQuery(['ok'])
    const resolveCliPath = vi.fn(() => '/should-not-be-used')
    await runClaudeHeadless(
      'prompt',
      { argusHome: '/tmp/argus', cliPath: '/user/configured/claude' },
      q.fn,
      resolveCliPath
    )
    expect(resolveCliPath).not.toHaveBeenCalled()
    expect(q.opts()).toMatchObject({ pathToClaudeCodeExecutable: '/user/configured/claude' })
  })

  it('omits pathToClaudeCodeExecutable when both opts.cliPath and the resolver are absent', async () => {
    const q = scriptedQuery(['ok'])
    await runClaudeHeadless('prompt', { argusHome: '/tmp/argus' }, q.fn, () => null)
    expect(q.opts()).not.toHaveProperty('pathToClaudeCodeExecutable')
  })

  it('pins cwd to an empty scratch dir, not the temp root — an unset cwd inherits the packaged app cwd ("/" on macOS) and trips TCC, but the temp root itself can hold enough entries to make the CLI boot walk take seconds', async () => {
    const q = scriptedQuery(['ok'])
    const d = createClaudeDriver(q.fn)
    await d.runHeadless!('prompt', { argusHome: '/tmp/argus' })
    expect(q.opts()).toMatchObject({ cwd: agentScratchCwd() })
    expect((q.opts() as { cwd: string }).cwd).not.toBe(os.tmpdir())
  })

  it('rejects when the timeout elapses first', async () => {
    vi.useFakeTimers()
    const fn: CreateQueryFn = () => ({
      // eslint-disable-next-line require-yield
      async *[Symbol.asyncIterator]() {
        await new Promise(() => undefined) // never settles
      },
      interrupt: async () => undefined
    })
    const d = createClaudeDriver(fn)
    const p = d.runHeadless!('prompt', { argusHome: '/tmp/argus', timeoutMs: 1000 })
    const assertion = expect(p).rejects.toThrow(/timed out after 1000ms/)
    await vi.advanceTimersByTimeAsync(1001)
    await assertion
    vi.useRealTimers()
  })

  it('rejects and interrupts when the signal aborts', async () => {
    const q = hangingQuery()
    const d = createClaudeDriver(q.fn)
    const ac = new AbortController()
    const p = d.runHeadless!('prompt', { argusHome: os.tmpdir(), signal: ac.signal })
    ac.abort()
    await expect(p).rejects.toThrow('headless run cancelled')
    expect(q.interrupts()).toBe(1)
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const q = hangingQuery()
    const d = createClaudeDriver(q.fn)
    const ac = new AbortController()
    ac.abort()
    await expect(
      d.runHeadless!('prompt', { argusHome: os.tmpdir(), signal: ac.signal })
    ).rejects.toThrow('headless run cancelled')
  })

  it('offers the model NO built-in tools (tools: []), not merely a permission allowlist that denies them', async () => {
    // Live-verified (SDK 0.3.220): with only `allowedTools: []` the model still SEES Read/Bash/...
    // in its prompt, calls one, and the denial spends the single turn → error_max_turns
    // (num_turns=2, stop_reason=tool_use). With `tools: []` the same prompt completes in one
    // turn. So the one-shot must pin BOTH: `tools` removes the offer, `allowedTools` the grant.
    const q = scriptedQuery(['ok'])
    const d = createClaudeDriver(q.fn)
    await d.runHeadless!('prompt', { argusHome: '/tmp/argus' })
    expect(q.opts()).toMatchObject({ tools: [], allowedTools: [], maxTurns: 1 })
  })

  it('surfaces num_turns/stop_reason/terminal_reason/errors on a non-success result, so a repeat of a cap hit is diagnosable', async () => {
    const q = scriptedQuery(['partial'], {
      subtype: 'error_max_turns',
      num_turns: 2,
      stop_reason: 'max_turns',
      terminal_reason: 'turn_limit',
      errors: ['model requested a continuation turn']
    })
    const d = createClaudeDriver(q.fn)
    await expect(d.runHeadless!('prompt', { argusHome: '/tmp/argus' })).rejects.toThrow(
      /error_max_turns.*num_turns=2.*stop_reason=max_turns.*terminal_reason=turn_limit.*model requested a continuation turn/
    )
  })

  it('omits diagnostic fields the result message did not report, rather than printing "undefined"', async () => {
    const q = scriptedQuery(['partial'], { subtype: 'error_during_execution' })
    const d = createClaudeDriver(q.fn)
    const err = await d.runHeadless!('prompt', { argusHome: '/tmp/argus' }).catch((e) => e)
    expect((err as Error).message).toBe('headless run failed: error_during_execution')
  })

  // Captured from the bundled CLI (2.1.299) with an invalid API key: an API error ends the turn
  // as subtype "success" with is_error: true, and the error text arrives as the assistant's
  // text. Returning it as output turned a failed login into a reference draft that read
  // "Failed to authenticate: OAuth session expired and could not be refreshed".
  it('rejects a "success" result flagged is_error, instead of returning the error text as output', async () => {
    const q = scriptedQuery(
      ['Failed to authenticate: OAuth session expired and could not be refreshed'],
      {
        is_error: true,
        result: 'Failed to authenticate: OAuth session expired and could not be refreshed'
      }
    )
    const d = createClaudeDriver(q.fn)
    await expect(d.runHeadless!('prompt', { argusHome: '/tmp/argus' })).rejects.toThrow(
      'headless run failed: Failed to authenticate: OAuth session expired and could not be refreshed'
    )
    expect(q.interrupts).toBe(1)
  })

  it('names the API error when an is_error result carries no text of its own', async () => {
    const q = scriptedQuery([], { is_error: true })
    const d = createClaudeDriver(q.fn)
    await expect(d.runHeadless!('prompt', { argusHome: '/tmp/argus' })).rejects.toThrow(
      'headless run failed: the model API returned an error'
    )
  })
})
