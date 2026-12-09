import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { AtlassianClient, AtlassianError } from '../atlassian'
import {
  CLOUD,
  SITE,
  RESOURCES,
  V2_ISSUE,
  REST_ISSUE,
  LINK_TYPES,
  MCP_AUTH,
  fakeRovo,
  protocolError,
  COMMENT_PAGES,
  SEARCH_PAGES,
  SPACE,
  page,
  DESCENDANT_PAGES
} from './fixtures/rovoV2'

const noFetch = (async () => {
  throw new Error('the MCP backend must not call the REST gateway')
}) as unknown as typeof fetch

const base = { getAccessibleAtlassianResources: () => RESOURCES }

function mcpClient(handlers: Record<string, (a: Record<string, unknown>) => unknown>): {
  client: AtlassianClient
  rovo: ReturnType<typeof fakeRovo>
} {
  const rovo = fakeRovo({ ...base, ...handlers })
  const client = new AtlassianClient(
    MCP_AUTH,
    noFetch,
    15000,
    60000,
    () => ['Cloners'],
    rovo.factory
  )
  return { client, rovo }
}

/** REST twin of the MCP client, serving REST_ISSUE — the "callers do not change" baseline. */
const restClient = (): AtlassianClient =>
  new AtlassianClient(
    () => ({
      instanceId: 'rovo',
      transport: 'rest',
      oauth: { serverUrl: 'https://mcp', accessToken: () => 'tok', refresh: async () => undefined }
    }),
    (async (url: string) => {
      if (url.endsWith('/oauth/token/accessible-resources'))
        return Response.json([{ id: CLOUD, url: SITE, scopes: ['read:jira-work'] }])
      if (url.includes('/rest/api/3/issue/NAV-7?')) return Response.json(REST_ISSUE)
      return new Response('nope', { status: 404 })
    }) as unknown as typeof fetch,
    15000,
    60000,
    () => ['Cloners']
  )

