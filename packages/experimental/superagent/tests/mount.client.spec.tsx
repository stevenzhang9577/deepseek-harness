// @vitest-environment jsdom
import { fireEvent, getByRole } from '@testing-library/dom'
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { LocalView } from '../src/local/contracts.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Entry = {
  options: {
    name: string
    id?: string
    key?: string
    order?: number
    locale?: string
    label?: () => string
    inject?: () => Record<string, unknown>
  }
  component: ComponentType<Record<string, unknown>>
}
const t = ((key: keyof typeof zh) => zh[key] ?? key) as never
const messages = { offline: 'offline', notRunning: 'not running', serverError: (status: number) => `server ${status}`,
  requestFailed: (status: number) => `request ${status}`, setup: () => 'setup', user: ({ code }: { code: string }) => `user ${code}` }
const readOnly = { status: 'unavailable', writable: false }
function fixture(listed: string[]) {
  const entries: Entry[] = []
  const dictionaries: Record<string, unknown> = {}
  const ctx = {
    slots: {
      inject: (_name: string, register: () => (() => void) | Iterable<unknown>) => {
        const effects = register()
        if (typeof effects === 'object') Array.from(effects)
      },
      register: (options: Entry['options'], component: Entry['component']) => { entries.push({ options, component }); return () => {} },
    },
    locale: { register: (ns: string, value: unknown) => { dictionaries[ns] = value; return () => {} }, bind: () => t },
    effect: (effect: () => unknown) => { effect() },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: Object.fromEntries(listed.map(id => [id, {}])) }) }, refresh: vi.fn(async () => {}) },
    uiWorkspace: { openSession: vi.fn() },
    layout: { selectPanel: vi.fn() },
    contextMenus: { register: vi.fn(() => () => {}) },
    configForms: { get: () => ({ getSnapshot: () => readOnly, subscribe: () => () => {}, mutate: async () => false }) },
  }
  apply(ctx as never)
  const entry = (name: string) => entries.find(item => item.options.name === name)!
  return { ctx, entries, dictionaries, main: entry('main'), nav: entry('sidebar.panellist') }
}
async function render(entry: Entry, props: Record<string, unknown>) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const injected = entry.options.inject?.()
  await act(async () => { root.render(<entry.component {...props} {...injected} useDeployment={() => readOnly}
    useAnalysisTarget={() => ({ revision: 0 })} useHistoryCatalog={() => ({ ids: [], byId: {}, phase: 'ready' })} />) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, dispose: () => { act(() => { root.unmount() }); container.remove() } }
}
const openMaster = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === zh.openMaster)!
  await act(async () => { button.click() })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const openAutomation = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === zh['analysis.automation'])!
  await act(async () => { button.click() })
}
const serve = (postMessage?: (request: RequestInit) => Promise<Response>, local?: Partial<LocalView>) => vi.stubGlobal('fetch', vi.fn(async (url: string, request?: RequestInit) => {
  const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
  if (path === 'local/board') return Response.json({ rows: [], days: null, catalog: 'ready', canShareCodex: false })
  if (path === 'local') return Response.json({ chatting: false, messages: [], tasks: [], approvals: [], controls: [], canShareCodex: false, ...local })
  if (path === 'local/message' && request?.method === 'POST' && postMessage) return postMessage(request)
  if (path === 'overview') return Response.json({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 }, flow: { triggers: 0, filtered: 0, judged: 0, accepted: 0, evaluating: 0 }, policyVersion: 'v' })
  if (path === 'state') return Response.json({ masterId: 'master', settings: SettingsSchema.parse({}), revisions: { policy: 0, eval: 0, executor: 0 }, sources: [], policy_version: 'v', health: {}, outgoing: [], load: { running: 0, queued: 0 },
    setup: { machine: { stateDir: '/srv/state', worktreeRoot: '/srv/state/worktrees', blockedCommands: [], promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }, problem: null, feishuProblem: null, accounts: null } })
  return Response.json({ error: 'unavailable' }, { status: 503 })
}))
afterEach(() => { vi.unstubAllGlobals() })

