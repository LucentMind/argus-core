import { useEffect, useState } from 'react'
import { FolderOpen, Trash2 } from 'lucide-react'
import { Btn, Chip, IconBtn } from '../ui'
import { ModalShell } from '../ModalShell'
import { SettingRow } from './settingsLayout'
import { confirm } from '../../lib/confirmStore'
import { formatMb } from '../../lib/evidenceDisplay'
import {
  describeWorktreeState,
  keptStateOf,
  type WorktreeListItem
} from '../../../../shared/worktrees'

const STATE_LABEL: Record<WorktreeListItem['state'], string> = {
  clean: 'clean',
  dirty: 'uncommitted changes',
  'local-commits': 'unpushed commits',
  unknown: 'could not be checked'
}

/** A row's size: a number, "—" once it settled without one, "…" while it is still measured. */
function sizeCell(size: number | null | undefined): string {
  if (typeof size === 'number') return formatMb(size)
  return size === null ? '—' : '…'
}

/**
 * Settings → General → "Repository checkouts".
 *
 * Every trigger that removes a checkout KEEPS one that holds work, and a kept checkout needs a
 * place where the user can find it and end it. Without this list, a checkout with uncommitted
 * changes whose case is gone is a leak with better manners.
 *
 * Sizes are a full directory walk each, so they are asked for one row at a time AFTER the list
 * is on screen. The summary only states a total once every row has answered.
 */
export function WorktreesRow(): React.JSX.Element {
  const [items, setItems] = useState<WorktreeListItem[] | null>(null)
  const [sizes, setSizes] = useState<Record<string, number | null>>({})
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  /** Bumped to re-read the list after a removal. */
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    let live = true
    void (async () => {
      let list: WorktreeListItem[] = []
      try {
        list = await window.argus.worktrees.list()
      } catch {
        // An unreadable list reads as "none" rather than as a broken settings page.
      }
      if (!live) return
      setItems(list)
      for (const it of list) {
        let n: number | null = null
        try {
          n = await window.argus.worktrees.size(it.name)
        } catch {
          // Leave this row's size blank.
        }
        if (!live) return
        setSizes((s) => ({ ...s, [it.name]: n }))
      }
    })()
    return () => {
      live = false
    }
  }, [generation])

  const count = items?.length ?? 0
  const attention = (items ?? []).filter((i) => i.state !== 'clean').length
  const attentionText = `${attention} ${attention === 1 ? 'needs' : 'need'} attention`
  // A row is settled once its size call answered, with a number or with null (unreadable).
  // `undefined` is the only "still measuring".
  const allSettled = items !== null && items.every((i) => sizes[i.name] !== undefined)
  // The total of the rows that have a number: an unreadable size must not hide the rest.
  const total = (items ?? []).reduce((sum, i) => sum + (sizes[i.name] ?? 0), 0)
  const summary =
    items === null
      ? 'Checking…'
      : count === 0
        ? 'None'
        : [
            `${count} ${count === 1 ? 'checkout' : 'checkouts'}`,
            ...(allSettled ? [formatMb(total)] : []),
            ...(attention > 0 ? [attentionText] : [])
          ].join(', ')

  async function remove(item: WorktreeListItem): Promise<void> {
    setMessage(null)
    const risky = item.state !== 'clean'
    if (risky) {
      const ok = await confirm({
        title: `Remove ${item.name}?`,
        message: `This checkout ${describeWorktreeState(item.state)}. Removing it discards that.`,
        confirmLabel: 'Remove checkout',
        danger: true
      })
      if (!ok) return
    }
    let still: ReturnType<typeof keptStateOf>
    try {
      still = keptStateOf(await window.argus.worktrees.remove(item.name, { force: risky }))
    } catch (err) {
      setMessage(`${item.name} could not be removed: ${(err as Error).message}`)
      return
    }
    if (still) setMessage(`${item.name} was not removed: it ${describeWorktreeState(still)}.`)
    setGeneration((g) => g + 1)
  }

  return (
    <>
      <SettingRow
        label="Repository checkouts"
        description={`Working copies Argus made for cases, under worktrees in the data root. ${summary}`}
        badge={attention > 0 ? <Chip tone="neutral">{attentionText}</Chip> : undefined}
      >
        <Btn disabled={count === 0} onClick={() => setOpen(true)}>
          Manage
        </Btn>
      </SettingRow>
      {open && (
        <ModalShell
          title="Repository checkouts"
          ariaLabel="Repository checkouts"
          onClose={() => setOpen(false)}
          className="max-h-[70vh] w-[44rem]"
        >
          <div className="flex flex-col gap-2 overflow-auto p-4">
            {message && (
              <p role="status" className="text-xs text-danger">
                {message}
              </p>
            )}
            {count === 0 && <p className="text-xs text-mute">No checkouts.</p>}
            <table className="w-full text-left text-xs">
              <thead className="text-mute">
                <tr>
                  <th className="py-1 font-normal">Checkout</th>
                  <th className="py-1 font-normal">Case</th>
                  <th className="py-1 font-normal">State</th>
                  <th className="py-1 text-right font-normal">Size</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(items ?? []).map((item) => (
                  <tr key={item.name} className="border-t border-hair">
                    <td className="py-1.5 font-mono text-ink">{item.name}</td>
                    <td className="py-1.5 text-dim">
                      {item.caseSlugs.length > 0 ? item.caseSlugs.join(', ') : 'no case'}
                    </td>
                    <td className={`py-1.5 ${item.state === 'clean' ? 'text-dim' : 'text-danger'}`}>
                      {item.busy ? 'in use' : STATE_LABEL[item.state]}
                    </td>
                    <td className="py-1.5 text-right text-dim">{sizeCell(sizes[item.name])}</td>
                    <td className="py-1.5">
                      <span className="flex justify-end gap-1">
                        <IconBtn
                          size="sm"
                          aria-label={`Open ${item.name} in the file manager`}
                          title="Open folder"
                          onClick={() => void window.argus.worktrees.reveal(item.name)}
                        >
                          <FolderOpen size={13} />
                        </IconBtn>
                        <IconBtn
                          size="sm"
                          aria-label={`Remove ${item.name}`}
                          title={item.busy ? 'In use by work in progress' : 'Remove checkout'}
                          className="hover:text-danger"
                          disabled={item.busy}
                          onClick={() => void remove(item)}
                        >
                          <Trash2 size={13} />
                        </IconBtn>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ModalShell>
      )}
    </>
  )
}
