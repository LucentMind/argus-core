import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  actionsJobId,
  bucketOfCheckRun,
  bucketOfStatusContext,
  rollupOf,
  type PrCheck,
  type PrRollup,
  type PrStatus
} from '../../shared/prStatus'
import { AtlassianError } from './atlassian'

const execFileAsync = promisify(execFile)

/**
 * The ONLY module that spawns `gh` (spec §7: GitHub is core plumbing, reached through one
 * thin seam so multi-VCS stays possible without being built). Every caller injects a
 * `Runner`, so no test ever spawns a process.
 */
export type Runner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; maxBytes?: number }
) => Promise<string>

/**
 * How much stdout a `gh` call may produce. Node's `execFile` default is **1 MB**, and exceeding
 * it kills the child and rejects with `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` — a limit nothing at
 * the call site hints at. Shipping that default made `fetch_check_logs` fail on precisely the
 * logs it exists to read, and left `CI_LOG_MAX_BYTES` truncation unreachable: any log big enough
 * to need truncating blew the buffer first. Found 2026-07-28 against a real 3.08 MB log.
 *
 * Treat an explicit `maxBuffer` as part of the same habit as this module's explicit `timeout`.
 */
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024

/**
 * Deliberately does NOT catch: execFile's rejection carries `.code` and `.stderr`, and
 * `prSearch.ts` already branches on `e.code === 'ENOENT'`. Wrapping the error here would
 * break that caller silently. Callers that want prose use `ghErrorText` below.
 */
export const defaultGhRunner: Runner = async (cmd, args, opts) => {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: opts?.timeoutMs,
    maxBuffer: opts?.maxBytes ?? GH_MAX_BUFFER_BYTES
  })
  return stdout.trim()
}

/** A `gh pr view`/`gh api` round trip. A cold API call is well under this. */
export const GH_TIMEOUT_MS = 20_000

/** Human/model-facing text for a failed gh call: the API's own stderr when there is one. */
export function ghErrorText(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { stderr?: string }
  if (e?.code === 'ENOENT') return 'GitHub CLI (gh) is not installed'
  return (e?.stderr ?? '').trim() || (e as Error)?.message || String(err)
}

/**
 * Classifies a failed `gh` call into the `AtlassianErrorCode` vocabulary the whole ticket
 * abstraction (Jira AND GitHub — the name predates the second provider) already speaks, so a
 * `gh`-shaped failure reaching `main/index.ts`'s `jiraResult` carries the same typed shape as
 * an `AtlassianError` instead of falling into the generic `internal` bucket (spec §7 rows 1-2).
 *
 * Used at the ONE seam where the ticket path's raw `gh` rejections are turned into prose:
 * `createGithubProvider`'s `run` helper. `defaultGhRunner` itself must stay uncaught —
 * `prSearch.ts` branches on the raw `e.code === 'ENOENT'` — this is a separate, later seam.
 */
export function ghAtlassianError(err: unknown): AtlassianError {
  const e = err as NodeJS.ErrnoException & { stderr?: string }
  if (e?.code === 'ENOENT')
    return new AtlassianError('not-configured', 'GitHub CLI (gh) is not installed')
  const text = ghErrorText(err)
  if (/gh auth login|not logged in|authentication required/i.test(text))
    return new AtlassianError(
      'auth',
      'GitHub CLI is not authenticated — run `gh auth login` and try again.'
    )
  if (/could not resolve to an issue|not found \(http 404\)/i.test(text))
    return new AtlassianError('not-found', 'Ticket not found on GitHub.')
  return new AtlassianError('internal', text)
}

/**
 * GitHub rejects an inline comment whose line is not in the PR's diff hunks (HTTP 422).
 * That is a legitimate outcome for a finding anchored at context the diff does not touch,
 * so `postReviewComment` falls back to a PR-level comment rather than failing.
 */
