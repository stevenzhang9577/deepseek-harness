// @vitest-environment jsdom
import { fireEvent, getByRole, getByText, queryByRole } from '@testing-library/dom'
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'
import { boardQuerySchema, type BoardView } from '../src/local/board-types.ts'
import { BoardPages } from '../src/local/board.ts'
import type { LocalTask, LocalView } from '../src/local/contracts.ts'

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
    useWorkspaces={() => []} useAnalysisTarget={() => ({ revision: 0 })} useHistoryCatalog={() => ({ ids: [], byId: {}, phase: 'ready' })} />) })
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
const serve = ({ board, local, action }: {
  board?: Partial<BoardView>
  local?: Partial<LocalView>
  action?: (path: string, request: RequestInit) => Promise<Response>
} = {}) => vi.stubGlobal('fetch', vi.fn(async (url: string, request?: RequestInit) => {
  const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
  if (path === 'local/board') return Response.json(new BoardPages().read({
    rows: [], days: null, catalog: 'ready', canShareCodex: false, unavailableSources: [], ...board,
  }, boardQuerySchema.parse(JSON.parse(typeof request?.body === 'string' ? request.body : '{}'))))
  if (path.startsWith('local/board/tasks/')) return Response.json({ tasks: [], approvals: [], controls: [], canShareCodex: false, ...local })
  if (path === 'local') return Response.json({ chatting: false, messages: [], tasks: [], approvals: [], controls: [], canShareCodex: false, ...local })
  if (path.startsWith('local/') && request && request.method !== 'GET' && action) return action(path, request)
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
  serve({ action: (_path, request) => postMessage(request) })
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
    const imeConfirmation = { key: 'Enter', keyCode: 229 }
    expect(pressEnter(imeConfirmation)).toBe(true)
    fireEvent.compositionStart(composer)
    expect(pressEnter()).toBe(true)
    fireEvent.compositionEnd(composer)
    expect(pressEnter()).toBe(true)
    vi.advanceTimersByTime(10)
    expect(pressEnter({ repeat: true })).toBe(false)
    expect(postMessage).not.toHaveBeenCalled()

    await act(async () => { expect(pressEnter()).toBe(false) })
    expect(postMessage).toHaveBeenCalledTimes(1)
    const body = postMessage.mock.calls[0]![0].body
    if (typeof body !== 'string') throw new Error('Expected a JSON request body')
    const id: unknown = expect.any(String)
    expect(JSON.parse(body)).toEqual({ id, text })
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

it('reads the saved Codex switch, waits for a confirmed change before sending and preserves the ordinary draft review', async () => {
  const cwd = '/project'
  const draft: LocalTask = { id: '29cbfdb1-35b1-4cba-8801-84a89ded731e', status: 'draft', supervisor: true, prompt: 'Inspect the logs', createdAt: 1, cwd,
    target: { source: 'codex', kind: 'new', cwd, access: 'read-only' } }
  const local = { managedCodex: false, tasks: [draft] }
  const saved = Promise.withResolvers<Response>()
  const action = vi.fn(async (path: string, request: RequestInit) => {
    expect(path).toBe('local/codex/settings')
    expect(request.method).toBe('PUT')
    if (request.body === '{"enabled":false}') return Response.json({ local: 'nativeUnavailable' }, { status: 422 })
    const response = await saved.promise
    local.managedCodex = true
    return response
  })
  serve({ local, action })
  const view = await render(fixture([]).main, { t })
  try {
    const chatButton = getByRole(view.container, 'button', { name: zh['local.chat'] })
    await act(async () => { chatButton.click() })
    const findSwitch = (): HTMLButtonElement => getByRole(view.container, 'switch', {
      name: zh['local.managedCodex'], description: zh['local.managedCodexHint'],
    })
    expect(findSwitch().getAttribute('aria-checked')).toBe('false')
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.viewPrompt'] }).click() })
    expect(getByRole(document.body, 'dialog', { name: zh['local.viewPrompt'] })).toBeTruthy()
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    await act(async () => { fireEvent.input(getByRole(view.container, 'textbox'), { target: { value: 'Check the iOS build' } }) })
    const send = getByRole(view.container, 'button', { name: zh['local.send'] }) as HTMLButtonElement
    await act(async () => { findSwitch().click() })
    expect(findSwitch().disabled).toBe(true)
    expect(send.disabled).toBe(true)
    expect(findSwitch().getAttribute('aria-checked')).toBe('false')
    await act(async () => { saved.resolve(Response.json({ accepted: true })) })
    expect(findSwitch().getAttribute('aria-checked')).toBe('true')
    expect(send.disabled).toBe(false)
    await act(async () => { getByRole(view.container, 'button', { name: zh['board.home'] }).click() })
    await act(async () => { chatButton.click() })
    expect(findSwitch().getAttribute('aria-checked')).toBe('true')
    await act(async () => { findSwitch().click() })
    expect(document.body.textContent).toContain(zh['local.error.nativeUnavailable'])
    expect(findSwitch().getAttribute('aria-checked')).toBe('true')
    expect(action.mock.calls.map(([, request]) => request.body)).toEqual(['{"enabled":true}', '{"enabled":false}'])
  } finally { view.dispose() }
})

it('folds consecutive success notices, keeps failures visible and opens an exact Codex reference', async () => {
  const thread = '91415926-5358-4359-8979-323846264338'
  const tasks = Array.from({ length: 4 }, (_, index): LocalTask => ({
    id: `task-${index}`, status: index === 3 ? 'failed' : 'completed', supervisor: true, createdAt: 1,
    cwd: '/project', prompt: `Review ${index}`, target: { kind: 'new', source: 'codex', cwd: '/project', access: 'read-only' },
  }))
  const notices = tasks.map(task => ({ id: `notice-${task.id}`, role: 'assistant' as const, receiptId: task.id, text: `Result ${task.id}` }))
  const action = vi.fn(async () => Response.json({ accepted: true }))
  serve({ action, local: { tasks, messages: [...notices,
    { id: 'report', role: 'assistant', text: `[Review report](codex://threads/${thread})` }] } })
  const view = await render(fixture([]).main, { t })
  try {
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.chat'] }).click() })
    const log = getByRole(view.container, 'log')
    const folded = getByText(log, 'Result task-0').closest('details')
    expect(folded?.open).toBe(false)
    expect(getByText(log, 'Result task-1').closest('details')).toBe(folded)
    expect(getByText(log, 'Result task-2').closest('details')).toBeNull()
    expect(getByText(log, 'Result task-3').closest('details')).toBeNull()
    await act(async () => { getByRole(log, 'button', { name: 'Review report' }).click() })
    expect(action).toHaveBeenCalledExactlyOnceWith(`local/codex/${thread}/open`, expect.objectContaining({ method: 'POST' }))
  } finally { view.dispose() }
})

it('shows linked queued work, cancels by receipt and offers the exact link if Codex cannot open the completed thread', async () => {
  const cwd = '/projects/checkout', managed = { projectId: 'p1', projectName: 'iOS release' }
  const original = '91415926-5358-4359-8979-323846264338'
  const parent: LocalTask = { id: 'b6a705e3-bbbb-49f0-90b1-56f242f02ea6', status: 'completed', supervisor: true, createdAt: 1, cwd, managed,
    prompt: 'Check release notes', target: { source: 'codex', kind: 'new', cwd, access: 'read-only' },
    session: { source: 'codex', id: original, project: cwd, title: 'Release', updatedAt: 2 } }
  const child: LocalTask = { id: 'c3065661-2319-4365-aa1b-52bb08ba6a5f', status: 'queued', createdAt: 2, cwd, supervisor: true, prompt: 'Check localization',
    target: parent.target, managed: { ...managed, parentId: parent.id } }
  const local = { tasks: [parent, child], canOpenCodex: true, managedCodex: true, messages: [{ role: 'user' as const, id: 'message', text: 'Review the release', taskIds: [parent.id] }] }
  const action = vi.fn(async (path: string) => {
    if (path === `local/tasks/${child.id}/stop`) local.tasks = [parent, { ...child, status: 'stopped' }]
    if (path === `local/tasks/${parent.id}/open-codex`) return Response.json({ local: 'codexOpenFailed' }, { status: 409 })
    return Response.json({ accepted: true })
  })
  serve({ action, local })
  const writeText = vi.fn(async (_text: string) => {})
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }))
  const view = await render(fixture([]).main, { t })
  try {
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.chat'] }).click() })
    const tasks = getByRole(view.container, 'region', { name: zh['local.tasks'] })
    const linked = getByRole(view.container, 'list', { name: zh['local.linkedTasks'] })
    expect(linked.textContent).toContain(child.prompt)
    const group = getByRole(tasks, 'heading', { name: `${zh['local.group.working']} · 1` }).parentElement!
    expect(group.textContent).toContain(`${managed.projectName} · ${zh['local.readOnly']}`)
    expect(group.textContent).toContain(zh['local.status.queued'])
    expect(queryByRole(group, 'button', { name: zh['local.openCodex'] })).toBeNull()
    await act(async () => { getByRole(group, 'button', { name: zh['local.cancelQueued'] }).click() })
    expect(getByText(linked, zh['local.status.stopped'])).toBeTruthy()
    const card = getByText(tasks, parent.prompt).closest('li')!
    await act(async () => { getByText(card, zh['local.taskDetails']).click() })
    await vi.waitFor(() => { expect(getByRole(card, 'button', { name: zh['local.openCodex'] })).toBeTruthy() })
    await act(async () => { getByRole(card, 'button', { name: zh['local.openCodex'] }).click() })
    expect(action.mock.calls.map(([path]) => path)).toEqual([`local/tasks/${child.id}/stop`, `local/tasks/${parent.id}/open-codex`])
    expect(document.body.textContent).toContain(zh['local.error.codexOpenFailed'])
    const link = `codex://threads/${original}`
    expect(getByText(card, link)).toBeTruthy()
    await act(async () => { getByRole(card, 'button', { name: zh['local.copyCodexLink'] }).click() })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(link)
  } finally { view.dispose() }
})

