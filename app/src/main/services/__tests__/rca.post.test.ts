import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../db'
import { createCase } from '../caseService'
import { artifactsDir } from '../paths'
import { postRcaReport, type PostRcaDeps } from '../rca/post'
import { writeReportMarkdown } from '../rca/artifacts'
import { defaultSettings, type AppSettings, DEFAULT_WATERMARK_TEXT } from '../../../shared/settings'

let home: string
let db: DatabaseSync

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-rca-post-'))
  db = openDb(path.join(home, 'argus.db'))
})

afterEach(() => {
  db.close()
  fs.rmSync(home, { recursive: true, force: true })
})

/** Writes the two confirmed-report artifact files a real `RcaJobs.confirm()` would have
 *  produced — postRcaReport reads these directly off disk, never from the DB. */
function writeArtifacts(slug: string, execMd = '# exec', techMd = '# tech'): void {
  const dir = artifactsDir(home, slug)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'rca-exec.md'), execMd)
  fs.writeFileSync(path.join(dir, 'rca-tech.md'), techMd)
}

function insertJob(
  slug: string,
  opts: { confirmed?: boolean; postResults?: unknown } = {}
): number {
  const { confirmed = true, postResults } = opts
  const r = db
    .prepare(
      `INSERT INTO rca_jobs (case_slug, state, input_snapshot, created_at, confirmed_at, post_results)
       VALUES (?, 'done', '{}', '2026-01-01', ?, ?)`
    )
    .run(
      slug,
      confirmed ? '2026-01-02' : null,
      postResults != null ? JSON.stringify(postResults) : null
    )
  return Number(r.lastInsertRowid)
}

function stubSettings(
  patch: {
    rca?: Partial<AppSettings['rca']>
    watermark?: Partial<AppSettings['watermark']>
  } = {}
): () => AppSettings {
  const base = defaultSettings()
  return () => ({
    ...base,
    rca: { ...base.rca, ...patch.rca },
    watermark: { ...base.watermark, ...patch.watermark }
  })
}

interface FakeDepsOpts {
  techDestination?: 'attachment' | 'confluence-page'
  confluenceSpaceKey?: string
  uploadAttachment?: PostRcaDeps['uploadAttachment']
  callTool?: PostRcaDeps['callTool']
  siteUrl?: PostRcaDeps['siteUrl']
  calls?: { tool: string; instanceId: string; args: Record<string, unknown> }[]
  watermark?: Partial<AppSettings['watermark']>
}

function fakeDeps(opts: FakeDepsOpts = {}): PostRcaDeps {
  const calls = opts.calls ?? []
  return {
    db,
    argusHome: home,
    settings: stubSettings({
      rca: {
        techDestination: opts.techDestination ?? 'attachment',
        confluenceSpaceKey: opts.confluenceSpaceKey ?? ''
      },
      watermark: opts.watermark
    }),
    callTool:
      opts.callTool ??
      (async (instanceId, name, args) => {
        calls.push({ tool: name, instanceId, args })
        if (name === 'createConfluencePage')
          return 'Created: https://example.atlassian.net/wiki/x/ABC123'
        return 'ok'
      }),
    uploadAttachment:
      opts.uploadAttachment ?? (async (_key, filename) => ({ id: 'att-1', filename })),
    resolveRovoInstanceId: () => 'rovo-1',
    siteUrl: opts.siteUrl ?? (async () => 'https://example.atlassian.net')
  }
}

function jobRow(id: number): { post_results: string | null; confirmed_at: string | null } {
  return db.prepare(`SELECT post_results, confirmed_at FROM rca_jobs WHERE id = ?`).get(id) as {
    post_results: string | null
    confirmed_at: string | null
  }
}

