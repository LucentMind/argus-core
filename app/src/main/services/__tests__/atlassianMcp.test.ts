import { describe, it, expect } from 'vitest'
import {
  readRovo,
  pickResource,
  cursorFromNext,
  assertMediaUrl,
  scrubUrl,
  parseMediaUploadCommand,
  rovoToolCaller
} from '../atlassianMcp'
import { fakeRovo, protocolError as fixtureProtocolError } from './fixtures/rovoV2'
import { AtlassianError } from '../atlassianError'

const ok = (data: unknown): { text: string; isError: boolean } => ({
  text: JSON.stringify({ data }),
  isError: false
})
const protocolError = (
  statusCode: number,
  message: string
): { text: string; isError: boolean } => ({
  text: JSON.stringify({ error: true, message, statusCode }),
  isError: true
})

function caught(fn: () => unknown): AtlassianError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(AtlassianError)
    return err as AtlassianError
  }
  throw new Error('expected a throw')
}

describe('readRovo', () => {
  it('returns data on success', () => {
    expect(readRovo('getJiraIssue', ok({ key: 'NAV-7' }))).toEqual({ key: 'NAV-7' })
  })

  it('maps protocol errors by statusCode: 404 → not-found, 401/403 → auth, other → http', () => {
    expect(
      caught(() => readRovo('getJiraIssue', protocolError(404, 'Issue "X" not found'), 'rovo'))
    ).toMatchObject({
      code: 'not-found',
      instanceId: 'rovo',
      message: 'getJiraIssue: Issue "X" not found'
    })
    expect(caught(() => readRovo('t', protocolError(401, 'no')))).toMatchObject({ code: 'auth' })
    expect(caught(() => readRovo('t', protocolError(403, 'no')))).toMatchObject({ code: 'auth' })
    expect(
      caught(() =>
        readRovo(
          'definitelyNotATool',
          protocolError(400, 'Unknown operation "definitelyNotATool".')
        )
      )
    ).toMatchObject({ code: 'http' })
  })

  it('maps a non-JSON protocol error to http with its text', () => {
    expect(caught(() => readRovo('t', { text: 'boom', isError: true }))).toMatchObject({
      code: 'http',
      message: 't: boom'
    })
  })

  it('never returns an in-band data.error as success', () => {
    const inBand = ok({
      error: 'CREATE_FAILED',
      status: 400,
      message: 'Issue could not be created',
      problems: ['issuetype: Specify a valid issue type']
    })
    expect(caught(() => readRovo('createJiraIssue', inBand))).toMatchObject({
      code: 'http',
      message: 'createJiraIssue: Issue could not be created (issuetype: Specify a valid issue type)'
    })
    expect(caught(() => readRovo('t', ok({ error: 'NOPE', status: 404 })))).toMatchObject({
      code: 'not-found',
      message: 't: NOPE'
    })
  })

  it('rejects non-JSON, missing data and null data as an unexpected response', () => {
    for (const res of [
      { text: 'not json', isError: false },
      { text: '{"nodata":1}', isError: false },
      { text: '{"data":null}', isError: false }
    ])
      expect(caught(() => readRovo('getJiraIssue', res))).toMatchObject({
        code: 'http',
        message: 'Atlassian returned an unexpected response from getJiraIssue'
      })
  })
})

describe('pickResource', () => {
  const resources = [
    {
      cloudId: 'c-conf',
      url: 'https://conf-only.atlassian.net/',
      products: [{ id: 'confluence', access: 'read-write' }]
    },
    {
      cloudId: 'c-both',
      url: 'https://example.atlassian.net',
      products: [
        { id: 'jira', access: 'read-write' },
        { id: 'confluence', access: 'read-write' }
      ]
    }
  ]

  it('picks the first resource whose products[].id matches, trimming the trailing slash', () => {
    expect(pickResource(resources, 'jira')).toEqual({
      cloudId: 'c-both',
      siteUrl: 'https://example.atlassian.net'
    })
    expect(pickResource(resources, 'confluence')).toEqual({
      cloudId: 'c-conf',
      siteUrl: 'https://conf-only.atlassian.net'
    })
  })

  it('throws not-configured naming the product when no resource carries it', () => {
    expect(caught(() => pickResource([resources[0]], 'jira', 'rovo'))).toMatchObject({
      code: 'not-configured',
      instanceId: 'rovo',
      message:
        "The Atlassian connector's site has no Jira — check the site in Settings → Connectors."
    })
  })

  it('ignores malformed entries', () => {
    expect(
      caught(() => pickResource([{ cloudId: 1, url: null, products: 'jira' }], 'jira'))
    ).toMatchObject({ code: 'not-configured' })
  })
})