it('shows the actual Codex project and queue state on the board and keeps an existing queued thread out of the resume composer', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const id = 'b6a705e3-bbbb-49f0-90b1-56f242f02ea6', cwd = '/projects/checkout'
  const session = { source: 'codex' as const, id: '91415926-5358-4359-8979-323846264338', project: cwd, title: 'Release', updatedAt: 1 }
  const managed = { projectId: 'p1', projectName: 'iOS release' }
  const task: LocalTask = { id, createdAt: 1, cwd, session, status: 'queued', supervisor: true, prompt: 'Review the release', managed,
    target: { source: 'codex', kind: 'resume', id: session.id, access: 'read-only' } }
  const action = vi.fn(async () => Response.json({ accepted: true }))
  serve({ local: { tasks: [task], canOpenCodex: false }, action, board: { rows: [{ key: `task:${id}`, taskId: id, source: 'codex',
    title: task.prompt, cwd, projectName: managed.projectName, at: 1, group: 'working', status: 'queued', later: false, session }] } })
  const view = await render(fixture([]).main, { t })
  try {
    expect(getByRole(view.container, 'button', { name: new RegExp(`${zh['local.status.queued']} · ${managed.projectName}`) })).toBeTruthy()
    const detail = getByRole(view.container, 'region', { name: task.prompt })
    expect(getByText(detail, managed.projectName)).toBeTruthy()
    expect(getByText(detail, zh['local.status.queued'])).toBeTruthy()
    expect(queryByRole(detail, 'button', { name: zh['board.resume'] })).toBeNull()
    expect(queryByRole(detail, 'button', { name: zh['local.openCodex'] })).toBeNull()
    await act(async () => { getByRole(detail, 'button', { name: zh['local.cancelQueued'] }).click() })
    expect(action).toHaveBeenCalledWith(`local/tasks/${id}/stop`, expect.objectContaining({ method: 'POST' }))
  } finally { view.dispose() }
})

