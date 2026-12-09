import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { buildPrStatusQuery, fetchPrStatuses, prTargetKey, type Runner } from '../github'
import { bucketOfCheckRun } from '../../../shared/prStatus'

const NOW = '2026-07-27T12:00:00.000Z'
const T0 = { owner: 'acme', repo: 'widget', number: 42 }

function payload(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      t0: {
        pullRequest: {
          number: 42,
          url: 'https://github.com/acme/widget/pull/42',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          reviewDecision: 'REVIEW_REQUIRED',
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          name: 'build',
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                          isRequired: true,
                          detailsUrl: 'https://github.com/acme/widget/actions/runs/1/job/99'
                        },
                        {
                          __typename: 'StatusContext',
                          context: 'ci/circleci',
                          state: 'SUCCESS',
                          isRequired: false,
                          targetUrl: 'https://circleci.com/gh/acme/widget/7'
                        }
                      ]
                    }
                  }
                }
              }
            ]
          },
          ...over
        }
      }
    }
  })
}

const OID = 'a'.repeat(40)

type Node = Record<string, unknown>

function checkRun(name: string, conclusion: string, isRequired = false): Node {
  return {
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion,
    isRequired,
    detailsUrl: null
  }
}

function passes(n: number, prefix = 'job'): Node[] {
  return Array.from({ length: n }, (_, i) => checkRun(`${prefix} ${i}`, 'SUCCESS'))
}

/** The first, batched response for one target, with GitHub's paging fields. */
function page1(
  nodes: Node[],
  opts: { hasNextPage: boolean; endCursor?: string; state?: string; alias?: string }
): string {
  return JSON.stringify({
    data: { [opts.alias ?? 't0']: prBlock(nodes, opts) }
  })
}

function prBlock(
  nodes: Node[],
  opts: { hasNextPage: boolean; endCursor?: string; state?: string }
): unknown {
  return {
    pullRequest: {
      number: 42,
      url: 'https://github.com/acme/widget/pull/42',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      reviewDecision: null,
      commits: {
        nodes: [
          {
            commit: {
              oid: OID,
              statusCheckRollup: {
                state: opts.state ?? 'FAILURE',
                contexts: {
                  pageInfo: { hasNextPage: opts.hasNextPage, endCursor: opts.endCursor ?? null },
                  nodes
                }
              }
            }
          }
        ]
      }
    }
  }
}

/** A follow-up response: the next page of one commit's contexts, fetched by oid. */
function nextPage(nodes: Node[], hasNextPage: boolean, endCursor: string | null = null): unknown {
  return {
    object: {
      statusCheckRollup: { contexts: { pageInfo: { hasNextPage, endCursor }, nodes } }
    }
  }
}

