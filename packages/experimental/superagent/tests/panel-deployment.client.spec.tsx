// @vitest-environment jsdom
// The Deployment settings and the Plugin Manager page.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { PluginConfig } from '../src/client/deployment.tsx'
import { expect, it, onTestFinished, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at, translator } from './fixtures/panel.client.tsx'
import { server, problemOf, fakeForm } from './fixtures/panel-server.client.ts'

usePanel()
it('saves this machine\'s settings in the Deployment settings through DSH\'s configuration form, without a restart', async () => {
  const { form: editable, mutations } = fakeForm()
  server.form = editable
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain('/srv/dsh-superagent')
  // Accounts are on the Source settings; the Plugin Manager page, where those are not at hand, shows them here.
  expect(text()).not.toContain('@agent-bot')
  for (const moved of ['仓库克隆', '工单 worktree 目录', '禁用的命令']) expect(text()).not.toContain(moved)
  expect(text()).toContain(zh.deploymentIntro)
  // A limit applies at once, so a draft of one says only that it is unsaved, even while Assignments run.
  await type(field('input', zh.deploymentContextTimeout), '20000')
  expect(document.querySelector('.dt-savebar')?.textContent).toBe(`${zh.draftKept}${zh.discard}${zh.save}`)
  await click(zh.save)
  expect(mutations).toEqual([{ revision: 1, ops: [{ op: 'set', path: ['admissionContextTimeoutMs'], value: 20000 }] }])
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.saved)
  expect(text()).not.toContain(zh.savedRestarting)
  expect(field('input', zh.deploymentContextTimeout).value).toBe('20000')
})

it('keeps a refused Deployment change as a draft, and shows the settings read-only without a writable form', async () => {
  const refusing = fakeForm(true, false)
  server.form = refusing.form
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field('input', zh.deploymentPromptMaxChars), '200000')
  await click(zh.save)
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.deploymentRefused)
  expect(field('input', zh.deploymentPromptMaxChars).value).toBe('200000')
  server.form = fakeForm(false).form
  await remount()
  expect(text()).toContain(zh.deploymentReadOnly)
  server.form = undefined
  await remount()
  expect(text()).toContain('这个 DSH 版本不提供配置表单')
  expect(field('input', zh.deploymentPromptMaxChars)).toMatchObject({ disabled: true, value: '100000' })
  expect(all('button').some(button => button.textContent === '保存')).toBe(false)
})

it('merges a Deployment draft into the values another page saved meanwhile, and writes only what it changed', async () => {
  const { form: shared, mutations } = fakeForm()
  server.form = shared
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field('input', zh.deploymentContextPages), '20')
  // The Plugin Manager page saves another field of the same entry meanwhile.
  await act(async () => { await shared.mutate([{ op: 'set', path: ['promptMaxChars'], value: 50000 }], 1) })
  expect(text()).toContain('设置已在别处修改，你的修改已合并到最新版本')
  expect(field('input', zh.deploymentPromptMaxChars).value).toBe('50000')
  await click(zh.save)
  expect(mutations.at(-1)).toEqual({ revision: 2, ops: [{ op: 'set', path: ['admissionContextMaxPages'], value: 20 }] })
  expect(shared.getSnapshot().value).toMatchObject({ admissionContextMaxPages: 20, promptMaxChars: 50000 })
})

it('sets and clears local defaults through DSH, preserving the precision of a saved idle timeout', async () => {
  const { form, mutations, publish } = fakeForm()
  server.form = form
  publish({ value: { ...form.getSnapshot().value, localCodexIdleMs: 123456 } })
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  const root = () => field('input', zh.deploymentCodexProjectRoot)
  const idle = () => field('input', zh.deploymentCodexIdle)
  const model = () => field('input', zh.deploymentClaudeModel)
  const connection = () => find(zh.deploymentClaudeConnection, '[role="switch"]')
  expect(connection().getAttribute('aria-checked')).toBe('false')
  expect(Math.round(Number(idle().value) * 60_000)).toBe(123456)
  await type(root(), '/srv/projects')
  await type(model(), 'sonnet')
  await click(connection())
  await click(zh.save)
  expect(mutations[0]).toEqual({ revision: 1, ops: [
    { op: 'set', path: ['localCodexProjectRoot'], value: '/srv/projects' },
    { op: 'set', path: ['localClaudeModel'], value: 'sonnet' },
    { op: 'set', path: ['localClaudeUseUserConnection'], value: true },
  ] })
  await type(idle(), '1.125')
  await click(zh.save)
  expect(mutations[1]).toEqual({ revision: 2, ops: [{ op: 'set', path: ['localCodexIdleMs'], value: 67500 }] })
  await type(root(), '')
  await type(idle(), '')
  await type(model(), '')
  await click(zh.deploymentResetConnection)
  await click(zh.save)
  expect(mutations[2]).toEqual({ revision: 3, ops: [
    { op: 'unset', path: ['localCodexProjectRoot'] }, { op: 'unset', path: ['localCodexIdleMs'] },
    { op: 'unset', path: ['localClaudeModel'] }, { op: 'unset', path: ['localClaudeUseUserConnection'] },
  ] })
  expect(text()).not.toContain(zh.savedRestarting)
})

it('clears the draft when DSH accepts an unset that keeps the inherited value and revision', async () => {
  const { form } = fakeForm()
  const mutate = vi.fn(async () => true)
  server.form = { ...form, mutate }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field('input', zh.deploymentCodexProjectRoot), '')
  await click(zh.save)
  expect(mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['localCodexProjectRoot'] }], 1)
  expect(field('input', zh.deploymentCodexProjectRoot).value).toBe('/srv/Projects/Superagent')
  expect(document.querySelector('.dt-savebar')).toBeNull()
})

