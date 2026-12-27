import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import Tools from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LocalAnalysis } from '../src/analysis/engine.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { CodexTurns } from '../src/local/codex.ts'
import type { LocalTask } from '../src/local/contracts.ts'
import type { NativeRun } from '../src/local/native.ts'
import { LocalWorkbench } from '../src/local/workbench.ts'
import { testAgent } from './fixtures/agent.ts'
import { testMachine } from './fixtures/deployment.ts'

function call(id: string, name = 'superagent_read_tasks', args: object = {}) {
  return { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name, arguments: JSON.stringify(args) }
}

async function workbenchTools() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'superagent-task-receipts-')))
  const ctx = new Context()
  const store = new Store(join(cwd, 'orchestrator.sqlite'))
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      store.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  const unexpected = (): never => { throw new Error('Task receipt lookup contacted a provider') }
  ctx.reflect.provide('agents', { get: () => undefined, list: () => [] })
  ctx.reflect.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
  ctx.reflect.provide('subprocess', { spawn: unexpected })
  const admit = vi.fn(async () => ({ accepted: true as const }))
  ctx.reflect.provide('sessionController', { prompt: admit })
  await ctx.plugin(Tools)
  ctx.tools.setRoot(new NativeToolRegistry())
  const signal = new AbortController().signal
  const analysis = new LocalAnalysis({
    dsh: unexpected, codex: unexpected, claude: unexpected, agy: unexpected,
  }, { prepareCall: unexpected }, store, signal)
  const workbench = new LocalWorkbench(ctx, store, analysis, testMachine({ stateDir: cwd }), signal)
  const agent = await testAgent(workbench.chat.id, ctx)
  await ctx.inject(['tools', 'systemPrompt'], (inner) => { agent.ctx = createScope(inner, agent).ctx })
  await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
  const execute = async (...calls: ReturnType<typeof call>[]) =>
    (await ctx.tools.execute({ agent, calls, signal })).results.map(entry => entry.result)
  const target = { kind: 'new', source: 'codex', cwd, access: 'read-only' } as const
  return { execute, store, target, cwd, workbench, admit, signal }
}

it('reads an empty list and returns draft, running, and completed tasks together', async () => {
  const { execute, store, target, cwd, workbench } = await workbenchTools()
  expect(await execute(call('empty'))).toMatchObject([{ isError: false, value: [] }])
  const prompt = 'Inventory this project.'
  expect(await execute(call('draft', 'superagent_draft_task', { target, prompt })))
    .toMatchObject([{ isError: false, value: { status: 'draft' } }])
  const id = store.get(KV.local.draft('draft'))!
  const draft = { id, target, cwd, status: 'draft' }
  const before = store.get(KV.local.task(id))
  const [single] = await execute(call('single'))
  expect(single?.isError, JSON.stringify(single?.content)).toBe(false)
  expect(single?.value).toStrictEqual([draft])

  const session = { source: 'codex', id: randomUUID(), title: 'Inventory', project: cwd, updatedAt: 1 } as const
  const response = '完成。\n"files"\\目录 '.repeat(200)
  const started = Promise.withResolvers<NativeRun>()
  const finished = Promise.withResolvers<'completed'>()
  const nextFinished = Promise.withResolvers<'completed'>()
  const provider = vi.spyOn(CodexTurns.prototype, 'run').mockImplementation((run) => {
    started.resolve(run)
    return finished.promise
  })
  try {
    const running = { id: randomUUID(), target, cwd, status: 'running' }
    await workbench.start({ id: running.id, target, prompt })
    const turn = await started.promise
    expect((await execute(call('running')))[0]?.value).toStrictEqual([running, draft])
    turn.opened(session)
    turn.submitted()
    turn.update('partial')
    expect((await execute(call('partial')))[0]?.value).toStrictEqual([{ ...running, session, response: 'partial' }, draft])
    turn.update(response)
    finished.resolve('completed')
    await expect.poll(() => store.get(KV.local.task(running.id))?.status).toBe('completed')
    const next = { id: randomUUID(), target, cwd, status: 'running' }
    provider.mockImplementationOnce(() => nextFinished.promise)
    await workbench.start({ id: next.id, target, prompt: 'Read the remaining files.' })
    const receipts = [next, { ...running, status: 'completed', session,
      response: `${response.slice(0, 998)}\n[…]\n${response.slice(-997)}`, partial: true }, draft]
    const batch = await execute(call('first-read'), call('second-read'))
    expect(batch).toHaveLength(2)
    for (const result of batch) {
      expect(result.isError, JSON.stringify(result.content)).toBe(false)
      expect(result.value).toStrictEqual(receipts)
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(receipts) }])
    }
    expect(store.get(KV.local.task(running.id))?.response).toBe(response)
  } finally {
    finished.resolve('completed')
    nextFinished.resolve('completed')
    await workbench.drain()
    provider.mockRestore()
  }
  expect(store.get(KV.local.task(id))).toStrictEqual(before)
})

