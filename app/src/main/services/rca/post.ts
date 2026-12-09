import fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { PostResults } from '../../../shared/rca'
import type { AppSettings } from '../../../shared/settings'
import { getCase } from '../caseService'
import { reportFile } from './artifacts'
import { applyWatermark } from '../../../shared/watermark'
import { providerFor, type TicketProviderRegistry } from '../tickets/provider'
import { postRcaToGithub } from './postGithub'

export interface PostRcaDeps {
  db: DatabaseSync
  argusHome: string
  settings: () => AppSettings
  callTool: (instanceId: string, name: string, args: Record<string, unknown>) => Promise<string>
  uploadAttachment: (
    key: string,
    filename: string,
    content: string
  ) => Promise<{ id: string; filename: string }>
  /** Finds the preset==='rovo' connector; throws the same not-configured message as
   *  `resolveAtlassianCreds` when none exists. */
  resolveRovoInstanceId: () => string
  /** AtlassianClient.resolveSiteUrl(instanceId) — used both as the tool calls' `cloudId`
   *  (a site URL is an accepted cloudId form) and for the Confluence page link fallback. */
  siteUrl: () => Promise<string | null>
  /** Both providers; used to route a GitHub-bound case away from the Rovo path. */
  providers?: TicketProviderRegistry
  /** Which Atlassian backend the Rovo connector uses (resolveAtlassianCreds().transport).
   *  Absent → 'rest' (v1 tool names via callTool). */
  transport?: () => 'rest' | 'mcp'
  /** v2 tool call returning `data`; in-band and protocol errors throw (rovoToolCaller). */
  rovoTool?: (instanceId: string, name: string, args: Record<string, unknown>) => Promise<unknown>
}

interface JobRow {
  id: number
  post_results: string | null
}

/** First http(s) URL in a tool's free-text response, or null. Rovo's create-page tools return
 *  human-readable text ("Created page ... at <url>") rather than structured JSON. */
function extractFirstUrl(text: string): string | null {
  const m = text.match(/https?:\/\/\S+/)
  if (!m) return null
  return m[0].replace(/[)\].,;]+$/, '') // trim trailing punctuation a sentence wrapped it in
}

function nowIso(): string {
  return new Date().toISOString()
}

function attachmentNote(filename: string): string {
  return `\n\n_Full technical RCA attached as **${filename}**._`
}

function confluenceNote(url: string | undefined, title: string): string {
  return url
    ? `\n\n_Full technical RCA: ${url}_`
    : `\n\n_Full technical RCA published to Confluence ("${title}")._`
}

/**
 * Posts a confirmed RCA report to Jira/Confluence via the Rovo MCP connector: the technical
 * drill-down first (attachment or Confluence page per `settings.rca.techDestination`), then an
 * exec-summary Jira comment that references it. Each target runs in its own try/catch — a
 * failure on one never blocks the other — and results are merged onto (never replacing) any
 * `post_results` already on the newest confirmed `rca_jobs` row, so retrying one target keeps
 * the other's prior record intact.
 *
 * A target already recorded `ok: true` is NOT re-attempted — retrying a partial failure must
 * not re-post a comment or duplicate a page/attachment that already succeeded. When the tech
 * target is skipped this way, the exec comment's `techNote` (if the comment itself still needs
 * posting) is derived from that PRIOR record — its `url` for a Confluence page, or the
 * deterministic `rca-<slug>.md` filename for an attachment — never from a fresh call. A mode
 * switch between calls (`techDestination` changed) always posts the newly-selected target,
 * since its record won't be `ok: true` yet.
 */