describe('AtlassianClient over Rovo MCP: getIssue', () => {
  it('calls getJiraIssue with view full + markdown and never a fields list', async () => {
    const { client, rovo } = mcpClient({ getJiraIssue: () => V2_ISSUE })
    await client.getIssue('NAV-7')
    const call = rovo.calls.find((c) => c.name === 'getJiraIssue')!
    expect(call.args).toEqual({
      cloudId: CLOUD,
      issueIdOrKey: 'NAV-7',
      view: 'full',
      responseContentFormat: 'markdown'
    })
  })

  it('returns exactly what the REST backend returns for the same ticket', async () => {
    const mcp = await mcpClient({ getJiraIssue: () => V2_ISSUE }).client.getIssue('NAV-7')
    const rest = await restClient().getIssue('NAV-7')
    expect(mcp.preview).toEqual(rest.preview)
    expect(mcp.descriptionMarkdown.trim()).toBe(rest.descriptionMarkdown.trim())
  })

  it('reads clone links from the full view', async () => {
    const withLink = {
      ...V2_ISSUE,
      fields: {
        ...V2_ISSUE.fields,
        issuelinks: [
          {
            id: '10000',
            type: { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
            outwardIssue: { key: 'NAV-8', fields: { summary: 'CLONE - Route flickers' } }
          }
        ]
      }
    }
    const { preview } = await mcpClient({ getJiraIssue: () => withLink }).client.getIssue('NAV-7')
    expect(preview.cloneLinks).toEqual([
      { key: 'NAV-8', summary: 'CLONE - Route flickers', direction: 'clones' }
    ])
  })

  it('maps an attachment without mimeType to an empty string', async () => {
    const noMime = {
      ...V2_ISSUE,
      fields: {
        ...V2_ISSUE.fields,
        attachment: [{ id: '1', filename: 'a.bin', size: 1, created: '2026-12-09T15:19+0100' }]
      }
    }
    const { preview } = await mcpClient({ getJiraIssue: () => noMime }).client.getIssue('NAV-7')
    expect(preview.attachments[0].mimeType).toBe('')
  })

  it('maps a missing issue to not-found with the instance id', async () => {
    const { client } = mcpClient({
      getJiraIssue: () => protocolError(404, 'Issue "NAV-9" not found')
    })
    await expect(client.getIssue('NAV-9')).rejects.toMatchObject({
      code: 'not-found',
      instanceId: 'rovo'
    })
  })

  it('opens one session per call, resolves the site once, and always closes', async () => {
    const { client, rovo } = mcpClient({ getJiraIssue: () => V2_ISSUE })
    await client.getIssue('NAV-7')
    await client.getIssue('NAV-7')
    expect(rovo.stats()).toEqual({ opened: 2, closed: 2 })
    expect(rovo.calls.filter((c) => c.name === 'getAccessibleAtlassianResources')).toHaveLength(1)
    expect(client.cachedSiteUrl('rovo')).toBe(SITE)
  })

  it('closes the session when the call fails', async () => {
    const { client, rovo } = mcpClient({ getJiraIssue: () => protocolError(500, 'x') })
    await expect(client.getIssue('NAV-7')).rejects.toBeInstanceOf(AtlassianError)
    expect(rovo.stats().closed).toBe(rovo.stats().opened)
  })

  it('maps a connect failure: 401-ish → auth, anything else → network', async () => {
    const failing = (msg: string): AtlassianClient =>
      new AtlassianClient(
        MCP_AUTH,
        noFetch,
        15000,
        60000,
        () => [],
        async () => {
          throw new Error(msg)
        }
      )
    await expect(
      failing('Error POSTing to endpoint (HTTP 401)').getIssue('NAV-7')
    ).rejects.toMatchObject({
      code: 'auth'
    })
    await expect(
      failing('connect timed out after 15000ms').getIssue('NAV-7')
    ).rejects.toMatchObject({
      code: 'network'
    })
  })
})

describe('AtlassianClient over Rovo MCP: protocol errors', () => {
  it('a JSON-RPC error (numeric code) is http; a plain transport error stays network', async () => {
    const throwing = (err: Error): AtlassianClient =>
      new AtlassianClient(
        MCP_AUTH,
        noFetch,
        15000,
        60000,
        () => [],
        fakeRovo({
          getJiraIssue: () => {
            throw err
          },
          ...base
        }).factory
      )
    await expect(
      throwing(Object.assign(new Error('Invalid params'), { code: -32602 })).getIssue('NAV-7')
    ).rejects.toMatchObject({
      code: 'http',
      message: 'Atlassian connector error: Invalid params'
    })
    await expect(throwing(new Error('ECONNRESET')).getIssue('NAV-7')).rejects.toMatchObject({
      code: 'network'
    })
  })
})

describe('AtlassianClient over Rovo MCP: link types, probe, site url', () => {
  it('issueLinkTypes reads listJiraIssueLinkTypes via executeRead', async () => {
    const { client, rovo } = mcpClient({ 'executeRead:listJiraIssueLinkTypes': () => LINK_TYPES })
    expect(await client.issueLinkTypes()).toEqual([
      { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
      { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' }
    ])
    expect(rovo.calls.at(-1)).toEqual({
      name: 'executeRead',
      args: { cloudId: CLOUD, name: 'listJiraIssueLinkTypes', inputs: {} }
    })
  })

  it('probeJira proves a Jira site with a live call and reports the backend', async () => {
    const { client, rovo } = mcpClient({})
    expect(await client.probeJira()).toEqual({ reachable: true, via: 'Rovo MCP' })
    expect(await client.probeJira()).toEqual({ reachable: true, via: 'Rovo MCP' })
    // live every time — a cached cloud must not make the Health row green on its own
    expect(
      rovo.calls.filter((c) => c.name === 'getAccessibleAtlassianResources').length
    ).toBeGreaterThanOrEqual(2)
  })

  it('resolveSiteUrl discovers through the connector and never throws', async () => {
    const { client } = mcpClient({})
    expect(await client.resolveSiteUrl('rovo')).toBe(SITE)
    const broken = new AtlassianClient(
      MCP_AUTH,
      noFetch,
      15000,
      60000,
      () => [],
      async () => {
        throw new Error('down')
      }
    )
    expect(await broken.resolveSiteUrl('rovo')).toBeNull()
  })

  it('a site without Jira fails with the product message, not an auth one', async () => {
    const { client } = mcpClient({
      getAccessibleAtlassianResources: () => ({
        resources: [{ cloudId: CLOUD, url: SITE, products: [{ id: 'confluence' }] }]
      })
    })
    await expect(client.getIssue('NAV-7')).rejects.toMatchObject({ code: 'not-configured' })
  })
})

describe('AtlassianClient over Rovo MCP: comments and search', () => {
  it('getComments pages through isLast in one session, markdown bodies, updated falls back to created', async () => {
    const { client, rovo } = mcpClient({
      listJiraIssueComments: (a) => COMMENT_PAGES[Number(a.startAt) === 0 ? 0 : 1]
    })
    expect(await client.getComments('NAV-7')).toEqual([
      {
        id: '10000',
        author: 'Test User',
        created: '2026-12-09T15:19+0100',
        updated: '2026-12-09T15:19+0100',
        bodyMarkdown: 'Reproduced on **1.1.0**.'
      },
      {
        id: '10001',
        author: 'Test User',
        created: '2026-12-09T15:19+0100',
        updated: '2026-12-09T17:23+0100',
        bodyMarkdown: 'Suspect the state machine (edited)'
      }
    ])
    const commentCalls = rovo.calls.filter((c) => c.name === 'listJiraIssueComments')
    expect(commentCalls.map((c) => c.args)).toEqual([
      {
        cloudId: CLOUD,
        issueIdOrKey: 'NAV-7',
        orderBy: 'created',
        startAt: 0,
        maxResults: 50,
        responseContentFormat: 'markdown',
        view: 'full'
      },
      {
        cloudId: CLOUD,
        issueIdOrKey: 'NAV-7',
        orderBy: 'created',
        startAt: 1,
        maxResults: 50,
        responseContentFormat: 'markdown',
        view: 'full'
      }
    ])
    expect(rovo.stats().opened).toBe(1)
  })

  it('getComments renders a non-string (ADF) body instead of dropping it', async () => {
    const adf = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello adf' }] }]
    }
    const { client } = mcpClient({
      listJiraIssueComments: () => ({
        total: 1,
        isLast: true,
        comments: [{ id: '1', author: { displayName: 'Test User' }, body: adf, created: 'c' }]
      })
    })
    const out = await client.getComments('NAV-7')
    expect(out[0].bodyMarkdown).toContain('hello adf')
  })

  it('getComments stops on an empty page even if isLast is missing', async () => {
    const { client } = mcpClient({
      listJiraIssueComments: () => ({ startAt: 0, total: 5, comments: [] })
    })
    expect(await client.getComments('NAV-7')).toEqual([])
  })

  it('searchIssues sends jql + created/updated and maps nextPageToken/isLast', async () => {
    const { client, rovo } = mcpClient({
      searchJiraIssuesUsingJql: (a) => (a.nextPageToken ? SEARCH_PAGES[1] : SEARCH_PAGES[0])
    })
    const p1 = await client.searchIssues('project = NAV ORDER BY created ASC', { maxResults: 1 })
    expect(p1).toEqual({
      issues: [
        { key: 'NAV-1', created: '2026-12-09T15:14+0100', updated: '2026-12-09T15:14+0100' }
      ],
      nextPageToken: 'tok-page-2'
    })
    const p2 = await client.searchIssues('project = NAV ORDER BY created ASC', {
      maxResults: 1,
      pageToken: p1.nextPageToken!
    })
    expect(p2.nextPageToken).toBeNull()
    expect(
      rovo.calls.filter((c) => c.name === 'searchJiraIssuesUsingJql').map((c) => c.args)
    ).toEqual([
      {
        cloudId: CLOUD,
        jql: 'project = NAV ORDER BY created ASC',
        maxResults: 1,
        fields: ['created', 'updated']
      },
      {
        cloudId: CLOUD,
        jql: 'project = NAV ORDER BY created ASC',
        maxResults: 1,
        fields: ['created', 'updated'],
        nextPageToken: 'tok-page-2'
      }
    ])
  })

  it('searchIssues reports null when isLast is true even if a token is present', async () => {
    const { client } = mcpClient({
      searchJiraIssuesUsingJql: () => ({ ...SEARCH_PAGES[1], nextPageToken: 'stale' })
    })
    expect((await client.searchIssues('x', {})).nextPageToken).toBeNull()
  })

  it('searchIssues keeps a fields-less issue as empty cursor values, like REST', async () => {
    const { client } = mcpClient({
      searchJiraIssuesUsingJql: () => ({ isLast: true, issues: [{ key: 'NAV-3' }] })
    })
    expect((await client.searchIssues('x', {})).issues).toEqual([
      { key: 'NAV-3', created: '', updated: '' }
    ])
  })
})

describe('AtlassianClient over Rovo MCP: downloadAttachment', () => {
  const SIGNED =
    'https://api.media.atlassian.com/file/f-1/binary?token=SECRET-TOKEN&client=c&name=a.zip'
  const mint = (url: string): Record<string, (a: Record<string, unknown>) => unknown> => ({
    'executeRead:downloadJiraIssueAttachment': (a: Record<string, unknown>) => ({
      attachmentId: a.attachmentId,
      downloadUrl: url
    })
  })
  const tmpFile = (): string =>
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-dl-')), 'out.bin')

  function clientWithFetch(
    fetchImpl: typeof fetch,
    url = SIGNED,
    idleMs = 60000
  ): { rovo: ReturnType<typeof fakeRovo>; client: AtlassianClient } {
    const rovo = fakeRovo({ ...base, ...mint(url) })
    return {
      rovo,
      client: new AtlassianClient(MCP_AUTH, fetchImpl, 15000, idleMs, () => [], rovo.factory)
    }
  }

  it('mints a link, fetches it with no Authorization header, writes the bytes', async () => {
    const seen: RequestInit[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      expect(url).toBe(SIGNED)
      seen.push(init)
      return new Response(new Uint8Array([1, 2, 3]))
    }) as unknown as typeof fetch
    const { client, rovo } = clientWithFetch(fetchImpl)
    const dest = tmpFile()
    await client.downloadAttachment('10001', dest)
    expect([...fs.readFileSync(dest)]).toEqual([1, 2, 3])
    expect(seen[0].headers).toBeUndefined()
    expect(rovo.calls.at(-1)).toEqual({
      name: 'executeRead',
      args: {
        cloudId: CLOUD,
        name: 'downloadJiraIssueAttachment',
        inputs: { attachmentId: '10001' }
      }
    })
  })

  it('refuses a link on another host before fetching anything', async () => {
    let fetched = false
    const fetchImpl = (async () => {
      fetched = true
      return new Response('x')
    }) as unknown as typeof fetch
    const { client } = clientWithFetch(fetchImpl, 'https://evil.example/f?token=SECRET-TOKEN')
    const dest = tmpFile()
    const err = await client.downloadAttachment('10001', dest).catch((e: AtlassianError) => e)
    expect(err).toMatchObject({ code: 'http' })
    expect((err as Error).message).not.toContain('SECRET-TOKEN')
    expect(fetched).toBe(false)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('maps a refused link to auth and keeps the token out of the message', async () => {
    const fetchImpl = (async () => new Response('no', { status: 403 })) as unknown as typeof fetch
    const err = await clientWithFetch(fetchImpl)
      .client.downloadAttachment('10001', tmpFile())
      .catch((e: AtlassianError) => e)
    expect(err).toMatchObject({
      code: 'auth',
      message: 'The attachment download link was refused — try again.'
    })
  })

  it('scrubs the signed URL out of a network failure', async () => {
    const fetchImpl = (async () => {
      throw new Error(`connect ECONNRESET ${SIGNED}`)
    }) as unknown as typeof fetch
    const err = await clientWithFetch(fetchImpl)
      .client.downloadAttachment('10001', tmpFile())
      .catch((e: AtlassianError) => e)
    expect(err).toMatchObject({ code: 'network' })
    expect((err as Error).message).not.toContain('SECRET-TOKEN')
  })

  it('aborts an idle stall and leaves no partial file', { timeout: 3000 }, async () => {
    const fetchImpl = (async (_u: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]))
            init.signal?.addEventListener('abort', () => c.error(new Error('aborted')))
          }
        })
      )) as unknown as typeof fetch
    const dest = tmpFile()
    await expect(
      clientWithFetch(fetchImpl, SIGNED, 50).client.downloadAttachment('10001', dest)
    ).rejects.toMatchObject({ code: 'network' })
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('a missing attachment is not-found and writes nothing', async () => {
    const rovo = fakeRovo({
      ...base,
      'executeRead:downloadJiraIssueAttachment': () =>
        protocolError(404, 'Failed to resolve download URL for attachment "99999": 404')
    })
    const c = new AtlassianClient(MCP_AUTH, noFetch, 15000, 60000, () => [], rovo.factory)
    const dest = tmpFile()
    await expect(c.downloadAttachment('99999', dest)).rejects.toMatchObject({ code: 'not-found' })
    expect(fs.existsSync(dest)).toBe(false)
  })
})