it('reports observed failures, empty replies, and running receipts recovered without a live turn', async () => {
  const { execute, store, target, cwd } = await workbenchTools()
  const base = { target, cwd }
  const rows = [
    { ...base, id: 'failed', status: 'failed', failure: 'nativeUnavailable' },
    { ...base, id: 'stopped', status: 'stopped', response: '' },
    { ...base, id: 'released', status: 'released' },
    { ...base, id: 'running', status: 'running' },
  ] as const satisfies readonly Pick<LocalTask, 'id' | 'target' | 'cwd' | 'status' | 'response' | 'failure'>[]
  for (const row of rows) store.set(KV.local.task(row.id), { ...row, prompt: 'Read files.', createdAt: 1, supervisor: false })
  store.set(KV.local.recent, rows.map(row => row.id))
  const [result] = await execute(call('read'))
  expect(result?.value).toStrictEqual([rows[0], rows[1], rows[2], { ...rows[3], status: 'unknown', failure: 'sendUnknown' }])
})

it('edits a draft and appends a second draft exactly once without launching a second turn', async () => {
  const { execute, store, target, workbench } = await workbenchTools()
  const opened = Promise.withResolvers<NativeRun>(), finish = Promise.withResolvers<'completed'>()
  const steer = vi.fn(async () => {})
  const native = vi.spyOn(CodexTurns.prototype, 'run').mockImplementation((run) => {
    run.controls({ steer, shared: false, interrupt: async () => {} }); opened.resolve(run); return finish.promise
  })
  try {
    const draft = async (id: string) => {
      await execute(call(id, 'superagent_draft_task', { target, prompt: 'Review status' }))
      return store.get(KV.local.draft(id))!
    }
    const first = await draft('first'), second = await draft('second')
    await workbench.approveDraft(first, undefined, 'Only check task status.')
    expect((await opened.promise).task.prompt).toBe('Only check task status.')
    expect(await workbench.appendDraft(second, first, 'Include the receipt')).toMatchObject({ status: 'forwarded', forwardedTo: first })
    await workbench.appendDraft(second, first, 'Include the receipt')
    expect(steer).toHaveBeenCalledExactlyOnceWith('Include the receipt', second)
    expect(native).toHaveBeenCalledOnce()
    await expect(workbench.appendDraft(second, first, 'Changed after delivery')).rejects.toMatchObject({ reason: 'requestConflict' })
    await expect(workbench.approveDraft(second, undefined, 'Include the receipt')).rejects.toMatchObject({ reason: 'requestConflict' })
    await expect(workbench.approveDraft(first, undefined, 'Different instructions')).rejects.toMatchObject({ reason: 'requestConflict' })
  } finally { finish.resolve('completed'); await workbench.drain(); native.mockRestore() }
})