it('registers a localized main panel, sidebar entry and Plugin Manager row page, and no settings section', () => {
  const { entries, dictionaries, main, nav } = fixture([])
  expect(entries.map(entry => entry.options.name)).toEqual(['main', 'sidebar.panellist', 'plugins.row.config'])
  expect(entries[2]!.options).toMatchObject({ key: '@deepseek-ai/dsh-superagent#dsh-superagent', locale: 'dshSuperagent' })
  expect(Object.keys(dictionaries)).toEqual(['dshSuperagent'])
  expect(main.options).toMatchObject({ key: 'dsh-superagent', locale: 'dshSuperagent' })
  expect(nav.options).toMatchObject({ id: 'dsh-superagent', order: 5, locale: 'dshSuperagent' })
  expect(nav.options.label?.()).toBe('Superagent')
})

it('shows the management panel and navigates to the main Session inside Desktop', async () => {
  vi.stubGlobal('location', new URL('dsh-app://app/'))
  serve()
  const { ctx, entries, main, nav } = fixture(['master'])
  expect(entries.map(entry => entry.options.name)).toEqual(['main', 'sidebar.panellist', 'plugins.row.config'])
  expect(nav.options.id).toBe(main.options.key)
  const view = await render(main, { t })
  try {
    expect(getByRole(view.container, 'heading', { name: zh['board.title'] })).toBeTruthy()
    await openAutomation(view.container)
    expect(view.container.querySelector('[aria-selected="true"]')?.textContent).toBe(zh['tab.overview'])
    expect(view.container.querySelector('#dt-tab-settings')?.textContent).toBe(zh['tab.settings'])
    await openMaster(view.container)
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
  } finally {
    view.dispose()
  }
})

it('sends chat on Enter and leaves Shift+Enter and IME confirmation to the textarea', async () => {
  const pending = Promise.withResolvers<Response>()
  const postMessage = vi.fn((_request: RequestInit) => pending.promise)
  serve(postMessage)
  const view = await render(fixture([]).main, { t })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.chat'] }).click() })
    const composer = view.container.querySelector('textarea')!
    expect(getByRole(view.container, 'textbox', { description: zh['local.sendShortcuts'] })).toBe(composer)
    const pressEnter = (options: KeyboardEventInit = {}) => fireEvent.keyDown(composer, { key: 'Enter', ...options })
    await act(async () => { pressEnter() })
    const text = '第一行\n第二行'
    await act(async () => { fireEvent.input(composer, { target: { value: text } }) })
    expect(pressEnter({ shiftKey: true })).toBe(true)
    expect(pressEnter({ isComposing: true })).toBe(true)
    expect(pressEnter({ keyCode: 229 })).toBe(true)
    fireEvent.compositionStart(composer)
    expect(pressEnter()).toBe(true)
    fireEvent.compositionEnd(composer)
    expect(pressEnter()).toBe(true)
    vi.advanceTimersByTime(10)
    expect(pressEnter({ repeat: true })).toBe(false)
    expect(postMessage).not.toHaveBeenCalled()

    await act(async () => { expect(pressEnter()).toBe(false) })
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(postMessage.mock.calls[0]![0].body))).toEqual({ id: expect.any(String), text })
    await act(async () => { pressEnter() })
    expect(postMessage).toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve(Response.json({ accepted: true })) })
    expect(composer.value).toBe('')
  } finally {
    vi.useRealTimers()
    view.dispose()
  }
})

it('opens a listed Session through the workspace from the main panel', async () => {
  serve()
  const { ctx, main } = fixture(['master'])
  const view = await render(main, { t })
  await openAutomation(view.container)
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
  view.dispose()
})

it('preserves the second recipient’s draft when a pending message to the first is acknowledged', async () => {
  const pending = Promise.withResolvers<Response>()
  const id = '00b9194b-0de6-44d3-9e70-78035169ed12'
  serve(() => pending.promise, { tasks: [{ id, prompt: 'Read the report', cwd: '/project', status: 'running', supervisor: false, createdAt: 3,
    target: { kind: 'new', source: 'codex', cwd: '/project', access: 'read-only' } }],
  controls: [{ id, canSteer: true, canStop: true, shared: false }] })
  const view = await render(fixture([]).main, { t })
  try {
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.chat'] }).click() })
    const chat = getByRole(view.container, 'region', { name: zh['local.chat'] })
    const text = getByRole(chat, 'textbox') as HTMLTextAreaElement
    const recipient = getByRole(chat, 'combobox')
    await act(async () => { fireEvent.input(text, { target: { value: 'First instruction' } }) })
    await act(async () => { getByRole(chat, 'button', { name: zh['local.send'] }).click() })
    await act(async () => { fireEvent.change(recipient, { target: { value: id } }) })
    expect(text.value).toBe('')
    await act(async () => { fireEvent.input(text, { target: { value: 'First instruction' } }) })
    await act(async () => { pending.resolve(Response.json({ accepted: true })) })
    expect(text.value).toBe('First instruction')
    await act(async () => { fireEvent.change(recipient, { target: { value: '' } }) })
    expect(text.value).toBe('')
  } finally {
    view.dispose()
  }
})

