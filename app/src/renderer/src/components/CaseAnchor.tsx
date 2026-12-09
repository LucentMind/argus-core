import { useLayoutEffect, useRef, useState } from 'react'
import { MenuButton, Checkbox } from './ui'
import { DeleteCaseDialog } from './DeleteCaseDialog'
import { uiStore } from '../lib/uiStore'
import { notice } from '../lib/noticeStore'
import { confirm } from '../lib/confirmStore'
import { settingsStore } from '../lib/settingsStore'
import { describeWorktreeState } from '../../../shared/worktrees'
import { useDistillJob, distillMenuLabel, isDistillInFlight } from '../lib/distillJob'
import { CASE_RESOLUTIONS } from '../../../shared/types'
import type { CaseResolution, CaseStatus } from '../../../shared/types'
import type { DistillJobRow } from '../../../shared/distill'

/**
 * The case identity and everything you can do to that case, as one control: the case id IS the
 * menu trigger (user-directed, 2026-08-02). It carried a `⋯` glyph beside the id before, which
 * made the id itself look inert and put a 12px target next to a 60px one that did the same
 * thing. No caret replaces it either — a caret beside a case id promises a list of cases, and
 * this menu opens Close as… / Export / Re-distill / Close tab.
 *
 * The box is drawn on hover only, for the same reason the mode switcher's is: a resting border
 * around every control turned the bar into a row of nested rectangles. The border is declared
 * transparent rather than absent so nothing shifts a pixel when it appears.
 *
 * The actions live here rather than in a parent for the same reason `Open in Jira` lives in
 * `JiraSection`: one component owns one subject end to end. `Close tab` is what lets the anchor
 * have no `×` — the active case is not in the tab strip any more, so there is no `×` to press.
 */

/** The tooltip on a disabled Archive/Restore row, keyed on the operation actually in flight.
 *  One table so the two rows cannot drift into describing different operations, and so neither
 *  can assert an archive when what is running is a restore. */
const BUSY_TITLE: Record<'archive' | 'restore', string> = {
  archive: 'An archive is already running for this case',
  restore: 'A restore is already running for this case'
}

/** The close confirm's two opt-ins. Each box owns its `useState` (ConfirmHost's `message` tree is
 *  static, so this keeps them re-rendering independently); `onChange` reports the current pair
 *  back to the caller via closure, since `confirm()` itself only ever resolves accept/cancel. */
function CloseOptIns({
  distillInitial,
  attributionInitial,
  onChange
}: {
  distillInitial: boolean
  attributionInitial: boolean
  onChange: (next: { distill: boolean; attribution: boolean }) => void
}): React.JSX.Element {
  const [distill, setDistill] = useState(distillInitial)
  const [attribution, setAttribution] = useState(attributionInitial)
  return (
    <div className="flex flex-col gap-1.5">
      <Checkbox
        checked={distill}
        onChange={(next) => {
          setDistill(next)
          onChange({ distill: next, attribution })
        }}
        label="Start distillation"
        aria-label="Start distillation"
      />
      <Checkbox
        checked={attribution}
        onChange={(next) => {
          setAttribution(next)
          onChange({ distill, attribution: next })
        }}
        label="Attribute skills and references"
        aria-label="Attribute skills and references"
      />
    </div>
  )
}