it('retires unanswered questions when their exact turn ends and consumes each reply once', async () => {
  const { workbench, target } = await workbenchTools()
  const opened = Promise.withResolvers<NativeRun>(), finish = Promise.withResolvers<'completed'>()
  const native = vi.spyOn(CodexTurns.prototype, 'run').mockImplementation((run) => { opened.resolve(run); return finish.promise })
  try {
    const task = await workbench.start({ id: randomUUID(), target, prompt: 'Review the recorded steps.' })
    const run = await opened.promise
    const ask = () => run.ask!([{ id: 'scope', question: 'Which records?' }], run.signal)
    const first = ask()
    const firstId = workbench.selectedTask(task.id).questions![0]!.id
    expect(() => { workbench.answer(firstId, { wrong: 'One' }) }).toThrow('requestConflict')
    workbench.answer(firstId, { scope: 'All' })
    expect(() => { workbench.answer(firstId, { scope: 'All' }) }).toThrow('approvalGone')
    await expect(first).resolves.toEqual({ scope: 'All' })
    const abandoned = ask()
    const secondId = workbench.selectedTask(task.id).questions![0]!.id
    finish.resolve('completed')
    await expect(abandoned).resolves.toEqual({})
    expect(workbench.selectedTask(task.id).questions).toEqual([])
    expect(() => { workbench.answer(secondId, { scope: 'Two' }) }).toThrow('approvalGone')
  } finally { finish.resolve('completed'); await workbench.drain(); native.mockRestore() }
})

it('keeps handoff results under the original question and returns only the reviewed text to its exact DSH session', async () => {
  const { store, target, workbench, admit, signal } = await workbenchTools()
  const from = { source: 'dsh' as const, id: 'source-dsh-session' }
  const parentId = randomUUID(), id = randomUUID(), requestId = randomUUID()
  store.set(KV.local.task(parentId), { target: { ...target, source: 'dsh' }, id: parentId, cwd: target.cwd, supervisor: true,
    session: { ...from, project: target.cwd, title: 'Project review', updatedAt: 1 }, createdAt: 1, status: 'completed', prompt: 'Review' })
  vi.spyOn(workbench.chat, 'view').mockResolvedValue({ chatting: false, messages: [{ role: 'user', id: '42', taskIds: [parentId], text: 'Review this project.' }] })
  const native = vi.spyOn(CodexTurns.prototype, 'run').mockImplementation(async (run) => {
    run.submitted(); run.update('Output from Codex'); run.artifacts?.(['review.md']); return 'completed'
  })
  try {
    const input = { id, target, prompt: 'Read the review instructions', transfer: { from, parentId } }
    await expect(workbench.start({ ...input, transfer: { from: { ...from, id: 'elsewhere' }, parentId } })).rejects.toMatchObject({ reason: 'requestConflict' })
    await workbench.start(input)
    await expect.poll(() => store.get(KV.local.task(id))?.status).toBe('completed')
    store.set(KV.local.recent, [])
    expect((await workbench.view()).tasks.map(({ id, transfer, response, artifacts }) => ({ id, transfer, response, artifacts }))).toEqual([
      { id: parentId, transfer: undefined, response: undefined, artifacts: undefined },
      { id, transfer: input.transfer, response: 'Output from Codex', artifacts: ['review.md'] },
    ])
    const note = randomUUID()
    store.set(KV.local.task(note), { target, id: note, cwd: target.cwd, status: 'forwarded', forwardedTo: parentId,
      prompt: 'Appended instruction', createdAt: 2, supervisor: true })
    store.set(KV.local.children(parentId), [id, note])
    const chain = [id]
    for (let index = 0; index < 40; index++) {
      const previous = chain.at(-1)!
      const next = randomUUID()
      store.set(KV.local.task(next), { ...input, id: next, transfer: { from, parentId: previous }, cwd: target.cwd,
        status: 'completed', supervisor: false, createdAt: index + 3 })
      store.set(KV.local.children(previous), [next])
      chain.push(next)
    }
    expect(workbench.selectedTask(parentId).tasks.map(task => task.id)).toEqual([parentId, note])
    expect((await workbench.view()).tasks).toHaveLength(chain.length + 2)
    expect(() => workbench.returnToDsh(parentId, requestId, 'Not a handoff result')).toThrow()
    expect(admit).not.toHaveBeenCalled()
    await expect(workbench.returnToDsh(id, requestId, 'Share only the reviewed finding.')).resolves.toEqual({ accepted: true })
    expect(admit).toHaveBeenCalledExactlyOnceWith({ sessionId: from.id, requestId, mode: 'queue', content: [{ type: 'text', text: 'Share only the reviewed finding.' }] }, signal)
  } finally { await workbench.drain(); native.mockRestore() }
})
