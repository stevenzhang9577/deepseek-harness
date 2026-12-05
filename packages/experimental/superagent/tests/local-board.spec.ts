import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { LocalBoard } from '../src/local/board.ts'
import type { BoardSession } from '../src/local/board-types.ts'
import type { LocalTask } from '../src/local/contracts.ts'

const old = Date.UTC(2022, 1, 1)
const session = (status: BoardSession['state'] = 'recent'): BoardSession => ({
  id: randomUUID(), source: 'codex', title: 'Example', project: '/project', updatedAt: old, state: status, archived: false,
})
const receipt = (native: BoardSession, status: LocalTask['status']): LocalTask => ({
  id: randomUUID(), createdAt: old, status, session: native, target: { kind: 'resume', source: 'codex', id: native.id, access: 'read-only' },
  cwd: '/project', supervisor: false, prompt: 'Inspect the result',
})
function setup() {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-board-test-'))
  const store = new Store(join(folder, 'state.sqlite'))
  const list = vi.fn<() => Promise<readonly BoardSession[]>>()
  const open = () => new LocalBoard(store, { codex: list }, new AbortController().signal, false)
  onTestFinished(() => { store.close(); rmSync(folder, { recursive: true, force: true }) })
  return { list, store, open }
}
const rows = (board: LocalBoard) => board.view(new Set(), []).rows

it('files idle receipts only after reading the Codex directory and retains restoration across reloads', async () => {
  const { store, list, open } = setup()
  const idle = session(), active = session('running'), waiting = session('waiting'), saved = session(), protectedSession = session()
  for (const native of [idle, active, waiting, saved]) {
    const task = receipt(native, 'completed')
    store.set(KV.local.task(task.id), task)
  }
  store.set(KV.legacyKeep(protectedSession.id), { keep: true })
  const key = (item: BoardSession) => `codex:${item.id}`
  store.set(KV.local.placement(key(saved)), { later: true })
  list.mockResolvedValue([idle, active, waiting, saved, protectedSession])
  const board = open()
  board.setDays(5)
  expect(rows(board).some(row => row.group === 'archive')).toBe(false)
  await board.drain()
  const groups = () => Object.fromEntries(rows(board).map(row => [row.key, row.group]))
  expect(groups()).toMatchObject({ [key(idle)]: 'archive', [key(active)]: 'working', [key(waiting)]: 'attention',
    [key(saved)]: 'later', [key(protectedSession)]: 'recent' })
  board.setLater(key(idle), true)
  expect(groups()[key(idle)]).toBe('later')
  const reopened = open()
  rows(reopened)
  await reopened.drain()
  expect(rows(reopened).find(row => row.key === key(idle))?.group).toBe('later')
  board.setLater(key(idle), false)
  expect(groups()[key(idle)]).toBe('archive')
  expect(store.get(KV.local.placement(key(idle)))).toEqual({ archivedThrough: old })
  list.mockResolvedValue([{ ...idle, updatedAt: Date.now() }])
  const resumed = open()
  rows(resumed)
  await resumed.drain()
  expect(rows(resumed).find(row => row.key === key(idle))?.group).toBe('recent')
})

it('preserves exact drafts, older receipts, uncertain sends and the latest live reply on a resumed thread', async () => {
  const { store, list, open } = setup()
  const native = session()
  const previous = receipt(native, 'completed'), active = { ...receipt(native, 'running'), progress: [
    { kind: 'message' as const, at: old + 1, text: 'First answer' }], response: 'First answer\n\nWorking on a second answer',
  responseAt: old + 2, activityAt: old + 2 }
  const draft = receipt(native, 'draft'), ambiguous = { ...receipt(native, 'unknown'), forwardedTo: active.id }
  for (const task of [previous, active, draft, ambiguous]) store.set(KV.local.task(task.id), task)
  store.set(KV.local.recent, [])
  list.mockResolvedValue([native])
  const board = open()
  expect(rows(board)).toHaveLength(3)
  await board.drain()
  expect(board.view(new Set([active.id]), [active]).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: `codex:${native.id}`, taskId: active.id, group: 'attention',
      latest: { at: old + 2, kind: 'message', text: 'Working on a second answer' } }),
    expect.objectContaining({ key: `task:${draft.id}`, group: 'attention' }),
    expect.objectContaining({ key: `task:${ambiguous.id}`, group: 'attention' }),
  ]))
  board.setLater(`task:${draft.id}`, true)
  board.track({ ...draft, status: 'completed', activityAt: old + 20 })
  expect(rows(board).find(row => row.key === `codex:${native.id}`)).toMatchObject({ group: 'later', taskId: draft.id })
  expect(store.get(KV.local.placement(`task:${draft.id}`))).toBeUndefined()
})