export function CaseAnchor({
  slug,
  label,
  labelTitle,
  status,
  resolution,
  archivedAt,
  onStatusChanged,
  onHome,
  onDistillRuns
}: {
  slug: string
  /** What the anchor DRAWS — `caseLabel(activeCase)`, i.e. the live ticket key when there is
   *  one. Separate from `slug` because a ticket that moves project gets a new key while the
   *  slug (the case directory, every evidence row, every session) stays where it was; before
   *  this the header went on showing the dead key forever. Defaults to `slug` for callers with
   *  no record to hand (the anchor's own tests, and any surface that only has a slug). */
  label?: string
  /** Tooltip naming the slug the label stands in for; absent when they are the same string. */
  labelTitle?: string
  status: CaseStatus
  resolution: CaseResolution | null
  /** `CaseRecord.archivedAt` — non-null once the case's evidence, artifacts and transcripts
   *  live in a bundle instead of on disk. It decides which of Archive/Restore this menu offers,
   *  and whether deleting the case has an archive to ask about at all. Kept fresh by App.tsx's
   *  `cases:changed` subscription, so a case archived in ANOTHER window stops offering Archive
   *  here too. */
  archivedAt: string | null
  /** The status moved in the DB; the owner of the `cases` array must refetch so `status` and
   *  `resolution` above stop being stale. */
  onStatusChanged: () => void
  onHome: () => void
  /** Dev-only Distillation runs view opener, forwarded from TopBar. Its PRESENCE is the gate for
   *  both developer rows below ("Distillation details…" and "Dry run (compare)…") — decided in
   *  App.tsx from `payload.devTools`, not read here, since this component's own test suite does
   *  not mock `window.argus.settings`. */
  onDistillRuns?: (slug: string) => void
}): React.JSX.Element {
  const tracked = useDistillJob(slug)
  const [override, setOverride] = useState<DistillJobRow | null>(null)
  const [pending, setPending] = useState(false)
  // Archive/restore get their OWN busy flag rather than sharing `pending` with the distill and
  // dry-run rows. Two reasons, and both are real defects the shared flag had:
  //  - the tooltip. `pending` is set by the distill row and the dry-run row, so during a
  //    distillation these rows rendered disabled under "An archive or restore is already
  //    running", which was simply false.
  //  - the guard. The render-adjust block below calls `setPending(false)` whenever the tracked
  //    distill job changes identity, so an unrelated `distill:changed` broadcast RE-ENABLED the
  //    Archive row mid-archive. This flag is owned by these two handlers alone and nothing
  //    else clears it.
  const [archiveBusy, setArchiveBusy] = useState<'archive' | 'restore' | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // adjust-state-during-render: any broadcast (tracked) supersedes the optimistic cancel/
  // redistill result — same idiom as DistillChip, whose adoption-over-swallowed-broadcast
  // comment explains why: DistillQueue.emit() swallows broadcast failures, so the row a
  // cancel()/redistill() call resolves with is the only guaranteed-correct source for THIS
  // click's own outcome. A broadcast for a newer job that lands before that response resolves
  // wins here ONLY because `cancelEpochRef` below is captured before the call and checked
  // before adopting it in the handler's `.then()` — the reset in this render-adjust block just
  // makes the newer job visible immediately, on this render, rather than leaving the row on the
  // outgoing job's state until the async response is guarded and discarded. Without the epoch
  // check (this block alone), a stale response landing after this reset re-adopts unconditionally
  // and clobbers the newer job's row with a `cancelled`/`queued` row for the OLD job id — see the
  // F1 regression test, and the identical hazard/idiom explained at length in DistillChip.
  const [prevTracked, setPrevTracked] = useState(tracked)
  if (tracked !== prevTracked) {
    setPrevTracked(tracked)
    setOverride(null)
    // Same idiom as DistillChip's `cancelling` reset in its identical block: without this, a
    // redistill()/cancel() promise that never settles (network hang, dropped IPC reply) leaves
    // `pending` stuck true forever — every click on this row is swallowed by the `if (pending)
    // return` guard above, even once a broadcast has moved `distillJob` on to a state that would
    // otherwise make the click meaningful again. See the N5 regression test.
    setPending(false)
  }
  // Bumped whenever `tracked` changes identity — see DistillChip's `cancelEpochRef` for the full
  // rationale (shared idiom). `react-hooks/refs` forbids writing a ref in the render body above,
  // hence the layout effect.
  const cancelEpochRef = useRef(0)
  useLayoutEffect(() => {
    cancelEpochRef.current += 1
  }, [tracked])
  const distillJob = override ?? tracked

  async function applyStatus(
    next: CaseStatus,
    res: CaseResolution | null,
    distill = true,
    attribution?: boolean
  ): Promise<void> {
    if (attribution === undefined) await window.argus.cases.setStatus(slug, next, res, distill)
    else await window.argus.cases.setStatus(slug, next, res, distill, attribution)
    onStatusChanged()
  }

  async function confirmClose(res: CaseResolution): Promise<void> {
    let defaultDistill = true
    try {
      defaultDistill = await window.argus.distill.needsRun(slug)
    } catch (err) {
      console.error('[distill] needsRun failed', err)
      defaultDistill = true
    }
    const defaultAttribution = settingsStore.get()?.settings.distill.attribution.default ?? true
    let choice = { distill: defaultDistill, attribution: defaultAttribution }
    const ok = await confirm({
      title: `Close case as ${res}?`,
      message: (
        <CloseOptIns
          distillInitial={defaultDistill}
          attributionInitial={defaultAttribution}
          onChange={(next) => (choice = next)}
        />
      )
    })
    if (!ok) return
    await applyStatus('closed', res, choice.distill, choice.attribution)
  }

  async function exportBundle(includeTranscripts: boolean): Promise<void> {
    const r = await window.argus.bundle.export(slug, includeTranscripts)
    if (!r) return // save dialog canceled
    if (r.ok) notice(`exported ${r.fileCount} files`)
    else notice(r.error, 'danger')
  }

  /**
   * Archiving is REFUSED — not queued, not forced — while the case still has an agent turn, a
   * routine run or an external app window live in it, and the main process answers with a
   * sentence naming exactly what to finish (caseLiveWork.ts). That sentence is the one error on
   * this menu the user can actually act on, so it goes to the notice slot beside the mode
   * switch, the same place a failed export reports. Swallowing it would leave a menu row that
   * silently does nothing.
   */
  async function archiveCase(): Promise<void> {
    const ok = await confirm({
      title: `Archive ${slug}?`,
      // Deliberately not "frees space in the database": archiving frees the case's FILES, which
      // is the bulk of it. The SQLite file itself does not shrink (its incremental vacuum is a
      // no-op on an ordinary installation), and promising otherwise would be a measurable lie.
      message:
        'Evidence, artifacts and transcripts move to a zip in your archive folder, freeing ' +
        'their disk space. Findings, RCA and the case summary stay — the case keeps helping ' +
        'future cases. Repository checkouts made for this case are removed too, except any ' +
        'that hold uncommitted work. You can restore it any time.',
      confirmLabel: 'Archive'
    })
    if (!ok) return
    setArchiveBusy('archive')
    try {
      const res = await window.argus.cases.archive(slug)
      // A checkout that holds work is never archived away. Say which, or it is a leak the user
      // only finds by looking at their disk.
      if (res.worktreesKept.length > 0) {
        notice(
          `Archived. Kept ${res.worktreesKept
            .map((k) => `${k.name} (${describeWorktreeState(k.state)})`)
            .join(', ')}. See Settings → General → Repository checkouts.`
        )
      }
    } catch (err) {
      notice((err as Error).message, 'danger')
    } finally {
      setArchiveBusy(null)
    }
  }

  async function restoreCase(): Promise<void> {
    setArchiveBusy('restore')
    try {
      await window.argus.cases.restore(slug)
    } catch (err) {
      notice((err as Error).message, 'danger')
    } finally {
      setArchiveBusy(null)
    }
  }

  const statusItems = [
    ...CASE_RESOLUTIONS.map((r) => ({
      label: r,
      // The dialog's checkbox only ever does anything on an actual open→closed transition —
      // `setCaseStatus`'s `closingNow` guard (caseService.ts) never fires the distill hook on a
      // closed→closed re-resolve, so showing the checkbox there would be a false affordance.
      // Re-resolving an already-closed case keeps the pre-branch direct-apply behavior instead.
      onSelect: () => void (status === 'closed' ? applyStatus('closed', r) : confirmClose(r))
    })),
    ...(status === 'closed'
      ? [{ label: 'Reopen', onSelect: () => void applyStatus('open', null) }]
      : [])
  ]

  // The "Close as…" row doubles as the status readout: a closed case shows its resolution.
  const closeAsLabel =
    status === 'closed' ? (resolution ? `Closed · ${resolution}` : 'Closed') : 'Close as…'

  return (
    <>
      <div className="flex shrink-0 items-center">
        <MenuButton
          // `text-signal` below, not `text-defect` (user-directed, 2026-08-01): a case id is an
          // identifier, and the dashboard has always drawn it in signal blue (`CaseCard`'s slug).
          // The header drawing the SAME id in amber made one thing look like two, and spent the
          // attention colour on a label that is never a problem.
          label={label ?? slug}
          aria-label={`Case actions · ${label ?? slug}`}
          title={labelTitle}
          align="left"
          nocaret
          // `!` markers, not plain classes: an appended utility of equal specificity loses to
          // Btn's own base string on source order alone (h-7/px-3/text-xs), so a bare `h-[30px]`
          // here would be silently inert. The transparent resting border and the hover fill come
          // from MenuButton's default `ghost` variant; only the hover hairline is added.
          triggerClassName="h-[30px]! px-2.5! font-mono text-sm! text-signal! hover:border-hair!"
          items={[
            {
              label: closeAsLabel,
              title:
                status === 'closed'
                  ? 'Change the resolution, or reopen the case'
                  : 'Resolve the case — marks it closed with a reason',
              children: statusItems
            },
            {
              label: 'Export',
              children: [
                { label: 'Export case…', onSelect: () => void exportBundle(true) },
                { label: 'Export without transcripts…', onSelect: () => void exportBundle(false) }
              ]
            },
            {
              // No status guard: distilling an open case is allowed on purpose (user-directed,
              // 2026-08-03). Output stages as inert proposals a human accepts, so an early run
              // cannot reach the knowledge corpus on its own. While a job is in flight this same
              // row is the way to stop it — one row, one subject.
              label: distillMenuLabel(distillJob),
              onSelect: () => {
                // Guards the same double-click hazard DistillChip's `retrying`/`cancelling`
                // guard against a stale response, but here the guard also must cover a plain
                // double-click before the FIRST response ever lands: with no broadcast yet and
                // no optimistic row adopted yet, a second click before `pending` existed would
                // still read the old `distillJob` and issue a second `redistill()`, enqueuing
                // two jobs — the same "two jobs for one case" hazard reconcileAndEnqueue exists
                // to prevent on the close path.
                if (pending) return
                setPending(true)
                const inFlight = isDistillInFlight(distillJob)
                const epoch = cancelEpochRef.current
                const p = inFlight
                  ? window.argus.distill.cancel(distillJob!.id)
                  : window.argus.distill.redistill(slug)
                void p
                  .then((row) => {
                    if (cancelEpochRef.current === epoch) setOverride(row)
                  })
                  .catch(() => undefined)
                  .finally(() => setPending(false))
              }
            },
            ...(onDistillRuns
              ? [
                  {
                    // Dev-only (presence of the opener IS the gate, decided in App from
                    // payload.devTools). A noun beside the verb above: opens the cross-case runs
                    // view filtered to this case with its newest run selected.
                    label: 'Distillation details…',
                    onSelect: () => onDistillRuns(slug)
                  },
                  {
                    // Non-destructive to the KNOWLEDGE CORPUS by construction: the pipeline runs,
                    // staging does not, and `ignorePriorProposals` keeps this case's own prior
                    // proposals out of the input so the veto does not drop every candidate as
                    // `duplicate` before v3 is exercised. It is NOT non-destructive to an
                    // in-flight job, though: `enqueueDryRun` takes the same one-job-per-case slot
                    // as a real distill and calls the same `cancelOtherInFlight` enqueue() does —
                    // with no guard here, clicking this row while a REAL distillation is running
                    // would silently cancel it (losing real agent time/spend) from a row
                    // explicitly framed as the safe one. Disabled while anything is in flight (dry
                    // run included — a second dry run only replaces the first, still not something
                    // to do silently) rather than confirmed: this row's whole premise is "nothing
                    // to lose by clicking it", and a confirm dialog would only be needed for a
                    // genuinely destructive action.
                    label: 'Dry run (compare)…',
                    disabled: isDistillInFlight(distillJob),
                    title: isDistillInFlight(distillJob)
                      ? 'A distillation is already running for this case'
                      : undefined,
                    onSelect: () => {
                      if (pending || isDistillInFlight(distillJob)) return
                      setPending(true)
                      void window.argus.distill
                        .dryRun(slug, true)
                        .catch(() => undefined)
                        .finally(() => setPending(false))
                    }
                  }
                ]
              : []),
            ...(archivedAt
              ? [
                  {
                    // `disabled`/`title` as well as the guard, matching the Dry run row above:
                    // the guard alone left a row that looked live and silently did nothing.
                    label: 'Restore from archive',
                    disabled: archiveBusy !== null,
                    // Names what is ACTUALLY running. The tooltip used to read off `pending`,
                    // which the distill and dry-run rows also set, so a distillation in flight
                    // asserted an archive was running.
                    title: archiveBusy ? BUSY_TITLE[archiveBusy] : undefined,
                    onSelect: () => {
                      if (archiveBusy) return
                      void restoreCase()
                    }
                  }
                ]
              : [
                  {
                    label: 'Archive case…',
                    disabled: archiveBusy !== null,
                    title: archiveBusy ? BUSY_TITLE[archiveBusy] : undefined,
                    onSelect: () => {
                      if (archiveBusy) return
                      void archiveCase()
                    }
                  }
                ]),
            {
              // Not "Close case": that read as the lifecycle action and the case stayed open
              // (user report 2026-10-22). This row only closes the tab; `Close as…` above is the
              // one row that resolves the case.
              label: 'Close tab',
              title: 'Closes this tab and returns to all cases — the case stays open',
              onSelect: () => {
                uiStore.closeTab(slug)
                onHome()
              }
            },
            {
              // The only delete affordance for the case you are LOOKING at — the dashboard
              // card's hover trash icon still owns deleting a case from the list. Both open the
              // SAME `DeleteCaseDialog`.
              //
              // It used to own a confirm of its own — a `choose()` prompt — and that made the
              // app's highest-blast-radius action its least-guarded one: a menu item one row
              // under the benign `Close tab`, then a single button, with no type-the-slug step,
              // and it was the only surface offering "delete the bundle too". The dialog asks the
              // archive question just as well (it takes `archivedAt`) and names the bundle's size
              // while doing it, so nothing is lost by deferring to it — and the two delete
              // surfaces stop having different amounts of friction.
              //
              // `danger` tone, like every other destructive row in the app (see
              // ConnectorsSettings' Remove): this is the app's highest-blast-radius menu item
              // and it sat in the same default ink as `Export`, one row under the benign
              // `Close tab`.
              label: 'Delete case…',
              tone: 'danger',
              onSelect: () => setDeleteOpen(true)
            }
          ]}
        />
      </div>
      {deleteOpen && (
        <DeleteCaseDialog
          slug={slug}
          // Same prop the dashboard passes: without it an archived case gets the never-archived
          // copy and no way to remove its bundle.
          archivedAt={archivedAt}
          onCancel={() => setDeleteOpen(false)}
          onDeleted={() => {
            // Only ever reached on a delete that actually succeeded — the dialog keeps a REFUSED
            // delete (a case mid-archive) on screen with the main process's sentence inline,
            // rather than navigating home as if it had worked.
            setDeleteOpen(false)
            uiStore.closeTab(slug)
            onHome()
          }}
        />
      )}
    </>
  )
}