describe('AtlassianClient over Rovo MCP: uploadAttachment', () => {
  const CMD = (filePath: string): string =>
    "curl --location 'https://api.media.atlassian.com/file/binary?collection=c1&name=rca-x.md' " +
    "--header 'Accept: application/json' --header 'Authorization: Bearer BEARER-SECRET' " +
    `--header 'X-Client-Id: client-1' --data-binary '@${filePath}'`

  it('phase 1 → media POST → phase 2, returns the attachment id, writes nothing to disk', async () => {
    let phase1Path = ''
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('argus-rca-'))
    const posts: Array<{ url: string; init: RequestInit }> = []
    const rovo = fakeRovo({
      ...base,
      'executeWrite:uploadAttachmentToJiraIssue': (a) => {
        if (a.filePath) {
          phase1Path = String(a.filePath)
          expect(fs.existsSync(phase1Path)).toBe(false)
          return { uploadCommand: CMD(phase1Path), collection: 'c1', fileName: 'rca-x.md' }
        }
        expect(a).toEqual({ issueIdOrKey: 'NAV-7', fileId: 'media-1' })
        return { message: 'File attached', attachment: { attachmentId: 10002 } }
      }
    })
    const fetchImpl = (async (url: string, init: RequestInit) => {
      posts.push({ url, init })
      return Response.json({ data: { id: 'media-1', name: 'rca-x.md' } })
    }) as unknown as typeof fetch
    const c = new AtlassianClient(MCP_AUTH, fetchImpl, 15000, 60000, () => [], rovo.factory)

    expect(await c.uploadAttachment('NAV-7', 'rca-x.md', '# tech')).toEqual({
      id: '10002',
      filename: 'rca-x.md'
    })
    expect(phase1Path).toBe('/argus/rca-x.md')
    expect(posts[0].init.body).toBe('# tech')
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('argus-rca-'))).toEqual(tmpBefore)
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe(
      'https://api.media.atlassian.com/file/binary?collection=c1&name=rca-x.md'
    )
    expect(posts[0].init.method).toBe('POST')
    expect(posts[0].init.headers).toMatchObject({
      Authorization: 'Bearer BEARER-SECRET',
      'X-Client-Id': 'client-1'
    })
    expect(rovo.stats()).toEqual({ opened: 1, closed: 1 })
  })

  it('basenames a hostile filename in the synthetic path and refuses redirects on the bearer POST', async () => {
    let phase1Path = ''
    const inits: RequestInit[] = []
    const rovo = fakeRovo({
      ...base,
      'executeWrite:uploadAttachmentToJiraIssue': (a) => {
        if (a.filePath) {
          phase1Path = String(a.filePath)
          return { uploadCommand: CMD(phase1Path) }
        }
        return { attachment: { attachmentId: 10003 } }
      }
    })
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      inits.push(init)
      return Response.json({ data: { id: 'media-1' } })
    }) as unknown as typeof fetch
    const c = new AtlassianClient(MCP_AUTH, fetchImpl, 15000, 60000, () => [], rovo.factory)
    expect(await c.uploadAttachment('NAV-7', '../evil.md', '# t')).toEqual({
      id: '10003',
      filename: '../evil.md'
    })
    expect(phase1Path).toBe('/argus/evil.md')
    expect(inits[0].redirect).toBe('error')
  })

  it('an unparseable command fails with the workaround message and posts nothing', async () => {
    let posted = false
    const rovo = fakeRovo({
      ...base,
      'executeWrite:uploadAttachmentToJiraIssue': () => ({ uploadCommand: 'run this somehow' })
    })
    const fetchImpl = (async () => {
      posted = true
      return Response.json({})
    }) as unknown as typeof fetch
    const c = new AtlassianClient(MCP_AUTH, fetchImpl, 15000, 60000, () => [], rovo.factory)
    await expect(c.uploadAttachment('NAV-7', 'rca-x.md', '# t')).rejects.toMatchObject({
      code: 'http',
      message:
        'Atlassian changed its attachment upload format — choose Confluence as the RCA tech destination until Argus is updated.'
    })
    expect(posted).toBe(false)
  })

  it('a rejected media POST never leaks the bearer', async () => {
    const rovo = fakeRovo({
      ...base,
      'executeWrite:uploadAttachmentToJiraIssue': (a) => ({
        uploadCommand: CMD(String(a.filePath))
      })
    })
    const fetchImpl = (async () =>
      new Response('denied', { status: 401 })) as unknown as typeof fetch
    const c = new AtlassianClient(MCP_AUTH, fetchImpl, 15000, 60000, () => [], rovo.factory)
    const err = await c.uploadAttachment('NAV-7', 'rca-x.md', '# t').catch((e: Error) => e)
    expect(err).toMatchObject({ code: 'auth' })
    expect((err as Error).message).not.toContain('BEARER-SECRET')
  })
})