export function isLineNotInDiff(err: unknown): boolean {
  if (/part of the diff/i.test(ghErrorText(err))) return true
  // Real `gh api` (captured 2026-07-29): stderr says only "gh: Validation Failed (HTTP 422)".
  // The API's sub-errors land as a JSON body on STDOUT, and the anchor failure is identified
  // by field, not prose — `pull_request_review_thread.line` / "could not be resolved".
  const stdout = (err as { stdout?: string })?.stdout ?? ''
  if (!stdout) return false
  try {
    const body = JSON.parse(stdout) as {
      status?: string
      errors?: { field?: string }[]
    }
    return (
      body.status === '422' &&
      (body.errors ?? []).some((e) => (e.field ?? '').startsWith('pull_request_review_thread'))
    )
  } catch {
    return false
  }
}

export interface PrHead {
  /** The PR's head BRANCH name — the push target. */
  ref: string
  /** The head commit sha — the `commit_id` an inline comment must anchor to. */
  sha: string
  /** True for a PR from a fork. Pushing to it is out of scope (design decision 4). */
  isCrossRepository: boolean
}

export async function prHead(run: Runner, repo: string, number: number): Promise<PrHead> {
  const out = await run(
    'gh',
    [
      'pr',
      'view',
      String(number),
      '--repo',
      repo,
      '--json',
      'headRefName,headRefOid,isCrossRepository'
    ],
    { timeoutMs: GH_TIMEOUT_MS }
  )
  const j = JSON.parse(out) as {
    headRefName: string
    headRefOid: string
    isCrossRepository: boolean
  }
  return { ref: j.headRefName, sha: j.headRefOid, isCrossRepository: j.isCrossRepository }
}

function htmlUrlOf(out: string): string {
  return (JSON.parse(out) as { html_url: string }).html_url
}

/**
 * An inline review comment on `path:line` of the PR's head commit. `-F line=` (not `-f`)
 * so gh sends a JSON number; the API rejects a string there.
 */
export async function postInlineComment(
  run: Runner,
  input: {
    repo: string
    number: number
    commitId: string
    path: string
    line: number
    body: string
  }
): Promise<string> {
  const out = await run(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${input.repo}/pulls/${input.number}/comments`,
      '-f',
      `commit_id=${input.commitId}`,
      '-f',
      `path=${input.path}`,
      '-F',
      `line=${input.line}`,
      '-f',
      'side=RIGHT',
      '-f',
      `body=${input.body}`
    ],
    { timeoutMs: GH_TIMEOUT_MS }
  )
  return htmlUrlOf(out)
}

/** A PR-level (non-inline) comment. The fallback when the anchor line is not in the diff. */
export async function postIssueComment(
  run: Runner,
  input: { repo: string; number: number; body: string }
): Promise<string> {
  const out = await run(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${input.repo}/issues/${input.number}/comments`,
      '-f',
      `body=${input.body}`
    ],
    { timeoutMs: GH_TIMEOUT_MS }
  )
  return htmlUrlOf(out)
}

/** Longer than GH_TIMEOUT_MS: a log is a blob download, not a metadata call. The real capture
 *  (Task 1) was 136 KB for one job, delivered as plain text after `gh` transparently followed the
 *  API's redirect to a signed blob url. */
export const GH_LOG_TIMEOUT_MS = 60_000

/**
 * A job log is the one `gh` response with no natural size bound — the capture that motivated the
 * default was 3.08 MB, and a verbose matrix job can be far larger. Well above the 2 MB the caller
 * keeps, because the whole body must be buffered before it can be tail-truncated.
 *
 * Beyond this the call still fails loudly (execFile kills the child) rather than silently
 * returning a head-truncated log. If real logs ever approach it, stream the response and keep a
 * rolling tail instead of raising the number again.
 */
export const GH_LOG_MAX_BYTES = 64 * 1024 * 1024

/** A GitHub Actions job's log, as plain text. The API redirects to a blob; `gh` follows it. */
export async function fetchJobLog(run: Runner, repo: string, jobId: number): Promise<string> {
  return run('gh', ['api', `repos/${repo}/actions/jobs/${jobId}/logs`], {
    timeoutMs: GH_LOG_TIMEOUT_MS,
    maxBytes: GH_LOG_MAX_BYTES
  })
}

export interface PrTarget {
  owner: string
  repo: string
  number: number
}

