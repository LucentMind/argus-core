// Synthetic Rovo MCP v2 payloads, shaped exactly like the live captures of 2026-12-09
// (argus-docs/spikes/2026-12-09-rovo-mcp-v2). Every identifying value is made up.
import type { RovoCallResult, RovoSession, RovoSessionFactory } from '../../atlassianMcp'
import type { AtlassianAuth } from '../../atlassian'

export const CLOUD = '00000000-0000-4000-8000-000000000001'
export const SITE = 'https://example.atlassian.net'
export const USER = { accountId: 'test:0001', displayName: 'Test User' }

export const RESOURCES = {
  resources: [
    {
      cloudId: CLOUD,
      url: SITE,
      products: [
        { id: 'jira', access: 'read-write' },
        { id: 'confluence', access: 'read-write' }
      ]
    }
  ]
}

/** getJiraIssue view:'full' + markdown for NAV-7 — the same ticket atlassian.test.ts serves over REST. */
export const V2_ISSUE = {
  id: '10004',
  key: 'NAV-7',
  fields: {
    summary: 'Route flickers',
    description: 'desc here',
    status: { name: 'In Progress', id: '3', statusCategory: { key: 'indeterminate' } },
    labels: ['nav'],
    reporter: { displayName: 'Ada' },
    created: '2026-07-01T00:00:00.000+0000',
    updated: '2026-07-09T00:00:00.000+0000',
    attachment: [
      {
        id: '10001',
        filename: 'trace.binlog',
        author: USER,
        size: 123,
        mimeType: 'application/octet-stream',
        created: '2026-07-02T00:00:00.000+0000',
        content: `${SITE}/rest/api/3/attachment/content/10001`
      }
    ],
    issuelinks: [],
    comment: { comments: [], maxResults: 0, total: 0, startAt: 0 },
    customFields: {}
  },
  appliedContentFormat: 'markdown'
}

/** The same ticket as REST /rest/api/3/issue/NAV-7 returns it (ADF description). */
export const REST_ISSUE = {
  key: 'NAV-7',
  fields: {
    ...V2_ISSUE.fields,
    description: {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'desc here' }] }]
    }
  }
}

export const LINK_TYPES = {
  issueLinkTypes: [
    { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
    { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' }
  ]
}

export const MCP_AUTH = (): AtlassianAuth => ({
  instanceId: 'rovo',
  transport: 'mcp',
  oauth: {
    serverUrl: 'https://mcp.atlassian.com/v2/mcp',
    accessToken: () => 'unused-by-mcp',
    refresh: async () => undefined
  }
})

/** Returned by a handler to emit a raw result (protocol errors, malformed text). */
export const raw = (text: string, isError: boolean): { __raw: RovoCallResult } => ({
  __raw: { text, isError }
})
export const protocolError = (statusCode: number, message: string): { __raw: RovoCallResult } =>
  raw(JSON.stringify({ error: true, message, statusCode }), true)

type Handler = (args: Record<string, unknown>) => unknown

/**
 * A fake RovoSessionFactory. Handlers are keyed by primary tool name, or by
 * `executeRead:<name>` / `executeWrite:<name>` for deferred tools (they receive `inputs`).
 * A handler's return value is wrapped as `{ data }`, unless it is a `raw(...)` result.
 * An unhandled tool answers like the live server does for an unknown operation.
 */
export function fakeRovo(handlers: Record<string, Handler>): {
  factory: RovoSessionFactory
  calls: Array<{ name: string; args: Record<string, unknown> }>
  stats: () => { opened: number; closed: number }
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  let opened = 0
  let closed = 0
  const factory: RovoSessionFactory = async () => {
    opened += 1
    const session: RovoSession = {
      call: async (name, args) => {
        calls.push({ name, args })
        const deferred = name === 'executeRead' || name === 'executeWrite'
        const key = deferred ? `${name}:${String(args.name)}` : name
        const h = handlers[key]
        if (!h)
          return {
            text: JSON.stringify({
              error: true,
              message: `Unknown operation "${key}".`,
              statusCode: 400
            }),
            isError: true
          }
        const out = h(deferred ? ((args.inputs ?? {}) as Record<string, unknown>) : args)
        if (out && typeof out === 'object' && '__raw' in out)
          return (out as { __raw: RovoCallResult }).__raw
        return { text: JSON.stringify({ data: out }), isError: false }
      },
      close: async () => {
        closed += 1
      }
    }
    return session
  }
  return { factory, calls, stats: () => ({ opened, closed }) }
}

/** listJiraIssueComments pages. `updated` appears only on an edited comment (spec §8.1). */
export const COMMENT_PAGES = [
  {
    startAt: 0,
    maxResults: 1,
    total: 2,
    isLast: false,
    appliedContentFormat: 'markdown',
    comments: [
      {
        id: '10000',
        author: USER,
        body: 'Reproduced on **1.1.0**.',
        created: '2026-12-09T15:19+0100'
      }
    ]
  },
  {
    startAt: 1,
    maxResults: 1,
    total: 2,
    isLast: true,
    appliedContentFormat: 'markdown',
    comments: [
      {
        id: '10001',
        author: USER,
        body: 'Suspect the state machine (edited)',
        created: '2026-12-09T15:19+0100',
        updated: '2026-12-09T17:23+0100'
      }
    ]
  }
]

export const SEARCH_PAGES = [
  {
    nextPageToken: 'tok-page-2',
    isLast: false,
    appliedContentFormat: 'markdown',
    issues: [
      {
        id: '1',
        key: 'NAV-1',
        fields: { created: '2026-12-09T15:14+0100', updated: '2026-12-09T15:14+0100' }
      }
    ]
  },
  {
    isLast: true,
    appliedContentFormat: 'markdown',
    issues: [
      {
        id: '2',
        key: 'NAV-2',
        fields: { created: '2026-12-09T15:15+0100', updated: '2026-12-09T15:16+0100' }
      }
    ]
  }
]

export const SPACE = {
  id: '2001',
  key: 'ENG',
  name: 'Engineering',
  type: 'global',
  status: 'current',
  homepageId: '3001',
  baseUrl: `${SITE}/wiki`,
  webUrl: `${SITE}/wiki/spaces/ENG`
}

/** getConfluenceContent content_format markdown, detail full. */
export const page = (id: string, title: string, version = 1): Record<string, unknown> => ({
  id,
  type: 'page',
  title,
  status: 'current',
  spaceId: '2001',
  body: { format: 'markdown', value: `# ${title}\n\nBody of ${id}.` },
  metadata: {
    createdAt: '2026-12-09T14:20:03.001Z',
    version: { number: version, createdAt: '2026-12-09T14:25:00.000Z', author: USER }
  }
})

/** getConfluenceContentDescendants depth 1, two pages of one child each. */
export const DESCENDANT_PAGES: Record<string, unknown> = {
  first: {
    results: [
      {
        id: '3002',
        type: 'page',
        title: 'Runbook',
        status: 'current',
        parentId: '3001',
        childPosition: 1,
        depth: 1
      }
    ],
    _links: { next: '/wiki/api/v2/agentic/content/3001/descendants?depth=1&limit=250&cursor=CUR-2' }
  },
  'CUR-2': {
    results: [
      {
        id: '3003',
        type: 'page',
        title: 'FAQ',
        status: 'current',
        parentId: '3001',
        childPosition: 2,
        depth: 1
      }
    ],
    _links: {}
  }
}
