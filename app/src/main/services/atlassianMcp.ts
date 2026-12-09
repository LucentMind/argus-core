// Rovo MCP v2 protocol helpers. Pure: no I/O, no SDK import. Shapes are the ones captured live
// on 2026-12-09 (argus-docs/spikes/2026-12-09-rovo-mcp-v2, spec §8). Do not "correct" them from
// tool descriptions or types without a fresh capture.
import type { AtlassianErrorCode } from '../../shared/jira'
import { AtlassianError } from './atlassianError'
import type { AtlassianCloud, AtlassianProduct } from './atlassian'

export interface RovoCallResult {
  text: string
  isError: boolean
}

/** One MCP connection to the Rovo connector, used for every tool call of one operation. */
export interface RovoSession {
  call(name: string, args: Record<string, unknown>): Promise<RovoCallResult>
  close(): Promise<void>
}

export type RovoSessionFactory = (instanceId: string) => Promise<RovoSession>

/** One entry of getAccessibleAtlassianResources' `data.resources`. */
export interface RovoResource {
  cloudId?: unknown
  url?: unknown
  products?: unknown
}

const PRODUCT_DISPLAY: Record<AtlassianProduct, string> = { jira: 'Jira', confluence: 'Confluence' }

function codeFor(status: unknown): AtlassianErrorCode {
  const n = Number(status)
  if (n === 404) return 'not-found'
  if (n === 401 || n === 403) return 'auth'
  return 'http'
}

function describeProblem(p: unknown): string {
  if (typeof p === 'string') return p
  if (p && typeof p === 'object' && typeof (p as { message?: unknown }).message === 'string')
    return (p as { message: string }).message
  return JSON.stringify(p)
}

/**
 * Reads one v2 tool result. Rovo reports failure two ways and both must throw:
 * - protocol error: `isError: true`, text `{"error":true,"message":...,"statusCode":404}`
 * - in-band error: `isError: false`, text `{"data":{"error":"CREATE_FAILED","status":400,...}}`
 * `label` is the operation name used in messages: the inner tool name for executeRead/Write.
 */
export function readRovo<T>(label: string, res: RovoCallResult, instanceId?: string): T {
  let body: unknown
  try {
    body = JSON.parse(res.text)
  } catch {
    body = undefined
  }
  if (res.isError) {
    const b = body as { message?: unknown; statusCode?: unknown } | undefined
    if (b && typeof b === 'object' && typeof b.message === 'string')
      throw new AtlassianError(codeFor(b.statusCode), `${label}: ${b.message}`, instanceId)
    throw new AtlassianError('http', `${label}: ${res.text || 'failed'}`, instanceId)
  }
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined
  if (data === undefined || data === null)
    throw new AtlassianError(
      'http',
      `Atlassian returned an unexpected response from ${label}`,
      instanceId
    )
  if (typeof data === 'object' && !Array.isArray(data)) {
    const d = data as { error?: unknown; status?: unknown; message?: unknown; problems?: unknown }
    if (d.error) {
      const msg = typeof d.message === 'string' ? d.message : String(d.error)
      const first =
        Array.isArray(d.problems) && d.problems.length > 0
          ? ` (${describeProblem(d.problems[0])})`
          : ''
      throw new AtlassianError(codeFor(d.status), `${label}: ${msg}${first}`, instanceId)
    }
  }
  return data as T
}

/** First resource carrying `product` (products are `{ id, access }` objects, spec §8.5). */
export function pickResource(
  resources: RovoResource[],
  product: AtlassianProduct,
  instanceId?: string
): AtlassianCloud {
  for (const r of resources) {
    if (typeof r.cloudId !== 'string' || typeof r.url !== 'string') continue
    if (!Array.isArray(r.products)) continue
    const has = r.products.some(
      (p) => !!p && typeof p === 'object' && (p as { id?: unknown }).id === product
    )
    if (has) return { cloudId: r.cloudId, siteUrl: r.url.replace(/\/+$/, '') }
  }
  throw new AtlassianError(
    'not-configured',
    `The Atlassian connector's site has no ${PRODUCT_DISPLAY[product]} — check the site in Settings → Connectors.`,
    instanceId
  )
}

/** The `cursor` query value of a v2 `_links.next` path, or null when there is no next page. */
export function cursorFromNext(next: unknown): string | null {
  if (typeof next !== 'string' || !next) return null
  try {
    return new URL(next, 'https://placeholder.invalid').searchParams.get('cursor')
  } catch {
    return null
  }
}

/** A signed media URL from a tool result, refused unless it is https on Atlassian's media host.
 *  The URL comes from a server response and Argus fetches it: this is the SSRF guard. The error
 *  never echoes the URL (it carries a token). */
export function assertMediaUrl(raw: unknown, instanceId?: string): URL {
  let u: URL | null = null
  if (typeof raw === 'string') {
    try {
      u = new URL(raw)
    } catch {
      u = null
    }
  }
  if (!u || u.protocol !== 'https:' || u.hostname !== 'api.media.atlassian.com')
    throw new AtlassianError(
      'http',
      'Atlassian returned a file link on an unexpected host — refusing to fetch it.',
      instanceId
    )
  return u
}

/** Removes a signed URL from an error message before it can surface anywhere. */
export function scrubUrl(message: string, url: string): string {
  return message.split(url).join('<download link>')
}

/**
 * Phase 1 of uploadAttachmentToJiraIssue returns a curl command string, not structured fields
 * (captured 2026-12-09). Argus never runs it: it takes the one media URL and the two headers
 * and POSTs the bytes itself. Strict on purpose: anything unexpected → null, and the caller
 * fails that one RCA step with a workaround instead of guessing.
 */
export function parseMediaUploadCommand(
  cmd: string
): { url: string; headers: { Authorization: string; 'X-Client-Id': string } } | null {
  const tokens: Array<{ flag: string } | { value: string }> = [
    ...cmd.matchAll(/(--?[A-Za-z][\w-]*)|'([^']*)'/g)
  ].map((m) => (m[1] !== undefined ? { flag: m[1] } : { value: m[2] }))
  const urls: string[] = []
  const headers: Record<string, string> = {}
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if ('flag' in t) {
      const next = tokens[i + 1]
      if ((t.flag === '--header' || t.flag === '-H') && next && 'value' in next) {
        const sep = next.value.indexOf(':')
        if (sep > 0)
          headers[next.value.slice(0, sep).trim().toLowerCase()] = next.value.slice(sep + 1).trim()
        i++
      } else if (t.flag === '--data-binary' && next && 'value' in next) {
        i++
      }
      continue
    }
    urls.push(t.value)
  }
  if (urls.length !== 1) return null
  let u: URL
  try {
    u = new URL(urls[0])
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.hostname !== 'api.media.atlassian.com') return null
  if (u.pathname !== '/file/binary') return null
  const auth = headers['authorization']
  const client = headers['x-client-id']
  if (!auth?.startsWith('Bearer ') || !client) return null
  return { url: u.href, headers: { Authorization: auth, 'X-Client-Id': client } }
}

/** One-shot v2 tool call for callers outside AtlassianClient (RCA posting): one session, one
 *  call, readRovo, always closed. */
export function rovoToolCaller(
  open: RovoSessionFactory
): (instanceId: string, name: string, args: Record<string, unknown>) => Promise<unknown> {
  return async (instanceId, name, args) => {
    const session = await open(instanceId)
    try {
      const label = name.startsWith('execute') && typeof args.name === 'string' ? args.name : name
      return readRovo<unknown>(label, await session.call(name, args), instanceId)
    } finally {
      await session.close().catch(() => {})
    }
  }
}