it('reports a Session missing from the catalog in the interface language', async () => {
  serve()
  const { ctx, main } = fixture([])
  const view = await render(main, { t })
  await openAutomation(view.container)
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.sessionNotListed)
  view.dispose()
})

it('polls one request at a time, keeps the data while new dependencies load, and polls less while hidden', async () => {
  vi.useFakeTimers()
  const calls: { limit: number; done: (value: string[]) => void }[] = []
  let shown: { data?: string[]; limit: number } = { limit: 0 }
  let setLimit = (_limit: number) => {}
  function Harness() {
    const [limit, update] = useState(1)
    setLimit = update
    const { data } = usePoll(() => new Promise<string[]>((done) => { calls.push({ limit, done }) }), [limit], 1000)
    shown = { ...data ? { data } : {}, limit }
    return null
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => { root.render(<Harness />) })
  expect(calls).toHaveLength(1)
  // A slow response holds the next poll back instead of overlapping.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(1)
  await act(async () => { calls[0]!.done(['a']) })
  expect(shown.data).toEqual(['a'])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(calls).toHaveLength(2)
  await act(async () => { setLimit(2) })
  expect(shown).toEqual({ data: ['a'], limit: 2 })
  await act(async () => { calls[2]!.done(['a', 'b']) })
  expect(shown.data).toEqual(['a', 'b'])
  // A late response to the superseded request must not replace the newer result.
  await act(async () => { calls[1]!.done(['stale']) })
  expect(shown.data).toEqual(['a', 'b'])
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await act(async () => { calls[3]!.done(['a', 'b']) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(4)
  hidden.mockRestore()
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(calls).toHaveLength(5)
  act(() => { root.unmount() })
  vi.useRealTimers()
})

it('tells a dsh-superagent that does not answer from a record it does not have, and words each failure by what failed', async () => {
  const call = caller(() => messages)
  const failure = async (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer))
    const error = await call('GET tickets/:id', { id: 't1' }).then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ApiError)
    const { message, status, missing, details } = error as ApiError
    return { message, status, missing, unreachable: !!details.unreachable }
  }
  expect(await failure(async () => { throw new TypeError('Failed to fetch') })).toEqual({ message: 'offline', status: 0, missing: false,
    unreachable: true })
  // DSH's web server answers an empty 404 while dsh-superagent's routes are unregistered.
  expect(await failure(async () => new Response(null, { status: 404 }))).toEqual({ message: 'not running', status: 404, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response(null, { status: 502 }))).toEqual({ message: 'server 502', status: 502, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response('<html>Bad request</html>', { status: 400 }))).toEqual({ message: 'request 400',
    status: 400, missing: false, unreachable: false })
  expect(await failure(async () => Response.json({ error: 'Unknown ticket', code: 'unknownTicket' }, { status: 404 }))).toEqual({
    message: 'user unknownTicket', status: 404, missing: true, unreachable: false })
})

it('sends management requests under the DSH document base', async () => {
  const base = document.createElement('base')
  base.href = '/test/dsh/'
  document.head.append(base)
  const fetch = vi.fn(async () => Response.json({ paused: true }))
  vi.stubGlobal('fetch', fetch)
  try {
    const call = caller(() => messages)
    await expect(call('POST executor/pause', { body: { paused: true } })).resolves.toEqual({ paused: true })
    const url = new URL('orchestrator/api/executor/pause', base.href)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, {
      method: 'POST', body: '{"paused":true}', headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
    })
  } finally {
    base.remove()
  }
})