it('shows validation errors by the Codex path and Claude model before writing machine settings', async () => {
  const { form, mutations } = fakeForm()
  server.form = form
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field('input', zh.deploymentCodexProjectRoot), 'relative/projects')
  await type(field('input', zh.deploymentClaudeModel), 'bad model')
  expect(all('[role="alert"]').map(element => element.textContent)).toEqual([
    zh.deploymentCodexProjectRootInvalid, zh.deploymentClaudeModelInvalid,
  ])
  expect(find(zh.save).matches(':disabled')).toBe(true)
  expect(mutations).toEqual([])
  await type(field('input', zh.deploymentCodexProjectRoot), '/srv/projects')
  await type(field('input', zh.deploymentClaudeModel), 'sonnet')
  expect(find(zh.save).matches(':disabled')).toBe(false)
})

it('requires confirmation before saving or resetting Feishu, independently of the DSH form', async () => {
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  const puts = () => server.requests.filter(request => request.path === 'deployment/feishu' && request.method === 'PUT')
  const toggle = () => find(zh.deploymentFeishuEnabled, '[role="switch"]')
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await click(toggle())
  await click(zh.deploymentFeishuSave)
  expect(text()).toContain(zh.deploymentFeishuReload)
  expect(puts()).toEqual([])
  await click(zh.cancel)
  expect(puts()).toEqual([])
  await click(zh.deploymentFeishuSave)
  await click(zh.confirm)
  expect(puts().map(request => request.body)).toEqual([{ enabled: true, expected: false }])
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(text()).toContain(zh.savedRestarting)
  await click(zh.deploymentResetFeishu)
  await click(zh.deploymentFeishuSave)
  await click(zh.confirm)
  expect(puts().map(request => request.body)).toEqual([{ enabled: true, expected: false }, { enabled: null, expected: true }])
  expect(toggle().getAttribute('aria-checked')).toBe('false')
})

it('shows the effective Feishu setting read-only independently of the DSH form', async () => {
  server.form = fakeForm().form
  server.feishuDeployment = { enabled: true, writable: false }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  const toggle = find(zh.deploymentFeishuEnabled, '[role="switch"]')
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(toggle.matches(':disabled')).toBe(true)
  expect(field('input', zh.deploymentCodexProjectRoot).disabled).toBe(false)
})

it('renders the Deployment page with the derived accounts in the Plugin Manager, and no summary', async () => {
  let container = document.createElement('div')
  let root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  // Remount from scratch on each render to match Plugin Manager page navigation.
  const render = async (view: 'page' | 'summary') => {
    act(() => { root.unmount() }); container.remove()
    container = document.createElement('div'); document.body.append(container)
    root = createRoot(container)
    const form = server.form
    await act(async () => { root.render(<PluginConfig t={translator(zh)} view={view} form={form && { state: form.getSnapshot(),
      mutate: form.mutate.bind(form) }} />) })
    await settle()
  }
  await render('summary')
  expect(container.textContent).toBe('')
  server.form = fakeForm().form
  await render('page')
  for (const fact of ['acme/widgets', '@agent-bot', 'Widgets Bot', '账号在 dsh-superagent 面板的来源设置里修改。']) expect(text()).toContain(fact)
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await render('page')
  expect(text()).toContain('部署检查未通过：GitHub 来源没有设置监听的仓库。')
  expect(field('input', zh.deploymentPromptMaxChars).disabled).toBe(false)
  server.down = true
  await render('page')
  expect(text()).toContain(zh.hostNotRunning)
  expect(field('input', zh.deploymentCodexProjectRoot).disabled).toBe(false)
})

it('tells a dsh-superagent that is starting from a browser that cannot write on the Deployment page', async () => {
  const { form: shared, publish } = fakeForm()
  server.form = shared
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  const limit = () => field('input', zh.deploymentPromptMaxChars)
  expect(limit().disabled).toBe(false)
  // While dsh-superagent restarts, DSH stops serving its entry; the values come back editable once it is served again.
  await act(async () => { publish({ status: 'unavailable' }) })
  expect(text()).toContain(zh.deploymentUnavailable)
  expect(limit().disabled).toBe(true)
  await act(async () => { publish({ status: 'ready' }) })
  expect(limit().disabled).toBe(false)
  await act(async () => { publish({ status: 'ready', writable: false }) })
  expect(text()).toContain(zh.deploymentReadOnly)
})

it('reads the state every second after a setup check, until dsh-superagent stopped answering and answers again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await click(zh.setupCheck)
  const second = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle() }
  server.down = true
  await second()
  expect(text()).toContain(zh['setup.agentCliUnset'])
  server.down = false
  server.setup = { ...server.setup, problem: null }
  await second()
  expect(text()).not.toContain(zh['setup.agentCliUnset'])
  // Once it answers, the state is read every five seconds again.
  const reads = server.requests.filter(request => request.path === 'state').length
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) }); await settle()
  expect(server.requests.filter(request => request.path === 'state')).toHaveLength(reads)
})

it('ends a restart that never stopped answering after half a minute, and reads the state every five seconds again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await click(zh.setupCheck)
  const reads = () => server.requests.filter(request => request.path === 'state').length
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }); await settle() }
  const before = reads()
  await advance(10_000)
  expect(reads() - before).toBeGreaterThanOrEqual(8)
  // The restart ends at 30 s; the state is read at once, then every five seconds.
  await advance(21_000)
  const ended = reads()
  await advance(3_000)
  expect(reads()).toBe(ended)
  await advance(2_000)
  expect(reads()).toBe(ended + 1)
})