describe('fetchPrStatuses — more than one page of checks (#255)', () => {
  it('asks GitHub for paging info, the head commit and its own rollup verdict', () => {
    const q = buildPrStatusQuery([T0])
    expect(q).toContain('pageInfo { hasNextPage endCursor }')
    expect(q).toMatch(/commit \{ oid statusCheckRollup \{\s*state/)
  })

  it('fetches every page and reports a failure that sits past the 100th check', async () => {
    const calls: string[] = []
    const run: Runner = async (_cmd, args) => {
      const query = args.find((a) => a.startsWith('query='))!
      calls.push(query)
      if (calls.length === 1) return page1(passes(100), { hasNextPage: true, endCursor: 'MTAw' })
      return JSON.stringify({
        data: { t0: nextPage([checkRun('e2e', 'FAILURE'), ...passes(30, 'late')], false) }
      })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(calls).toHaveLength(2)
    // The follow-up is pinned to the commit page 1 came from, and continues from its cursor.
    expect(calls[1]).toContain(`object(oid: "${OID}")`)
    expect(calls[1]).toContain('after: "MTAw"')
    expect(calls[1]).toContain('isRequired(pullRequestNumber: 42)')
    expect(s.checks).toHaveLength(131)
    expect(s.checks.filter((c) => c.bucket === 'fail').map((c) => c.name)).toEqual(['e2e'])
    expect(s.rollup).toBe('failing')
    expect(s.error).toBeNull()
  })

  it('computes the rollup over all pages, so a required check on page 2 changes what gates', async () => {
    // Page 1 alone has nothing required, so its non-required failure would gate (→ failing).
    // Page 2 carries the repository's required check, which is green: the failure does not
    // gate after all, and the honest verdict is unstable.
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1)
        return page1([checkRun('lint', 'FAILURE'), ...passes(99)], {
          hasNextPage: true,
          endCursor: 'MTAw'
        })
      return JSON.stringify({
        data: { t0: nextPage([checkRun('build', 'SUCCESS', true)], false) }
      })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unstable')
  })

  it('keeps paging until GitHub says there is no next page', async () => {
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1) return page1(passes(100), { hasNextPage: true, endCursor: 'MTAw' })
      if (n === 2) return JSON.stringify({ data: { t0: nextPage(passes(100, 'b'), true, 'MjAw') } })
      return JSON.stringify({ data: { t0: nextPage([checkRun('last', 'FAILURE')], false) } })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(n).toBe(3)
    expect(s.checks).toHaveLength(201)
    expect(s.rollup).toBe('failing')
  })

  it('pages several pull requests in one round trip per page, and only the ones that need it', async () => {
    const T1 = { owner: 'acme', repo: 'gadget', number: 7 }
    const T2 = { owner: 'acme', repo: 'small', number: 3 }
    const calls: string[] = []
    const run: Runner = async (_cmd, args) => {
      calls.push(args.find((a) => a.startsWith('query='))!)
      if (calls.length === 1) {
        return JSON.stringify({
          data: {
            t0: prBlock(passes(100), { hasNextPage: true, endCursor: 'MTAw' }),
            t1: prBlock(passes(100), { hasNextPage: true, endCursor: 'MTAw', state: 'SUCCESS' }),
            t2: prBlock(passes(3), { hasNextPage: false, state: 'SUCCESS' })
          }
        })
      }
      return JSON.stringify({
        data: {
          t0: nextPage([checkRun('a', 'FAILURE')], false),
          t1: nextPage(passes(5, 'z'), false)
        }
      })
    }
    const map = await fetchPrStatuses(run, [T0, T1, T2], NOW)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('t0: repository(owner: "acme", name: "widget")')
    expect(calls[1]).toContain('t1: repository(owner: "acme", name: "gadget")')
    expect(calls[1]).not.toContain('"small"')
    expect(map.get(prTargetKey(T0))!.rollup).toBe('failing')
    expect(map.get(prTargetKey(T1))!.checks).toHaveLength(105)
    expect(map.get(prTargetKey(T2))!.rollup).toBe('passing')
  })

  it('marks the pull request unavailable, never green, when a later page cannot be read', async () => {
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1)
        return page1(passes(100), { hasNextPage: true, endCursor: 'MTAw', state: 'FAILURE' })
      throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
    expect(s.checks).toEqual([])
    expect(s.error).toBeTruthy()
  })

  it('marks only the pull request whose later page failed unavailable', async () => {
    const T1 = { owner: 'acme', repo: 'gadget', number: 7 }
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1) {
        return JSON.stringify({
          data: {
            t0: prBlock(passes(100), { hasNextPage: true, endCursor: 'MTAw' }),
            t1: prBlock(passes(100), { hasNextPage: true, endCursor: 'MTAw' })
          }
        })
      }
      throw Object.assign(new Error('Command failed'), {
        stdout: JSON.stringify({
          data: { t0: nextPage([checkRun('a', 'FAILURE')], false), t1: null },
          errors: [{ path: ['t1'], message: 'Something went wrong while executing your query.' }]
        })
      })
    }
    const map = await fetchPrStatuses(run, [T0, T1], NOW)
    expect(map.get(prTargetKey(T0))!.rollup).toBe('failing')
    const bad = map.get(prTargetKey(T1))!
    expect(bad.rollup).toBe('unavailable')
    expect(bad.error).toMatch(/something went wrong/i)
  })

  it('marks the pull request unavailable when a later page carries a null node', async () => {
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1) return page1(passes(100), { hasNextPage: true, endCursor: 'MTAw' })
      return JSON.stringify({ data: { t0: nextPage([null as unknown as Node], false) } })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
  })

  it('gives up with unavailable, not a partial green, past the page cap', async () => {
    let n = 0
    const run: Runner = async () => {
      n++
      if (n === 1) return page1(passes(100), { hasNextPage: true, endCursor: 'c1' })
      return JSON.stringify({ data: { t0: nextPage(passes(100, `p${n}`), true, `c${n}`) } })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
    expect(s.error).toMatch(/more than \d+ checks/i)
    expect(n).toBeLessThan(50)
  })

  it('refuses to interpolate a cursor or oid that is not the shape GitHub sends', async () => {
    const calls: string[] = []
    const run: Runner = async (_cmd, args) => {
      calls.push(args.find((a) => a.startsWith('query='))!)
      return page1(passes(100), { hasNextPage: true, endCursor: '") { evil }' })
    }
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(calls).toHaveLength(1)
    expect(s.rollup).toBe('unavailable')
  })

  it('does not show green when GitHub says FAILURE and no read check failed', async () => {
    // The list is complete by its own paging, yet GitHub's verdict is red — something changed
    // between pages, or a check is missing. A green dot would be a lie either way.
    const run: Runner = async () => page1(passes(5), { hasNextPage: false, state: 'FAILURE' })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
    expect(s.error).toMatch(/GitHub reports/i)
  })

  it('shows running, not passing, when GitHub is still waiting on a check Argus cannot see', async () => {
    const run: Runner = async () => page1(passes(5), { hasNextPage: false, state: 'EXPECTED' })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('running')
  })
})