describe('postRcaReport', () => {
  it('attachment mode: uploads tech, comments exec, records both outcomes', async () => {
    createCase(db, home, { slug: 'case-a', title: 'Case A', jiraKey: 'PROJ-1' })
    writeArtifacts('case-a', '# exec summary', '# tech detail')
    const jobId = insertJob('case-a')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    const res = await postRcaReport(fakeDeps({ techDestination: 'attachment', calls }), 'case-a')

    expect(res.attachment!.ok).toBe(true)
    expect(res.comment!.ok).toBe(true)

    expect(calls).toHaveLength(1) // only the comment goes through callTool in attachment mode
    const commentCall = calls[0]
    expect(commentCall.tool).toBe('addCommentToJiraIssue')
    expect(commentCall.instanceId).toBe('rovo-1')
    expect(commentCall.args.cloudId).toBe('https://example.atlassian.net')
    expect(commentCall.args.issueIdOrKey).toBe('PROJ-1')
    expect(commentCall.args.contentFormat).toBe('markdown')
    expect(String(commentCall.args.commentBody)).toContain('# exec summary')
    // tech target FIRST: the comment references the already-uploaded attachment's filename,
    // which is only possible if the upload ran and resolved before the comment was built.
    expect(String(commentCall.args.commentBody)).toMatch(/rca-case-a\.md/)

    const persisted = jobRow(jobId)
    expect(JSON.parse(persisted.post_results!)).toEqual(res)
  })

  it('confluence mode: creates page first, exec comment links it', async () => {
    createCase(db, home, { slug: 'case-b', title: 'Case B', jiraKey: 'PROJ-2' })
    writeArtifacts('case-b', '# exec summary b', '# tech detail b')
    insertJob('case-b')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    const res = await postRcaReport(
      fakeDeps({ techDestination: 'confluence-page', confluenceSpaceKey: 'ENG', calls }),
      'case-b'
    )

    expect(res.confluencePage!.ok).toBe(true)
    expect(res.comment!.ok).toBe(true)

    const pageCall = calls.find((c) => c.tool === 'createConfluencePage')!
    expect(pageCall.args.cloudId).toBe('https://example.atlassian.net')
    expect(pageCall.args.spaceId).toBe('ENG')
    expect(pageCall.args.contentFormat).toBe('markdown')
    expect(pageCall.args.body).toBe('# tech detail b')

    // page created before the comment
    const pageIdx = calls.findIndex((c) => c.tool === 'createConfluencePage')
    const commentIdx = calls.findIndex((c) => c.tool === 'addCommentToJiraIssue')
    expect(pageIdx).toBeLessThan(commentIdx)

    const commentCall = calls[commentIdx]
    expect(String(commentCall.args.commentBody)).toContain(
      'https://example.atlassian.net/wiki/x/ABC123'
    )
  })

  it('partial failure: failed attachment does not block the comment, both recorded', async () => {
    createCase(db, home, { slug: 'case-c', title: 'Case C', jiraKey: 'PROJ-3' })
    writeArtifacts('case-c')
    insertJob('case-c')

    const res = await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        uploadAttachment: async () => {
          throw new Error('upload failed: 500')
        }
      }),
      'case-c'
    )

    expect(res.attachment!.ok).toBe(false)
    expect(res.attachment!.error).toContain('upload failed')
    expect(res.comment!.ok).toBe(true)
  })

  it('throws without a linked jira issue', async () => {
    createCase(db, home, { slug: 'case-d', title: 'Case D' })
    writeArtifacts('case-d')
    insertJob('case-d')
    await expect(postRcaReport(fakeDeps(), 'case-d')).rejects.toThrow(/no linked Jira/i)
  })

  it('throws without a confirmed report', async () => {
    createCase(db, home, { slug: 'case-e', title: 'Case E', jiraKey: 'PROJ-5' })
    writeArtifacts('case-e')
    insertJob('case-e', { confirmed: false })
    await expect(postRcaReport(fakeDeps(), 'case-e')).rejects.toThrow(/no confirmed rca report/i)
  })

  it('an exec report written through writeReportMarkdown (the same function the hand-edit save path uses) reaches the Jira comment body verbatim', async () => {
    createCase(db, home, { slug: 'case-k', title: 'Case K', jiraKey: 'PROJ-11' })
    // writeArtifacts stands in for a real RcaJobs.confirm() having already produced the
    // artifacts pair; writeReportMarkdown then overwrites the exec report exactly as the
    // hand-edit save path (rca:save-markdown) does — proving THAT function's output, not a
    // hand-written fs.writeFileSync, is what reaches the Jira comment body.
    writeArtifacts('case-k')
    writeReportMarkdown(db, home, 'case-k', 'exec', '# exec via writeReportMarkdown\n\nline two.')
    insertJob('case-k')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    const res = await postRcaReport(fakeDeps({ techDestination: 'attachment', calls }), 'case-k')

    expect(res.comment!.ok).toBe(true)
    const commentCall = calls.find((c) => c.tool === 'addCommentToJiraIssue')!
    expect(String(commentCall.args.commentBody)).toBe(
      '# exec via writeReportMarkdown\n\nline two.' +
        '\n\n_Full technical RCA attached as **rca-case-k.md**._' +
        `\n\n${DEFAULT_WATERMARK_TEXT}`
    )
  })

  it('throws when unknown case', async () => {
    await expect(postRcaReport(fakeDeps(), 'no-such-case')).rejects.toThrow(/unknown case/i)
  })

  it('routes a github-provider case through the ticket provider, never through callTool', async () => {
    createCase(db, home, {
      slug: 'case-gh',
      title: 'Case GH',
      jiraKey: 'org/repo#42',
      ticketProvider: 'github'
    })
    writeArtifacts('case-gh')
    insertJob('case-gh')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []
    const posted: { ref: string; markdown: string }[] = []

    const res = await postRcaReport(
      {
        ...fakeDeps({ calls }),
        providers: {
          jira: {
            id: 'jira',
            getIssue: async () => {
              throw new Error('unused')
            },
            getComments: async () => [],
            postComment: async () => {
              throw new Error('unused')
            },
            webUrl: (r) => r,
            linkedPrs: async () => []
          },
          github: {
            id: 'github',
            getIssue: async () => {
              throw new Error('unused')
            },
            getComments: async () => [],
            postComment: async (ref, markdown) => {
              posted.push({ ref, markdown })
              return { url: 'https://github.com/org/repo/issues/42#issuecomment-1' }
            },
            webUrl: (r) => r,
            linkedPrs: async () => []
          }
        }
      },
      'case-gh'
    )

    expect(res.comment?.ok).toBe(true)
    expect(posted).toHaveLength(1)
    expect(posted[0].ref).toBe('org/repo#42')
    expect(calls).toHaveLength(0) // the Rovo callTool path was never touched
  })

  it('throws a clear error when the Atlassian site cannot be resolved, before posting anything', async () => {
    createCase(db, home, { slug: 'case-g', title: 'Case G', jiraKey: 'PROJ-7' })
    writeArtifacts('case-g')
    insertJob('case-g')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []
    let uploadCalled = false

    await expect(
      postRcaReport(
        fakeDeps({
          calls,
          siteUrl: async () => null,
          uploadAttachment: async (_key, filename) => {
            uploadCalled = true
            return { id: 'att-1', filename }
          }
        }),
        'case-g'
      )
    ).rejects.toThrow(/atlassian site/i)

    expect(calls).toHaveLength(0) // addCommentToJiraIssue never attempted
    expect(uploadCalled).toBe(false) // neither does the tech-target upload
  })

  it('persists post_results onto the confirmed rca_jobs row, merged across a retry', async () => {
    createCase(db, home, { slug: 'case-f', title: 'Case F', jiraKey: 'PROJ-6' })
    writeArtifacts('case-f')
    const jobId = insertJob('case-f')

    const first = await postRcaReport(fakeDeps({ techDestination: 'attachment' }), 'case-f')
    expect(first.attachment!.ok).toBe(true)
    expect(first.comment!.ok).toBe(true)
    expect(JSON.parse(jobRow(jobId).post_results!)).toEqual(first)

    // Retry with a different tech destination: this call never touches `attachment`, but the
    // prior attachment record must survive the merge (same confirmed job row, not a new one).
    const second = await postRcaReport(
      fakeDeps({ techDestination: 'confluence-page', confluenceSpaceKey: 'ENG' }),
      'case-f'
    )
    expect(second.confluencePage!.ok).toBe(true)
    expect(second.attachment).toEqual(first.attachment)

    const persisted = jobRow(jobId)
    const parsed = JSON.parse(persisted.post_results!)
    expect(parsed.attachment).toEqual(first.attachment)
    expect(parsed.confluencePage.ok).toBe(true)
    expect(parsed.comment.ok).toBe(true)

    // still exactly one job row for this case (both calls landed on the same confirmed job)
    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM rca_jobs WHERE case_slug = ?`)
      .get('case-f') as {
      n: number
    }
    expect(count.n).toBe(1)
  })

  it('same-target retry: a FAILED prior record IS retried (only ok:true skips)', async () => {
    createCase(db, home, { slug: 'case-h', title: 'Case H', jiraKey: 'PROJ-8' })
    writeArtifacts('case-h')
    const jobId = insertJob('case-h')

    let uploadCalls = 0
    const first = await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        uploadAttachment: async () => {
          uploadCalls++
          throw new Error('upload failed: 500')
        }
      }),
      'case-h'
    )
    expect(first.attachment!.ok).toBe(false)
    expect(uploadCalls).toBe(1)

    // Retry: the prior attachment record is ok:false, so — unlike an ok:true record — it MUST
    // be re-attempted. This time the upload succeeds, overwriting the failed record. (A skipped
    // attempt could never flip ok:false → ok:true, so this alone proves the retry happened.)
    const second = await postRcaReport(fakeDeps({ techDestination: 'attachment' }), 'case-h')

    expect(second.attachment!.ok).toBe(true)
    expect(second.comment!.ok).toBe(true)

    const persisted = JSON.parse(jobRow(jobId).post_results!)
    expect(persisted.attachment.ok).toBe(true)
    expect(persisted.comment.ok).toBe(true)
  })

  it('retry after partial failure: the already-succeeded comment is NOT re-posted; the failed attachment IS retried', async () => {
    createCase(db, home, { slug: 'case-i', title: 'Case I', jiraKey: 'PROJ-9' })
    writeArtifacts('case-i')
    const jobId = insertJob('case-i')

    const first = await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        uploadAttachment: async () => {
          throw new Error('upload failed: 500')
        }
      }),
      'case-i'
    )
    expect(first.attachment!.ok).toBe(false)
    expect(first.comment!.ok).toBe(true)

    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []
    let uploadCalled = false
    const second = await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        calls,
        uploadAttachment: async (_key, filename) => {
          uploadCalled = true
          return { id: 'att-2', filename }
        }
      }),
      'case-i'
    )

    expect(uploadCalled).toBe(true) // the failed attachment WAS retried
    expect(second.attachment!.ok).toBe(true)
    // addCommentToJiraIssue is the only callTool use in attachment mode — zero calls here means
    // the already-succeeded comment was not re-posted.
    expect(calls).toHaveLength(0)
    expect(second.comment).toEqual(first.comment) // kept as-is, unchanged from the first call

    const persisted = JSON.parse(jobRow(jobId).post_results!)
    expect(persisted.attachment.ok).toBe(true)
    expect(persisted.comment).toEqual(first.comment)
  })

  it('retry after full success: nothing is re-attempted and results are unchanged', async () => {
    createCase(db, home, { slug: 'case-j', title: 'Case J', jiraKey: 'PROJ-10' })
    writeArtifacts('case-j')
    const jobId = insertJob('case-j')

    const first = await postRcaReport(fakeDeps({ techDestination: 'attachment' }), 'case-j')
    expect(first.attachment!.ok).toBe(true)
    expect(first.comment!.ok).toBe(true)

    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []
    let uploadCalled = false
    const second = await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        calls,
        uploadAttachment: async () => {
          uploadCalled = true
          return { id: 'should-not-happen', filename: 'x' }
        }
      }),
      'case-j'
    )

    expect(uploadCalled).toBe(false) // attachment already ok:true — not re-attempted
    expect(calls).toHaveLength(0) // comment already ok:true — not re-attempted
    expect(second).toEqual(first)

    const persisted = JSON.parse(jobRow(jobId).post_results!)
    expect(persisted).toEqual(first)
  })

  it('appends the Jira watermark below the tech note by default', async () => {
    createCase(db, home, { slug: 'case-w', title: 'Case W', jiraKey: 'PROJ-9' })
    writeArtifacts('case-w', '# exec summary', '# tech detail')
    insertJob('case-w')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    await postRcaReport(fakeDeps({ techDestination: 'attachment', calls }), 'case-w')

    const body = String(calls[0].args.commentBody)
    expect(body.endsWith(`\n\n${DEFAULT_WATERMARK_TEXT}`)).toBe(true)
    // The disclosure is a FOOTER: it must sit below the "Full technical RCA attached" note,
    // not between the summary and the note.
    expect(body.indexOf('rca-case-w.md')).toBeLessThan(body.indexOf(DEFAULT_WATERMARK_TEXT))
  })

  it('omits the watermark when the Jira target is disabled', async () => {
    createCase(db, home, { slug: 'case-x', title: 'Case X', jiraKey: 'PROJ-10' })
    writeArtifacts('case-x', '# exec summary', '# tech detail')
    insertJob('case-x')
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    await postRcaReport(
      fakeDeps({
        techDestination: 'attachment',
        calls,
        watermark: { jira: { enabled: false, text: DEFAULT_WATERMARK_TEXT } }
      }),
      'case-x'
    )

    expect(String(calls[0].args.commentBody)).not.toContain(DEFAULT_WATERMARK_TEXT)
  })

  it('does not stack a second watermark when a failed comment is re-posted', async () => {
    createCase(db, home, { slug: 'case-y', title: 'Case Y', jiraKey: 'PROJ-11' })
    writeArtifacts('case-y', '# exec summary', '# tech detail')
    const jobId = insertJob('case-y', {
      postResults: {
        attachment: { ok: true, id: 'att-1', at: '2026-01-02' },
        comment: { ok: false, error: 'boom', at: '2026-01-02' }
      }
    })
    const calls: { tool: string; instanceId: string; args: Record<string, unknown> }[] = []

    const res = await postRcaReport(fakeDeps({ techDestination: 'attachment', calls }), 'case-y')

    expect(res.comment!.ok).toBe(true)
    const body = String(calls[0].args.commentBody)
    expect(body.split(DEFAULT_WATERMARK_TEXT)).toHaveLength(2) // exactly one occurrence
    expect(jobRow(jobId).post_results).toContain('"ok":true')
  })
})

describe('postRcaReport on Rovo v2', () => {
  type Call = { name: string; args: Record<string, unknown> }
  function v2Deps(
    calls: Call[],
    overrides: Partial<Record<string, (a: Record<string, unknown>) => unknown>> = {},
    opts: FakeDepsOpts = {}
  ): PostRcaDeps {
    const handlers: Record<string, (a: Record<string, unknown>) => unknown> = {
      'executeRead:getConfluenceSpace': () => ({ id: '2001', key: 'ENG' }),
      createConfluenceContent: () => ({
        ok: true,
        content: {
          id: '4001',
          baseUrl: 'https://example.atlassian.net/wiki',
          webUrl: '/spaces/ENG/pages/4001/RCA'
        }
      }),
      addOrEditJiraIssueComment: () => ({ commentId: '20001' }),
      ...overrides
    }
    return {
      ...fakeDeps(opts),
      callTool: async () => {
        throw new Error('v1 callTool must not be used on v2')
      },
      transport: () => 'mcp',
      rovoTool: async (_id, name, args) => {
        calls.push({ name, args })
        const key = name.startsWith('execute') ? `${name}:${String(args.name)}` : name
        const out = handlers[key]!(args)
        if (out instanceof Error) throw out
        return out
      }
    }
  }

  it('confluence-page mode: resolves the space id, creates the page, comments with the page link', async () => {
    createCase(db, home, { slug: 'case-v2', title: 'Case V2', jiraKey: 'PROJ-9' })
    writeArtifacts('case-v2', '# exec', '# tech')
    insertJob('case-v2')
    const calls: Call[] = []
    const res = await postRcaReport(
      v2Deps(calls, {}, { techDestination: 'confluence-page', confluenceSpaceKey: 'ENG' }),
      'case-v2'
    )
    expect(calls.map((c) => c.name)).toEqual([
      'executeRead',
      'createConfluenceContent',
      'addOrEditJiraIssueComment'
    ])
    expect(calls[0].args).toEqual({
      cloudId: 'https://example.atlassian.net',
      name: 'getConfluenceSpace',
      inputs: { spaceIdOrKey: 'ENG' }
    })
    expect(calls[1].args).toEqual({
      cloudId: 'https://example.atlassian.net',
      parent: { spaceId: '2001' },
      contentType: 'page',
      title: 'RCA — Case V2 (PROJ-9)',
      body: { format: 'markdown', value: '# tech' }
    })
    expect(calls[2].args).toMatchObject({
      cloudId: 'https://example.atlassian.net',
      issueIdOrKey: 'PROJ-9',
      contentFormat: 'markdown'
    })
    expect(String(calls[2].args.commentBody)).toContain(
      'https://example.atlassian.net/wiki/spaces/ENG/pages/4001/RCA'
    )
    expect(res.confluencePage).toMatchObject({
      ok: true,
      url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/4001/RCA'
    })
    expect(res.comment!.ok).toBe(true)
  })

  it('attachment mode uploads through deps.uploadAttachment and comments via addOrEditJiraIssueComment', async () => {
    createCase(db, home, { slug: 'case-v2a', title: 'A', jiraKey: 'PROJ-10' })
    writeArtifacts('case-v2a')
    insertJob('case-v2a')
    const calls: Call[] = []
    const res = await postRcaReport(
      v2Deps(calls, {}, { techDestination: 'attachment' }),
      'case-v2a'
    )
    expect(res.attachment).toMatchObject({ ok: true, id: 'att-1' })
    expect(calls.map((c) => c.name)).toEqual(['addOrEditJiraIssueComment'])
  })

  it('a failed comment is recorded as ok:false, and a re-post skips the page already made', async () => {
    createCase(db, home, { slug: 'case-v2b', title: 'B', jiraKey: 'PROJ-11' })
    writeArtifacts('case-v2b')
    const jobId = insertJob('case-v2b')
    const calls: Call[] = []
    const failing = v2Deps(
      calls,
      {
        addOrEditJiraIssueComment: () =>
          new Error('addOrEditJiraIssueComment: Issue does not exist')
      },
      { techDestination: 'confluence-page', confluenceSpaceKey: 'ENG' }
    )
    const first = await postRcaReport(failing, 'case-v2b')
    expect(first.comment).toMatchObject({ ok: false })
    expect(first.confluencePage!.ok).toBe(true)
    calls.length = 0
    await postRcaReport(
      v2Deps(calls, {}, { techDestination: 'confluence-page', confluenceSpaceKey: 'ENG' }),
      'case-v2b'
    )
    expect(calls.map((c) => c.name)).toEqual(['addOrEditJiraIssueComment'])
    expect(JSON.parse(jobRow(jobId).post_results!).comment.ok).toBe(true)
  })

  it('a space without an id fails the page with a clear error and creates nothing', async () => {
    createCase(db, home, { slug: 'case-v2d', title: 'D', jiraKey: 'PROJ-13' })
    writeArtifacts('case-v2d')
    insertJob('case-v2d')
    const calls: Call[] = []
    const res = await postRcaReport(
      v2Deps(
        calls,
        { 'executeRead:getConfluenceSpace': () => ({ key: 'ENG', name: 'Eng' }) },
        { techDestination: 'confluence-page', confluenceSpaceKey: 'ENG' }
      ),
      'case-v2d'
    )
    expect(res.confluencePage).toMatchObject({ ok: false })
    expect(res.confluencePage!.ok === false && res.confluencePage!.error).toContain('has no id')
    expect(calls.map((c) => c.name)).not.toContain('createConfluenceContent')
  })

  it('throws a configuration error when v2 is selected but no rovoTool is wired', async () => {
    createCase(db, home, { slug: 'case-v2c', title: 'C', jiraKey: 'PROJ-12' })
    writeArtifacts('case-v2c')
    insertJob('case-v2c')
    await expect(
      postRcaReport({ ...fakeDeps(), transport: () => 'mcp' }, 'case-v2c')
    ).rejects.toThrow('Rovo v2 posting is not configured.')
  })
})