export async function postRcaReport(deps: PostRcaDeps, slug: string): Promise<PostResults> {
  const kase = getCase(deps.db, slug)
  if (!kase) throw new Error(`Unknown case: ${slug}`)
  if (!kase.jiraKey) throw new Error('This case has no linked Jira issue.')

  if (kase.ticketProvider === 'github') {
    if (!deps.providers) throw new Error('GitHub posting is not configured.')
    return postRcaToGithub(
      {
        db: deps.db,
        argusHome: deps.argusHome,
        settings: deps.settings,
        provider: providerFor('github', deps.providers)
      },
      slug
    )
  }

  const job = deps.db
    .prepare(
      `SELECT id, post_results FROM rca_jobs
       WHERE case_slug = ? AND confirmed_at IS NOT NULL
       ORDER BY id DESC LIMIT 1`
    )
    .get(slug) as JobRow | undefined
  if (!job) throw new Error('No confirmed RCA report to post — confirm the draft first.')

  // Through `reportFile`, never a hand-typed filename: `rca/artifacts.ts` owns these names and
  // `caseArchive`'s keep-set is derived from the same constants. A second copy here would let a
  // rename move the file archiving keeps while this path kept reading the old one — i.e.
  // archiving would delete the very file posting depends on.
  const execMd = fs.readFileSync(reportFile(deps.argusHome, slug, 'exec'), 'utf8')
  const techMd = fs.readFileSync(reportFile(deps.argusHome, slug, 'tech'), 'utf8')

  const results: PostResults = job.post_results ? (JSON.parse(job.post_results) as PostResults) : {}
  const cfg = deps.settings().rca
  const rovo = deps.resolveRovoInstanceId()
  const v2 = (deps.transport?.() ?? 'rest') === 'mcp'
  if (v2 && !deps.rovoTool) throw new Error('Rovo v2 posting is not configured.')

  // Both Rovo tool calls need a cloudId; without a resolvable site there is nothing postable —
  // fail loudly up front rather than silently passing `undefined` into a required tool argument.
  const cloudId = await deps.siteUrl()
  if (!cloudId) {
    throw new Error(
      'Cannot resolve the Atlassian site for posting — authorize the connector in Settings → Connectors.'
    )
  }

  let techNote = ''
  if (cfg.techDestination === 'attachment') {
    if (results.attachment?.ok) {
      // Already posted — do not re-upload (would duplicate the Jira attachment). The exec
      // comment (if it still needs posting) references the deterministic filename, which is
      // stable across calls regardless of whether this run or a prior one produced it.
      techNote = attachmentNote(`rca-${slug}.md`)
    } else {
      try {
        const a = await deps.uploadAttachment(kase.jiraKey, `rca-${slug}.md`, techMd)
        results.attachment = { ok: true, id: a.id, at: nowIso() }
        techNote = attachmentNote(a.filename)
      } catch (err) {
        results.attachment = { ok: false, error: (err as Error).message, at: nowIso() }
      }
    }
  } else {
    const title = `RCA — ${kase.title} (${kase.jiraKey})`
    if (results.confluencePage?.ok) {
      // Already posted — do not create a duplicate page. Reuse the prior record's url.
      techNote = confluenceNote(results.confluencePage.url, title)
    } else {
      try {
        let url: string | null
        if (v2) {
          // v2 needs the numeric space id: a key is rejected ("Expected type is Long", spec §8.3).
          const space = (await deps.rovoTool!(rovo, 'executeRead', {
            cloudId,
            name: 'getConfluenceSpace',
            inputs: { spaceIdOrKey: cfg.confluenceSpaceKey }
          })) as { id?: unknown }
          if (space.id == null || String(space.id) === '')
            throw new Error(`Confluence space ${cfg.confluenceSpaceKey} has no id`)
          const created = (await deps.rovoTool!(rovo, 'createConfluenceContent', {
            cloudId,
            parent: { spaceId: String(space.id) },
            contentType: 'page',
            title,
            body: { format: 'markdown', value: techMd }
          })) as { content?: { baseUrl?: unknown; webUrl?: unknown } }
          const web = created.content?.webUrl
          url =
            typeof web !== 'string' || !web
              ? null
              : /^https?:\/\//.test(web)
                ? web
                : `${typeof created.content?.baseUrl === 'string' ? created.content.baseUrl : ''}${web}`
        } else {
          const raw = await deps.callTool(rovo, 'createConfluencePage', {
            cloudId,
            // settings.rca.confluenceSpaceKey holds a space *key* (e.g. "ENG"), not a numeric
            // id — the v1 tool's `spaceId` argument accepts and auto-resolves a key.
            spaceId: cfg.confluenceSpaceKey,
            title,
            body: techMd,
            contentFormat: 'markdown'
          })
          url = extractFirstUrl(raw)
        }
        results.confluencePage = { ok: true, url: url ?? undefined, at: nowIso() }
        techNote = confluenceNote(url ?? undefined, title)
      } catch (err) {
        results.confluencePage = { ok: false, error: (err as Error).message, at: nowIso() }
      }
    }
  }

  if (!results.comment?.ok) {
    try {
      const commentArgs = {
        cloudId,
        issueIdOrKey: kase.jiraKey,
        // Watermark LAST, after techNote, so the disclosure is the comment's footer. Read via
        // a fresh settings() access: the local `cfg` above is bound to `.rca`, not the root.
        commentBody: applyWatermark(execMd + techNote, deps.settings().watermark.jira),
        contentFormat: 'markdown'
      }
      if (v2) await deps.rovoTool!(rovo, 'addOrEditJiraIssueComment', commentArgs)
      else await deps.callTool(rovo, 'addCommentToJiraIssue', commentArgs)
      results.comment = { ok: true, at: nowIso() }
    } catch (err) {
      results.comment = { ok: false, error: (err as Error).message, at: nowIso() }
    }
  }
  // else: comment already posted — do not duplicate it; keep the existing record.

  deps.db
    .prepare(`UPDATE rca_jobs SET post_results = ? WHERE id = ?`)
    .run(JSON.stringify(results), job.id)
  return results
}