it('identifies the project and task asking a question and returns the answer to that request', async () => {
  const cwd = '/projects/checkout', id = '697fd6ce-e950-46e0-b61f-f0f5e99715b0', requestId = 'bd50354b-940f-4b16-886a-e1fcc246d382'
  const task: LocalTask = { id, prompt: 'Prepare the release', createdAt: 1, status: 'running', supervisor: true, cwd,
    target: { kind: 'new', source: 'codex', cwd, access: 'read-only' }, managed: { projectId: 'p1', projectName: 'Release tooling' } }
  const action = vi.fn(async () => Response.json({ accepted: true }))
  serve({ local: { tasks: [task], questions: [{ id: requestId, taskId: id, questions: [{ id: 'branch', question: 'Which branch?' }] }] }, action })
  const view = await render(fixture([]).main, { t })
  try {
    await act(async () => { getByRole(view.container, 'button', { name: zh['local.chat'] }).click() })
    const tasks = getByRole(view.container, 'region', { name: zh['local.tasks'] })
    const group = getByRole(tasks, 'heading', { name: `${zh['local.group.attention']} · 1` }).parentElement!
    expect(getByText(group, zh['board.question'])).toBeTruthy()
    const input = getByRole(tasks, 'textbox', { name: 'Which branch?' }) as HTMLInputElement
    expect(input.form?.textContent).toContain('Release tooling · Prepare the release')
    await act(async () => { fireEvent.input(input, { target: { value: 'release/v2' } }) })
    await act(async () => { getByRole(tasks, 'button', { name: zh['board.answer'] }).click() })
    expect(action).toHaveBeenCalledExactlyOnceWith(`local/questions/${requestId}`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ replies: { branch: 'release/v2' } }),
    }))
  } finally { view.dispose() }
})