it('labels legacy drafts from the current instructions and resumed sessions from their native names', async () => {
  const { store, list, open } = setup()
  const native = session()
  const draft = { ...receipt(native, 'draft'), title: 'Old task instructions. '.repeat(50), prompt: 'New goal\nFull instructions' }
  const completed = { ...receipt(native, 'completed'), prompt: 'A follow-up instruction' }
  for (const task of [draft, completed]) store.set(KV.local.task(task.id), task)
  list.mockResolvedValue([native])
  const board = open()
  rows(board)
  await board.drain()
  expect(rows(board)).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: `task:${draft.id}`, title: 'New goal' }),
    expect.objectContaining({ key: `codex:${native.id}`, title: native.title }),
  ]))
})

it('keeps a previously seen waiting session visible if refreshing the directory fails', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { list, open } = setup()
  const waiting = session('waiting')
  list.mockResolvedValueOnce([waiting]).mockRejectedValueOnce(new Error('Offline'))
  const board = open()
  board.setDays(1)
  rows(board)
  await board.drain()
  expect(rows(board)[0]?.group).toBe('attention')
  vi.advanceTimersByTime(16_000)
  rows(board)
  await board.drain()
  expect(board.view(new Set(), [])).toMatchObject({ catalog: 'unavailable', rows: [{ group: 'attention' }] })
})

it('shows both available directories when Antigravity is missing and retains its last successful listing on failure', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { store } = setup()
  const codex = session(), claude = { ...session(), source: 'claude' as const }, agy = { ...session(), source: 'agy' as const }
  const missing = new Error('Executable unavailable')
  const antigravity = vi.fn<() => Promise<BoardSession[]>>()
    .mockRejectedValueOnce(missing).mockResolvedValueOnce([agy]).mockRejectedValueOnce(missing)
  const board = new LocalBoard(store, {
    codex: async () => [codex], claude: async () => [claude], agy: antigravity,
  }, new AbortController().signal, false)
  for (const [count, unavailableSources] of [[2, ['agy']], [3, []], [3, ['agy']]] as const) {
    rows(board)
    await board.drain()
    const view = board.view(new Set(), [])
    expect(view).toMatchObject({ catalog: 'ready', unavailableSources })
    expect(view.rows).toHaveLength(count)
    expect(view.rows.map(row => row.source)).toEqual(expect.arrayContaining(count === 2 ? ['codex', 'claude'] : ['codex', 'claude', 'agy']))
    vi.advanceTimersByTime(16_000)
  }
})

it('shows a newly finished turn even if a directory refresh started while it was still running', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { list, open } = setup()
  const native = session('running'), board = open()
  const sample = Promise.withResolvers<readonly BoardSession[]>()
  list.mockReturnValueOnce(sample.promise)
  rows(board)
  vi.advanceTimersByTime(5)
  const task = { ...receipt(native, 'completed'), activityAt: Date.now(), response: 'Done' }
  board.track(task)
  sample.resolve([native])
  await board.drain()
  expect(rows(board)[0]).toMatchObject({ group: 'recent', status: 'completed', taskId: task.id })
  vi.advanceTimersByTime(16_000)
  list.mockResolvedValueOnce([{ ...native, state: 'waiting' }])
  rows(board)
  await board.drain()
  expect(rows(board)[0]).toMatchObject({ group: 'attention', status: 'waiting' })
})