/** Stable map key. Owner and repo are lowercased because GitHub treats them case-insensitively
 *  and a binding's stored casing is whatever the user or `gh` happened to produce. */
export function prTargetKey(t: PrTarget): string {
  return `${t.owner.toLowerCase()}/${t.repo.toLowerCase()}#${t.number}`
}

/** A bare GitHub name. Anything else would be interpolated into a GraphQL string literal. */
const NAME_RE = /^[A-Za-z0-9._-]+$/

/**
 * One aliased `repository` block per target, so N pull requests cost ONE round trip (design
 * decision 2) — the whole reason the dashboard can show a dot per case at all.
 *
 * Targets are interpolated, not parameterized: GraphQL variables cannot name aliases, and a
 * per-target variable set would have to be assembled by string anyway. `owner`/`repo` are
 * therefore validated against a bare-name pattern and `number` must be an integer, because a
 * binding is user-supplied data (the manual-link field accepts a typed reference) reaching a
 * query language.
 */
export function buildPrStatusQuery(targets: PrTarget[]): string {
  const blocks = targets.map((t, i) => {
    assertTarget(t)
    // `oid` pins any follow-up page to THIS commit (see `buildContextPageQuery`); `state` is
    // GitHub's own verdict, read only to catch a list that cannot explain it (`reconcile`).
    return `  t${i}: repository(owner: "${t.owner}", name: "${t.repo}") {
    pullRequest(number: ${t.number}) {
      number url state isDraft mergeable mergeStateStatus reviewDecision
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        state
        contexts(first: ${CONTEXT_PAGE_SIZE}) { ${PAGE_INFO} nodes {
          ${contextFields(t.number)}
        } }
      } } } }
    }
  }`
  })
  return `query {\n${blocks.join('\n')}\n}`
}

/** GitHub's per-connection maximum. A pull request can carry far more contexts than this —
 *  vercel/next.js PRs routinely carry 110–130, and #255 was filed against one with 293. */
const CONTEXT_PAGE_SIZE = 100

/** Pages read per pull request, the first included, before giving up. Each page is one more
 *  `gh` round trip on the poll; a pull request past this many checks shows `unavailable` with
 *  the reason, never a verdict over the part that was read. */
const MAX_CONTEXT_PAGES = 10

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }'

/** A git object id: SHA-1, or SHA-256 for a repository that uses it. */
const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** GitHub's cursors are opaque base64 (`MTAw` is "100"). Anything else is refused rather than
 *  interpolated into a GraphQL string literal. */
const CURSOR_RE = /^[A-Za-z0-9+/=_-]+$/

function assertTarget(t: PrTarget): void {
  if (!NAME_RE.test(t.owner) || !NAME_RE.test(t.repo)) {
    throw new Error(`Invalid repository name: ${t.owner}/${t.repo}`)
  }
  if (!Number.isInteger(t.number)) {
    throw new Error(`Invalid pull request number: ${t.number}`)
  }
}

/** One context's fields — identical on the first page and every later one, so a check reads
 *  the same whichever page it landed on. */
function contextFields(number: number): string {
  return `__typename
          ... on CheckRun { name status conclusion isRequired(pullRequestNumber: ${number}) detailsUrl }
          ... on StatusContext { context state isRequired(pullRequestNumber: ${number}) targetUrl }`
}

/** One pull request still owed a page: where its contexts continue from. */
export interface ContextPage {
  /** The alias the first query gave this target (`t3`), kept so errors map back by path. */
  alias: string
  target: PrTarget
  oid: string
  cursor: string
}

/**
 * The next page of contexts for every pull request that has one, in one round trip.
 *
 * Reached through `object(oid:)`, not `pullRequest.commits(last: 1)` again: a push between the
 * two queries would otherwise splice the second page of a NEW commit onto the first page of the
 * old one, and the cursor of one commit's contexts means nothing on another's.
 */