describe('AtlassianClient over Rovo MCP: Confluence', () => {
  const conf = (): ReturnType<typeof mcpClient> =>
    mcpClient({
      'executeRead:getConfluenceSpace': (a) =>
        a.spaceIdOrKey === 'ENG' ? SPACE : protocolError(404, 'Space not found'),
      getConfluenceContent: (a) =>
        page(
          String(a.contentId),
          a.contentId === '3001' ? 'Home' : a.contentId === '3002' ? 'Runbook' : 'FAQ',
          3
        ),
      'executeRead:getConfluenceContentDescendants': (a) =>
        DESCENDANT_PAGES[(a.cursor as string | undefined) ?? 'first']
    })

  it('getConfluenceSpace resolves a key via executeRead', async () => {
    const { client, rovo } = conf()
    expect(await client.getConfluenceSpace('ENG')).toEqual({
      key: 'ENG',
      name: 'Engineering',
      homepageId: '3001'
    })
    expect(rovo.calls.at(-1)?.args).toEqual({
      cloudId: CLOUD,
      name: 'getConfluenceSpace',
      inputs: { spaceIdOrKey: 'ENG' }
    })
    await expect(client.getConfluenceSpace('NOPE')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('getConfluencePage maps version and lastModified from metadata.version', async () => {
    expect(await conf().client.getConfluencePage('3002')).toEqual({
      id: '3002',
      title: 'Runbook',
      version: 3,
      lastModified: '2026-12-09T14:25:00.000Z',
      hasChildren: true
    })
  })

  it('getConfluenceChildren follows the cursor and resolves each child in one session', async () => {
    const { client, rovo } = conf()
    const kids = await client.getConfluenceChildren('3001')
    expect(kids.map((k) => [k.id, k.title, k.version])).toEqual([
      ['3002', 'Runbook', 3],
      ['3003', 'FAQ', 3]
    ])
    const desc = rovo.calls.filter((c) => c.args.name === 'getConfluenceContentDescendants')
    expect(desc.map((c) => c.args.inputs)).toEqual([
      { contentId: '3001', depth: 1, limit: 250 },
      { contentId: '3001', depth: 1, limit: 250, cursor: 'CUR-2' }
    ])
    expect(rovo.stats()).toEqual({ opened: 1, closed: 1 })
  })

  it('getConfluencePageContent returns server markdown and a viewpage URL on the site', async () => {
    const { client, rovo } = conf()
    const c = await client.getConfluencePageContent('3002')
    expect(c.markdown).toBe('# Runbook\n\nBody of 3002.')
    expect(c.url).toBe(`${SITE}/wiki/pages/viewpage.action?pageId=3002`)
    expect(c.node.version).toBe(3)
    expect(rovo.calls.at(-1)?.args).toEqual({
      cloudId: CLOUD,
      contentId: '3002',
      content_format: 'markdown',
      detail: 'full'
    })
  })
})