describe('buildPrStatusQuery', () => {
  it('aliases one repository block per target', () => {
    const q = buildPrStatusQuery([T0, { owner: 'other', repo: 'thing', number: 7 }])
    expect(q).toContain('t0: repository(owner: "acme", name: "widget")')
    expect(q).toContain('pullRequest(number: 42)')
    expect(q).toContain('t1: repository(owner: "other", name: "thing")')
    expect(q).toContain('pullRequest(number: 7)')
  })

  it('refuses an owner or repo that is not a bare name', () => {
    expect(() => buildPrStatusQuery([{ owner: 'a"c', repo: 'widget', number: 1 }])).toThrow(
      /invalid repository/i
    )
    expect(() => buildPrStatusQuery([{ owner: 'acme', repo: 'w) { x }', number: 1 }])).toThrow(
      /invalid repository/i
    )
  })

  it('refuses a non-integer pr number', () => {
    expect(() => buildPrStatusQuery([{ owner: 'acme', repo: 'widget', number: 1.5 }])).toThrow(
      /invalid pull request number/i
    )
  })
})

describe('fetchPrStatuses', () => {
  it('asks whether each context is required, naming the pull request', () => {
    const q = buildPrStatusQuery([T0])
    expect(q).toContain('isRequired(pullRequestNumber: 42)')
    // Both node types carry it — a required check can be a third-party commit status.
    expect(q.match(/isRequired\(pullRequestNumber: 42\)/g)).toHaveLength(2)
  })

  it('carries isRequired through to the check, from a real capture', async () => {
    const captured = fs.readFileSync(
      path.join(__dirname, 'fixtures', 'prStatus.required.json'),
      'utf8'
    )
    const run: Runner = async () => captured
    const target = { owner: 'cli', repo: 'cli', number: 14003 }
    const s = (await fetchPrStatuses(run, [target], NOW)).get(prTargetKey(target))!
    expect(s.checks.filter((c) => c.required).map((c) => c.name)).toEqual([
      'build (ubuntu-latest)',
      'build (windows-latest)',
      'build (macos-latest)'
    ])
    expect(s.checks.filter((c) => !c.required)).toHaveLength(3)
  })

  it('defaults required to false when the field is absent', async () => {
    // Payload without isRequired fields should default to false
    const run: Runner = async () =>
      JSON.stringify({
        data: {
          t0: {
            pullRequest: {
              number: 42,
              url: 'https://github.com/acme/widget/pull/42',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              reviewDecision: 'REVIEW_REQUIRED',
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              __typename: 'CheckRun',
                              name: 'build',
                              status: 'COMPLETED',
                              conclusion: 'SUCCESS',
                              detailsUrl: 'https://github.com/acme/widget/actions/runs/1/job/99'
                            },
                            {
                              __typename: 'StatusContext',
                              context: 'ci/circleci',
                              state: 'SUCCESS',
                              targetUrl: 'https://circleci.com/gh/acme/widget/7'
                            }
                          ]
                        }
                      }
                    }
                  }
                ]
              }
            }
          }
        }
      })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.checks.every((c) => c.required === false)).toBe(true)
    // This payload also omits mergeStateStatus entirely — the absent-field half of "falls back
    // to UNKNOWN for an unrecognized or absent merge state", below.
    expect(s.mergeStateStatus).toBe('UNKNOWN')
  })

  it('marks the target unavailable when a context node came back null', async () => {
    // A field-level GraphQL error nulls every context node while leaving the pull request node
    // intact (fixtures/prStatus.nullNodes.json). Mapping the survivors would under-report —
    // possibly hiding the one red check — so the whole target goes unavailable instead.
    const captured = fs.readFileSync(
      path.join(__dirname, 'fixtures', 'prStatus.nullNodes.json'),
      'utf8'
    )
    const run: Runner = async () => captured
    const target = { owner: 'cli', repo: 'cli', number: 14003 }
    const s = (await fetchPrStatuses(run, [target], NOW)).get(prTargetKey(target))!
    expect(s.rollup).toBe('unavailable')
    expect(s.checks).toEqual([])
    // One error per node, so the message is taken once rather than repeated per check.
    expect(s.error).toBe('A pull request ID or pull request number is required.')
  })

  it('returns an empty map without calling gh when there are no targets', async () => {
    const run: Runner = async () => {
      throw new Error('gh must not be called')
    }
    expect((await fetchPrStatuses(run, [], NOW)).size).toBe(0)
  })

  it('maps checks, derives the rollup and keys by owner/repo#number', async () => {
    const run: Runner = async () => payload()
    const map = await fetchPrStatuses(run, [T0], NOW)
    const s = map.get(prTargetKey(T0))!
    expect(s.rollup).toBe('failing')
    expect(s.state).toBe('OPEN')
    expect(s.reviewDecision).toBe('REVIEW_REQUIRED')
    expect(s.fetchedAt).toBe(NOW)
    expect(s.error).toBeNull()
    expect(s.checks).toEqual([
      {
        name: 'build',
        bucket: 'fail',
        required: true,
        url: 'https://github.com/acme/widget/actions/runs/1/job/99',
        jobId: 99
      },
      {
        name: 'ci/circleci',
        bucket: 'pass',
        required: false,
        url: 'https://circleci.com/gh/acme/widget/7',
        jobId: null
      }
    ])
  })

  it('reports no checks as a none rollup, not as passing', async () => {
    const run: Runner = async () =>
      JSON.stringify({
        data: {
          t0: {
            pullRequest: {
              number: 42,
              url: 'https://github.com/acme/widget/pull/42',
              state: 'OPEN',
              isDraft: true,
              mergeable: 'UNKNOWN',
              reviewDecision: null,
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] }
            }
          }
        }
      })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('none')
    expect(s.checks).toEqual([])
    expect(s.isDraft).toBe(true)
  })

  it('keeps good targets and marks only the failing one unavailable', async () => {
    const T1 = { owner: 'acme', repo: 'gone', number: 1 }
    // gh exits non-zero on GraphQL errors but still prints the body; the runner rejection
    // carries it on `stdout` (see fixtures/README.md, captured in Task 1).
    const run: Runner = async () => {
      throw Object.assign(new Error('Command failed'), {
        stdout: JSON.stringify({
          data: { ...JSON.parse(payload()).data, t1: null },
          errors: [{ path: ['t1'], message: 'Could not resolve to a Repository with the name.' }]
        }),
        stderr: 'gh: Could not resolve to a Repository with the name.'
      })
    }
    const map = await fetchPrStatuses(run, [T0, T1], NOW)
    expect(map.get(prTargetKey(T0))!.rollup).toBe('failing')
    const bad = map.get(prTargetKey(T1))!
    expect(bad.rollup).toBe('unavailable')
    expect(bad.error).toMatch(/could not resolve/i)
    expect(bad.checks).toEqual([])
  })

  it('marks every target unavailable when gh fails with no parsable body', async () => {
    const run: Runner = async () => {
      throw Object.assign(new Error('spawn gh'), { code: 'ENOENT' })
    }
    const map = await fetchPrStatuses(run, [T0], NOW)
    const s = map.get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
    expect(s.error).toBe('GitHub CLI (gh) is not installed')
  })

  it('marks a target unavailable when its alias came back null with no matching error path', async () => {
    const run: Runner = async () => JSON.stringify({ data: { t0: null } })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('unavailable')
    expect(s.error).toMatch(/no data/i)
  })

  it('narrows mergeStateStatus, from a real capture', async () => {
    const captured = fs.readFileSync(
      path.join(__dirname, 'fixtures', 'prStatus.required.json'),
      'utf8'
    )
    const run: Runner = async () => captured
    const target = { owner: 'cli', repo: 'cli', number: 14003 }
    const s = (await fetchPrStatuses(run, [target], NOW)).get(prTargetKey(target))!
    expect(s.mergeStateStatus).toBe('CLEAN')
  })

  it('falls back to UNKNOWN for an unrecognized or absent merge state', async () => {
    const run: Runner = async () => payload({ mergeStateStatus: 'SOMETHING_NEW' })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.mergeStateStatus).toBe('UNKNOWN')
  })

  it('parses the real capture from Task 1 without throwing', async () => {
    const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'prStatus.graphql.json'), 'utf8')
    const run: Runner = async () => raw
    const map = await fetchPrStatuses(run, [T0], NOW)
    const s = map.get(prTargetKey(T0))!
    // The capture is from a real PR, so its values are unknown — but the SHAPE must survive:
    // a status is produced, it is not unavailable, and every check got a bucket and a name.
    expect(s.rollup).not.toBe('unavailable')
    for (const c of s.checks) {
      expect(c.name.length).toBeGreaterThan(0)
      expect(['pass', 'fail', 'cancelled', 'pending', 'skipped']).toContain(c.bucket)
    }
  })

  it('does not treat a GitHub FAILURE as unexplained when a non-required cancelled check explains it', async () => {
    // GitHub's rollup counts a cancelled run against the commit; Argus does not count a
    // non-gating one. That disagreement is a difference in rules, not a missing check.
    const run: Runner = async () =>
      page1([checkRun('build', 'SUCCESS', true), checkRun('flaky', 'CANCELLED')], {
        hasNextPage: false,
        state: 'FAILURE'
      })
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.rollup).toBe('passing')
    expect(s.error).toBeNull()
  })

  it('buckets a real commit where one job broke and the concurrency group killed two others as exactly one fail, not three', () => {
    // fixtures/prStatus.cancelled.json is an object(oid:) commit payload, not a pull request —
    // it cannot go through fetchPrStatuses. Read its nodes directly and map each through
    // bucketOfCheckRun, the same function the headline change (CANCELLED/STALE leaving `fail`) lives in.
    const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'prStatus.cancelled.json'), 'utf8')
    const nodes = (
      JSON.parse(raw) as {
        data: {
          t0: {
            object: {
              statusCheckRollup: {
                contexts: { nodes: { status: string; conclusion: string | null }[] }
              }
            }
          }
        }
      }
    ).data.t0.object.statusCheckRollup.contexts.nodes
    const buckets = nodes.map((n) => bucketOfCheckRun(n.status, n.conclusion))
    const tally = buckets.reduce<Record<string, number>>((acc, b) => {
      acc[b] = (acc[b] ?? 0) + 1
      return acc
    }, {})
    expect(tally).toEqual({ pass: 14, fail: 1, cancelled: 2, skipped: 3 })
  })

  it('keeps same-named checks as separate rows — real PRs repeat check names', async () => {
    // Observed in the Task 1 capture: vitejs/vite#23097 lists "Semantic Pull Request" twice, and
    // cli/cli#13998 had 46 contexts under 20 distinct names. Collapsing by name would hide runs.
    const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'prStatus.graphql.json'), 'utf8')
    const nodes = (
      JSON.parse(raw) as {
        data: {
          t0: {
            pullRequest: {
              commits: {
                nodes: { commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }[]
              }
            }
          }
        }
      }
    ).data.t0.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes
    const run: Runner = async () => raw
    const s = (await fetchPrStatuses(run, [T0], NOW)).get(prTargetKey(T0))!
    expect(s.checks).toHaveLength(nodes.length)
    expect(new Set(s.checks.map((c) => c.name)).size).toBeLessThan(s.checks.length)
  })
})