export function buildContextPageQuery(pages: ContextPage[]): string {
  const blocks = pages.map(({ alias, target: t, oid, cursor }) => {
    assertTarget(t)
    if (!OID_RE.test(oid)) throw new Error(`Invalid commit oid: ${oid}`)
    if (!CURSOR_RE.test(cursor)) throw new Error(`Invalid page cursor: ${cursor}`)
    return `  ${alias}: repository(owner: "${t.owner}", name: "${t.repo}") {
    object(oid: "${oid}") { ... on Commit { statusCheckRollup {
      contexts(first: ${CONTEXT_PAGE_SIZE}, after: "${cursor}") { ${PAGE_INFO} nodes {
          ${contextFields(t.number)}
      } }
    } } }
  }`
  })
  return `query {\n${blocks.join('\n')}\n}`
}

interface GraphQlBody<T> {
  data?: Record<string, T | null>
  errors?: { path?: (string | number)[]; message: string }[]
}

interface RawContexts {
  /** Absent only from captures taken before paging was requested; GitHub always sends it. */
  pageInfo?: { hasNextPage: boolean; endCursor: string | null }
  nodes: (RawContext | null)[]
}

interface RawPr {
  number: number
  url: string
  state: string
  isDraft: boolean
  mergeable: string
  mergeStateStatus: string
  reviewDecision: string | null
  commits: {
    nodes: {
      commit: {
        oid?: string
        statusCheckRollup: { state?: string | null; contexts: RawContexts } | null
      }
    }[]
  }
}

interface RawCommitObject {
  object: { statusCheckRollup: { contexts: RawContexts } | null } | null
}

interface RawContext {
  __typename: string
  name?: string
  status?: string | null
  conclusion?: string | null
  isRequired?: boolean | null
  detailsUrl?: string | null
  context?: string
  state?: string | null
  targetUrl?: string | null
}

/**
 * Contexts are mapped 1:1 and in order, NOT de-duplicated by name. Real pull requests repeat
 * check names freely — the Task 1 capture found "Semantic Pull Request" twice on one PR and 46
 * contexts under 20 distinct names on another — and each repeat is a separate run with its own
 * job id and its own verdict. Collapsing them would hide a red run behind a green one.
 *
 * Returns null when any context node is null. GraphQL reports a field-level error by nulling
 * the node it occurred on while leaving the pull request node intact (captured in
 * `fixtures/prStatus.nullNodes.json`), so the `if (!pr)` guard in the caller never fires for
 * that shape. Mapping the survivors would silently under-report — the missing node could be
 * the only red check — so the caller marks the whole target unavailable instead.
 */
function checksOf(nodes: (RawContext | null)[]): PrCheck[] | null {
  if (nodes.some((n) => n === null)) return null
  return (nodes as RawContext[]).map((n) => {
    if (n.__typename === 'CheckRun') {
      const url = n.detailsUrl ?? null
      return {
        name: n.name ?? '(unnamed check)',
        bucket: bucketOfCheckRun(n.status ?? null, n.conclusion ?? null),
        required: n.isRequired === true,
        url,
        jobId: actionsJobId(url)
      }
    }
    return {
      name: n.context ?? '(unnamed status)',
      bucket: bucketOfStatusContext(n.state ?? null),
      required: n.isRequired === true,
      url: n.targetUrl ?? null,
      jobId: null
    }
  })
}

const MERGE_STATES = new Set([
  'BLOCKED',
  'BEHIND',
  'CLEAN',
  'DIRTY',
  'DRAFT',
  'HAS_HOOKS',
  'UNSTABLE'
])

function unavailable(t: PrTarget, now: string, error: string): PrStatus {
  return {
    owner: t.owner,
    repo: t.repo,
    number: t.number,
    url: `https://github.com/${t.owner}/${t.repo}/pull/${t.number}`,
    state: 'UNKNOWN',
    isDraft: false,
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
    reviewDecision: null,
    rollup: 'unavailable',
    checks: [],
    fetchedAt: now,
    error
  }
}