it('preserves the second recipient’s draft when a pending message to the first is acknowledged', async () => {
  const pending = Promise.withResolvers<Response>()
  const id = '00b9194b-0de6-44d3-9e70-78035169ed12'
  serve({ action: () => pending.promise, local: { tasks: [{ id, prompt: 'Read the report', cwd: '/project', status: 'running', supervisor: false, createdAt: 3,
    target: { kind: 'new', source: 'codex', cwd: '/project', access: 'read-only' } }],
  controls: [{ id, canSteer: true, canStop: true, shared: false }] } })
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

it('keeps an instruction and its retry ID with the same task across panel pages', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const id = 'cb9a2a09-32b1-4643-9180-8fea6ef3bb7b', cwd = '/projects/notes'
  const task: LocalTask = { id, prompt: 'Review notes', createdAt: 1, status: 'running', supervisor: true, cwd,
    target: { source: 'codex', kind: 'new', cwd, access: 'read-only' } }
  const pending = Promise.withResolvers<Response>()
  const requests: RequestInit[] = []
  serve({ local: { tasks: [task], controls: [{ id, canSteer: true, canStop: true, shared: false }] },
    board: { rows: [{ key: `task:${id}`, taskId: id, source: 'codex', title: task.prompt, cwd, at: 1,
      group: 'working', status: 'running', later: false }] },
    action: async (path, request) => {
      expect(path).toBe(`local/tasks/${id}/steer`)
      requests.push(request)
      return requests.length === 1 ? Response.error() : pending.promise
    } })
  const view = await render(fixture([]).main, { t })
  const click = (name: string) => act(async () => { getByRole(view.container, 'button', { name }).click() })
  const editor = () => getByRole<HTMLTextAreaElement>(view.container, 'textbox')
  const type = (value: string) => act(async () => { fireEvent.input(editor(), { target: { value } }) })
  try {
    await type('Check citations')
    await click(zh['board.steer'])
    await click(zh['local.chat'])
    expect(editor().value).toBe('')
    await type('Supervisor draft')
    await click(zh['local.direct'])
    expect(editor().value).toBe('Check citations')
    await click(zh['local.send'])
    expect(requests).toHaveLength(2)
    expect(requests[1]!.body).toBe(requests[0]!.body)
    await click(zh['board.home'])
    expect(getByRole(view.container, 'button', { name: zh['board.steer'] })).toHaveProperty('disabled', true)
    await type('A later instruction')
    await act(async () => { pending.resolve(Response.json({ accepted: true })) })
    expect(editor().value).toBe('A later instruction')
    await click(zh['local.chat'])
    expect(editor().value).toBe('Supervisor draft')
  } finally { view.dispose() }
})

it('searches current tasks across title, source, project and progress and clears an empty result', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  serve({ board: { rows: [
    { key: 'codex:1', source: 'codex', title: 'Café export', cwd: '/projects/notes', at: 1, group: 'recent', status: 'recent',
      later: false, latest: { kind: 'message', text: 'Checking references', at: 1 } },
    { key: 'claude:2', source: 'claude', title: 'Other task', cwd: '/private', at: 2, group: 'recent', status: 'recent', later: false },
  ] } })
  const view = await render(fixture([]).main, { t })
  try {
    const search = getByRole(view.container, 'searchbox')
    const type = (value: string) => act(async () => { fireEvent.input(search, { target: { value } }) })
    await type('ＣＡＦＥ notes Codex references')
    expect(getByRole(view.container, 'button', { name: /Café export/u })).toBeTruthy()
    expect(queryByRole(view.container, 'button', { name: /Other task/u })).toBeNull()
    await type('missing')
    expect(getByText(view.container, zh['board.noMatch'])).toBeTruthy()
    expect(queryByRole(view.container, 'heading', { name: 'Café export' })).toBeNull()
    await act(async () => { getByRole(view.container, 'button', { name: zh['board.clearFilters'] }).click() })
    expect(getByRole(view.container, 'button', { name: /Other task/u })).toBeTruthy()
  } finally { view.dispose() }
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
