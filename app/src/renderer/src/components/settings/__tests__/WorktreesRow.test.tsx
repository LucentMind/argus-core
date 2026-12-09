// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { WorktreesRow } from '../WorktreesRow'
import { confirm } from '../../../lib/confirmStore'
import { __resetEscapeLayersForTest } from '../../../lib/escapeLayer'
import type { WorktreeListItem } from '../../../../../shared/worktrees'

vi.mock('../../../lib/confirmStore', () => ({
  confirm: vi.fn(() => Promise.resolve(true)),
  alert: vi.fn(() => Promise.resolve())
}))

const MB = 1024 * 1024
const ITEMS: WorktreeListItem[] = [
  { name: 'widget-NAV-1', caseSlugs: ['NAV-1'], state: 'clean', busy: false },
  { name: 'widget-NAV-2-pr3', caseSlugs: [], state: 'dirty', busy: false },
  { name: 'widget-NAV-3', caseSlugs: ['NAV-3'], state: 'clean', busy: true }
]

let listMock: ReturnType<typeof vi.fn>
let removeMock: ReturnType<typeof vi.fn>
let revealMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.mocked(confirm).mockReset().mockResolvedValue(true)
  listMock = vi.fn(async () => ITEMS)
  removeMock = vi.fn(async () => ({ result: 'removed' }))
  revealMock = vi.fn(async () => undefined)
  window.argus = {
    worktrees: {
      list: listMock,
      size: vi.fn(async (name: string) => (name === 'widget-NAV-1' ? 10 * MB : 20 * MB)),
      remove: removeMock,
      reveal: revealMock
    }
  } as never
})

afterEach(() => __resetEscapeLayersForTest())

async function openList(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('button', { name: 'Manage' }))
  return screen.findByRole('dialog', { name: 'Repository checkouts' })
}

describe('WorktreesRow', () => {
  it('summarises the count, the total once every row is sized, and what needs attention', async () => {
    render(<WorktreesRow />)
    expect(await screen.findByText(/3 checkouts, 50\.0 MB, 1 needs attention/)).toBeInTheDocument()
  })

  it('states no total until every row has been sized', async () => {
    const size = vi.fn((name: string) =>
      name === 'widget-NAV-1' ? Promise.resolve(10 * MB) : new Promise<number>(() => {})
    )
    ;(window.argus.worktrees as unknown as { size: unknown }).size = size
    render(<WorktreesRow />)
    await waitFor(() => expect(size).toHaveBeenCalledTimes(2))
    expect(screen.getByText(/3 checkouts, 1 needs attention/)).toBeInTheDocument()
  })

  it('the attention chip agrees in number with what it counts', async () => {
    render(<WorktreesRow />)
    expect(await screen.findByText('1 needs attention')).toBeInTheDocument()
  })

  it('the attention chip says "need" for more than one', async () => {
    listMock.mockResolvedValue([
      ...ITEMS,
      { name: 'widget-NAV-4', caseSlugs: ['NAV-4'], state: 'local-commits', busy: false }
    ])
    render(<WorktreesRow />)
    expect(await screen.findByText('2 need attention')).toBeInTheDocument()
  })

  it('a size that could not be read shows a dash, and the total of the rest still appears', async () => {
    ;(window.argus.worktrees as unknown as { size: unknown }).size = vi.fn(async (name: string) => {
      if (name === 'widget-NAV-1') return 10 * MB
      if (name === 'widget-NAV-2-pr3') return null
      throw new Error('walk failed')
    })
    render(<WorktreesRow />)
    expect(await screen.findByText(/3 checkouts, 10\.0 MB, 1 needs attention/)).toBeInTheDocument()

    const dialog = await openList()
    const row = (name: string): HTMLElement =>
      within(dialog).getByText(name).closest('tr') as HTMLElement
    expect(row('widget-NAV-1')).toHaveTextContent('10.0 MB')
    expect(row('widget-NAV-2-pr3')).toHaveTextContent('—')
    expect(row('widget-NAV-3')).toHaveTextContent('—')
    expect(row('widget-NAV-3')).not.toHaveTextContent('…')
  })

  it('says None and disables Manage when there is nothing to manage', async () => {
    listMock.mockResolvedValue([])
    render(<WorktreesRow />)
    expect(await screen.findByText(/None/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manage' })).toBeDisabled()
  })

  it('lists each checkout with its case, or "no case" for an orphan, and its state', async () => {
    render(<WorktreesRow />)
    const dialog = await openList()
    const orphan = within(dialog).getByText('widget-NAV-2-pr3').closest('tr')!
    expect(orphan).toHaveTextContent('no case')
    expect(orphan).toHaveTextContent('uncommitted changes')
    expect(orphan).toHaveTextContent('20.0 MB')
    const owned = within(dialog).getByText('widget-NAV-1').closest('tr')!
    expect(owned).toHaveTextContent('NAV-1')
    expect(owned).toHaveTextContent('clean')
  })

  it('removes a clean checkout without asking and without force', async () => {
    render(<WorktreesRow />)
    const dialog = await openList()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove widget-NAV-1' }))

    await waitFor(() => expect(removeMock).toHaveBeenCalledWith('widget-NAV-1', { force: false }))
    expect(confirm).not.toHaveBeenCalled()
    // The list is read again, so a checkout that left stops being shown.
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
  })

  it('asks before removing a checkout that holds work, then forces', async () => {
    render(<WorktreesRow />)
    const dialog = await openList()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove widget-NAV-2-pr3' }))

    await waitFor(() =>
      expect(removeMock).toHaveBeenCalledWith('widget-NAV-2-pr3', { force: true })
    )
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(confirm).mock.calls[0][0].message)).toContain('has uncommitted changes')
  })

  it('removes nothing when the confirm is declined', async () => {
    vi.mocked(confirm).mockResolvedValue(false)
    render(<WorktreesRow />)
    const dialog = await openList()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove widget-NAV-2-pr3' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(removeMock).not.toHaveBeenCalled()
  })

  it('shows a checkout in use as such and will not remove it', async () => {
    render(<WorktreesRow />)
    const dialog = await openList()
    expect(within(dialog).getByText('widget-NAV-3').closest('tr')).toHaveTextContent('in use')
    expect(within(dialog).getByRole('button', { name: 'Remove widget-NAV-3' })).toBeDisabled()
  })

  it('says so when a checkout would not leave', async () => {
    removeMock.mockResolvedValue({ result: 'failed', error: 'EPERM' })
    render(<WorktreesRow />)
    const dialog = await openList()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove widget-NAV-1' }))
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'widget-NAV-1 was not removed: it is held open by another program.'
    )
  })

  it('opens a checkout in the file manager by name', async () => {
    render(<WorktreesRow />)
    const dialog = await openList()
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Open widget-NAV-1 in the file manager' })
    )
    expect(revealMock).toHaveBeenCalledWith('widget-NAV-1')
  })
})