/**
 * Every bound PR's status: one round trip for all of them, then one more per further page of
 * checks, batched across every pull request that still has one (#255 — the first page alone
 * is 100 contexts, and a failure on the 101st was invisible).
 *
 * `gh` exits non-zero when GraphQL reports errors even though it still prints a body carrying
 * the targets that DID resolve, so the rejection's `stdout` is parsed before giving up (design
 * decision 5 — confirmed against the real CLI in Task 1: exit 1, full JSON on stdout, the failing
 * alias named in `errors[].path[0]`). Each target then resolves independently, at every page:
 * one deleted PR, or one whose second page failed, marks its own case `unavailable` and leaves
 * every other case's real status intact. A target is never silently omitted from the returned
 * map — a missing entry would let a stale cache row survive.
 */
export async function fetchPrStatuses(
  run: Runner,
  targets: PrTarget[],
  now: string
): Promise<Map<string, PrStatus>> {
  const out = new Map<string, PrStatus>()
  if (targets.length === 0) return out

  const first = await runGraphQl<{ pullRequest: RawPr | null }>(run, buildPrStatusQuery(targets))

  // Every target that resolved, with the contexts read for it so far. A target that fails at
  // any page goes straight into `out` as unavailable and leaves this map — so a list that was
  // cut short can never reach `rollupOf` (#255).
  const read = new Map<
    string,
    { target: PrTarget; pr: RawPr; nodes: RawContext[]; githubState: string | null }
  >()
  let owed: ContextPage[] = []

  targets.forEach((t, i) => {
    const alias = `t${i}`
    const pr = first.body?.data?.[alias]?.pullRequest ?? null
    if (!pr) {
      out.set(
        prTargetKey(t),
        unavailable(t, now, first.own(alias) || 'No data returned for this pull request.')
      )
      return
    }
    const commit = pr.commits?.nodes?.[0]?.commit
    const contexts = commit?.statusCheckRollup?.contexts
    const nodes = contexts?.nodes ?? []
    if (nodes.some((n) => n === null)) {
      out.set(
        prTargetKey(t),
        unavailable(t, now, first.own(alias) || 'This pull request’s checks could not be read.')
      )
      return
    }
    read.set(alias, {
      target: t,
      pr,
      nodes: nodes as RawContext[],
      githubState: commit?.statusCheckRollup?.state ?? null
    })
    if (contexts?.pageInfo?.hasNextPage) {
      owed.push({
        alias,
        target: t,
        oid: commit?.oid ?? '',
        cursor: contexts.pageInfo.endCursor ?? ''
      })
    }
  })

  const giveUp = (p: ContextPage, error: string): void => {
    read.delete(p.alias)
    out.set(prTargetKey(p.target), unavailable(p.target, now, error))
  }

  for (let pagesRead = 1; owed.length > 0; pagesRead++) {
    if (pagesRead >= MAX_CONTEXT_PAGES) {
      const cap = MAX_CONTEXT_PAGES * CONTEXT_PAGE_SIZE
      for (const p of owed) {
        giveUp(p, `This pull request has more than ${cap} checks; Argus reads at most ${cap}.`)
      }
      break
    }
    // A malformed oid or cursor is refused per target, so it cannot sink the whole batch.
    const sendable = owed.filter((p) => {
      const ok = OID_RE.test(p.oid) && CURSOR_RE.test(p.cursor)
      if (!ok)
        giveUp(
          p,
          'GitHub returned paging data for this pull request’s checks that Argus could not follow.'
        )
      return ok
    })
    if (sendable.length === 0) break

    const page = await runGraphQl<RawCommitObject>(run, buildContextPageQuery(sendable))
    owed = []
    for (const p of sendable) {
      const contexts = page.body?.data?.[p.alias]?.object?.statusCheckRollup?.contexts
      if (!Array.isArray(contexts?.nodes) || contexts.nodes.some((n) => n === null)) {
        giveUp(p, page.own(p.alias) || 'The rest of this pull request’s checks could not be read.')
        continue
      }
      read.get(p.alias)!.nodes.push(...(contexts.nodes as RawContext[]))
      if (contexts.pageInfo?.hasNextPage) {
        owed.push({ ...p, cursor: contexts.pageInfo.endCursor ?? '' })
      }
    }
  }

  for (const { target: t, pr, nodes, githubState } of read.values()) {
    const key = prTargetKey(t)
    // Null nodes were refused page by page above, so this cannot be null here.
    const checks = checksOf(nodes)!
    // Computed once, over every page: a required check on page 2 changes what gates on page 1.
    const verdict = reconcile(rollupOf(checks), checks, githubState)
    if ('error' in verdict) {
      out.set(key, unavailable(t, now, verdict.error))
      continue
    }
    out.set(key, {
      owner: t.owner,
      repo: t.repo,
      number: pr.number,
      url: pr.url,
      state: (['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)
        ? pr.state
        : 'UNKNOWN') as PrStatus['state'],
      isDraft: pr.isDraft,
      mergeable: (['MERGEABLE', 'CONFLICTING'].includes(pr.mergeable)
        ? pr.mergeable
        : 'UNKNOWN') as PrStatus['mergeable'],
      mergeStateStatus: (MERGE_STATES.has(pr.mergeStateStatus)
        ? pr.mergeStateStatus
        : 'UNKNOWN') as PrStatus['mergeStateStatus'],
      reviewDecision: (pr.reviewDecision ?? null) as PrStatus['reviewDecision'],
      rollup: verdict.rollup,
      checks,
      fetchedAt: now,
      error: null
    })
  }
  return out
}

/**
 * One `gh api graphql` call, and the per-alias error lookup that goes with its body.
 *
 * `gh` exits non-zero when GraphQL reports errors even though it still prints a body carrying
 * the aliases that DID resolve, so the rejection's `stdout` is parsed before giving up (design
 * decision 5). `own(alias)` is that alias's own error, else the call's failure text: `.find`,
 * not `.map`, because GraphQL emits one error per nulled node and a 100-check pull request would
 * otherwise write 100 identical sentences into the cache.
 */
async function runGraphQl<T>(
  run: Runner,
  query: string
): Promise<{ body: GraphQlBody<T> | null; own: (alias: string) => string }> {
  let body: GraphQlBody<T> | null = null
  let failure = ''
  try {
    body = JSON.parse(
      await run('gh', ['api', 'graphql', '-f', `query=${query}`], { timeoutMs: GH_TIMEOUT_MS })
    ) as GraphQlBody<T>
  } catch (err) {
    failure = ghErrorText(err)
    const stdout = (err as { stdout?: string })?.stdout
    if (stdout) {
      try {
        body = JSON.parse(stdout) as GraphQlBody<T>
      } catch {
        // not JSON — every alias falls back to `failure`
      }
    }
  }
  return {
    body,
    own: (alias) => body?.errors?.find((e) => e.path?.[0] === alias)?.message || failure
  }
}

/**
 * GitHub's own verdict, as a guard on Argus's — never as a replacement for it.
 *
 * The two use different rules on purpose (`rollupOf` lets a non-required failure or cancellation
 * stay off red; GitHub counts both), so a plain "do they agree" test would raise false alarms on
 * every protected repository. The question asked here is narrower: does the list Argus read
 * contain ANYTHING that could explain GitHub's verdict? A red GitHub verdict with no failed or
 * cancelled check in the list means a check is missing from it — a push between pages, or a
 * limit nobody noticed, which is exactly how #255 stayed invisible. That shows `unavailable`
 * with the reason, not green. A GitHub verdict that is still waiting (`EXPECTED` is a required
 * status that has not reported at all, so it is in no list) turns a green rollup to `running`.
 */
function reconcile(
  computed: PrRollup,
  checks: PrCheck[],
  githubState: string | null
): { rollup: PrRollup } | { error: string } {
  if (githubState === 'FAILURE' || githubState === 'ERROR') {
    if (!checks.some((c) => c.bucket === 'fail' || c.bucket === 'cancelled')) {
      return {
        error:
          'GitHub reports this pull request’s checks as failing, but none of the checks Argus read failed. Refresh to read them again.'
      }
    }
  }
  if (
    (githubState === 'PENDING' || githubState === 'EXPECTED') &&
    (computed === 'passing' || computed === 'none')
  ) {
    return { rollup: 'running' }
  }
  return { rollup: computed }
}