describe('cursorFromNext', () => {
  it('extracts the cursor query value from a relative next link', () => {
    expect(
      cursorFromNext(
        '/wiki/api/v2/agentic/content/196724/descendants?depth=1&limit=1&cursor=eyJpZCI6IjEifQ=='
      )
    ).toBe('eyJpZCI6IjEifQ==')
  })
  it('is null when absent or cursorless', () => {
    expect(cursorFromNext(undefined)).toBeNull()
    expect(cursorFromNext('/wiki/api/v2/x?limit=2')).toBeNull()
  })
})

describe('assertMediaUrl', () => {
  it('accepts https api.media.atlassian.com', () => {
    expect(
      assertMediaUrl('https://api.media.atlassian.com/file/abc/binary?token=SECRET&client=c')
        .hostname
    ).toBe('api.media.atlassian.com')
  })
  it('refuses other hosts, http, and non-strings without echoing the URL', () => {
    for (const bad of [
      'https://evil.example/file?token=SECRET',
      'http://api.media.atlassian.com/file?token=SECRET',
      'https://api.media.atlassian.com.evil.example/?token=SECRET',
      42,
      undefined
    ]) {
      const e = caught(() => assertMediaUrl(bad, 'rovo'))
      expect(e.code).toBe('http')
      expect(e.message).not.toContain('SECRET')
    }
  })
})

describe('scrubUrl', () => {
  it('replaces every occurrence of the URL', () => {
    const u = 'https://api.media.atlassian.com/f?token=SECRET'
    expect(scrubUrl(`failed ${u} and ${u}`, u)).toBe('failed <download link> and <download link>')
  })
})

describe('parseMediaUploadCommand', () => {
  // The captured phase-1 command, bearer and ids replaced.
  const CAPTURED =
    "curl --location 'https://api.media.atlassian.com/file/binary?collection=upload-user-collection-1&name=rca-x.md' " +
    "--header 'Accept: application/json' --header 'Authorization: Bearer BEARER-SECRET' " +
    "--header 'X-Client-Id: client-1' --data-binary '@C:/tmp/argus-rca-abc/rca-x.md'"

  it('parses the captured form', () => {
    expect(parseMediaUploadCommand(CAPTURED)).toEqual({
      url: 'https://api.media.atlassian.com/file/binary?collection=upload-user-collection-1&name=rca-x.md',
      headers: { Authorization: 'Bearer BEARER-SECRET', 'X-Client-Id': 'client-1' }
    })
  })

  it('parses reordered headers and -H', () => {
    const cmd =
      "curl -H 'X-Client-Id: client-1' --data-binary '@/tmp/f.md' -H 'Authorization: Bearer B' " +
      "--location 'https://api.media.atlassian.com/file/binary?collection=c'"
    expect(parseMediaUploadCommand(cmd)?.headers).toEqual({
      Authorization: 'Bearer B',
      'X-Client-Id': 'client-1'
    })
  })

  it('refuses a non-media host, http, a missing header, or two URLs', () => {
    const swap = (from: string, to: string): string => CAPTURED.replace(from, to)
    expect(parseMediaUploadCommand(swap('api.media.atlassian.com', 'evil.example'))).toBeNull()
    expect(parseMediaUploadCommand(swap('https://api.media', 'http://api.media'))).toBeNull()
    expect(parseMediaUploadCommand(swap("--header 'X-Client-Id: client-1' ", ''))).toBeNull()
    expect(
      parseMediaUploadCommand(swap("--header 'Authorization: Bearer BEARER-SECRET' ", ''))
    ).toBeNull()
    expect(
      parseMediaUploadCommand(`${CAPTURED} 'https://api.media.atlassian.com/file/binary?x=2'`)
    ).toBeNull()
    expect(parseMediaUploadCommand('something else entirely')).toBeNull()
  })
})

describe('rovoToolCaller', () => {
  it('returns data, labels deferred errors by the inner name, and always closes', async () => {
    const rovo = fakeRovo({
      addOrEditJiraIssueComment: () => ({ commentId: '1' }),
      'executeRead:getConfluenceSpace': () => fixtureProtocolError(404, 'Space not found')
    })
    const call = rovoToolCaller(rovo.factory)
    expect(await call('rovo', 'addOrEditJiraIssueComment', { cloudId: 'c' })).toEqual({
      commentId: '1'
    })
    await expect(
      call('rovo', 'executeRead', { cloudId: 'c', name: 'getConfluenceSpace', inputs: {} })
    ).rejects.toMatchObject({ code: 'not-found', message: 'getConfluenceSpace: Space not found' })
    expect(rovo.stats()).toEqual({ opened: 2, closed: 2 })
  })
})
