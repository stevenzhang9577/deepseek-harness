/** Managed Codex dispatch, addressed replies, supervision and recovery against the workbench's on-disk store. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LocalAnalysis } from '../src/analysis/engine.ts'
import { Store } from '../src/app/store.ts'
import { requireValue } from '../src/core/errors.ts'
import { key } from '../src/core/ids.ts'
import { KV } from '../src/kv.ts'
import { LocalChat } from '../src/local/chat.ts'
import { CodexTurns } from '../src/local/codex.ts'
import type { ManagedCodexItem } from '../src/local/contracts.ts'
import type { ManagedCodex } from '../src/local/managed-codex.ts'
import { LocalError, type NativeControls, type NativeResult, type NativeRun } from '../src/local/native.ts'
import { LocalWorkbench } from '../src/local/workbench.ts'
import { deferred, track, waitUntil } from './fixtures/async.ts'
import { reference, testMachine } from './fixtures/deployment.ts'

const idleMs = 1_000

function item(id: string, title: string): ManagedCodexItem {
  return { project: { id }, title, prompt: `Review ${title}.`, access: 'workspace-write' }
}

function controlledTurn(run: NativeRun) {
  const finish = deferred<NativeResult>()
  const threadId = run.task.target.kind === 'resume' ? run.task.target.id : randomUUID()
  const steer = vi.fn<NonNullable<NativeControls['steer']>>().mockResolvedValue(undefined)
  const interrupt = vi.fn(async () => { finish.resolve('stopped') })
  const abort = () => { finish.reject(new Error('Native connection closed')) }
  run.signal.addEventListener('abort', abort, { once: true })
  run.opened({ source: 'codex', id: threadId, project: run.task.cwd, title: run.task.title ?? '', updatedAt: Date.now() })
  run.submitted()
  run.controls({ shared: false, steer, interrupt })
  return { run, threadId, steer, interrupt, finish: finish.resolve, disconnect: abort,
    done: finish.promise.finally(() => { run.signal.removeEventListener('abort', abort) }) }
}

function fixture(options: { sharedServer?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'superagent-managed-')))
  const closes: (() => Promise<void>)[] = []
  onTestFinished(async () => {
    try { for (const close of closes) await close() }
    finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
      rmSync(root, { recursive: true, force: true })
    }
  })
  const projects = new Map(['client', 'server'].map(id => [id, join(root, id)]))
  const projectRoot = reference(join(root, 'original-base'))
  const idle = reference(idleMs)
  const untrusted = new Set<string>()
  for (const path of projects.values()) mkdirSync(path)
  const resolveProject = vi.spyOn(CodexTurns.prototype, 'resolveProject').mockImplementation(async (choice) => {
    if (!('id' in choice)) throw new LocalError('projectUnavailable')
    if (untrusted.has(choice.id)) throw new LocalError('desktopProjectPending')
    const cwd = projects.get(choice.id)
    if (!cwd) throw new LocalError('projectUnavailable')
    return { id: choice.id, name: choice.id, cwd }
  })
  const turns: ReturnType<typeof controlledTurn>[] = []
  const runNative = vi.spyOn(CodexTurns.prototype, 'run').mockImplementation((run) => {
    const turn = controlledTurn(run)
    turns.push(turn)
    return turn.done
  })
  const notices = vi.spyOn(LocalChat.prototype, 'notice').mockResolvedValue(undefined)
  const unexpected = (): never => { throw new Error('Unexpected history, model, or process call') }
  function open(file = 'orchestrator.sqlite') {
    const ctx = new Context()
    ctx.reflect.provide('agents', { get: () => undefined, list: () => [] })
    ctx.reflect.provide('subprocess', { spawn: unexpected })
    const store = new Store(join(root, file))
    const lifetime = new AbortController()
    const { signal } = lifetime
    const analysis = new LocalAnalysis({ dsh: unexpected, codex: unexpected, claude: unexpected, agy: unexpected },
      { prepareCall: unexpected }, store, signal)
    const machine = testMachine({ stateDir: root, localCodexProjectRoot: projectRoot, localCodexIdleMs: idle,
      ...(options.sharedServer && { localCodexSocket: join(root, 'codex.sock') }) })
    const workbench = new LocalWorkbench(ctx, store, analysis, machine, signal)
    const close = async () => {
      if (signal.aborted) return
      lifetime.abort()
      try { await workbench.drain() }
      finally { store.close(); await ctx.fiber.dispose() }
    }
    closes.push(close)
    const managed: ManagedCodex = workbench['managed']
    return { store, workbench, managed, signal, close }
  }
  return { root, projectRoot, idle, open, turns, notices, untrusted, resolveProject, runNative,
    turn: (id: string) => requireValue(turns.find(turn => turn.run.task.id === id)) }
}

it('recovers the exact batch if the host exits while the first desktop trust prompt is open', async () => {
  const h = fixture(), before = h.open()
  before.workbench.setManagedCodex(true)
  const callId = randomUUID(), batchId = key('desktop-project', callId)
  const originalRoot = h.projectRoot.get()
  const items = [item('client', 'Original assignment'), { ...item('server', 'Inspect only'), access: 'read-only' }] as const
  h.resolveProject.mockImplementationOnce(async (_choice, _base, _signal, beforeOpen) => {
    beforeOpen?.()
    before.store.db.prepare('VACUUM INTO ?').run(join(h.root, 'trust-prompt.sqlite'))
    throw new Error('Simulated host exit while waiting for trust')
  })
  await expect(before.managed.dispatch(callId, items, before.signal)).rejects.toThrow('Simulated host exit')
  await before.close()

  h.projectRoot.set(join(h.root, 'changed-base'))
  const restored = h.open('trust-prompt.sqlite')
  expect(restored.managed.pendingBatches().map(batch => batch.batchId)).toEqual([batchId])
  expect(restored.store.get(KV.local.managedDesktopBatch(batchId))?.items).toEqual(items)
  expect(h.turns).toHaveLength(0)
  const receipts = await restored.managed.resumeBatch('trust-confirmed', batchId, restored.signal)
  expect(h.resolveProject.mock.calls.map(([, base]) => base)).toEqual([originalRoot, originalRoot, originalRoot])
  expect(receipts.map(task => [task.prompt, task.target.access])).toEqual(items.map(i => [i.prompt, i.access]))
  const duplicate = await restored.managed.resumeBatch('trust-confirmed-again', batchId, restored.signal)
  expect(duplicate.map(task => task.id)).toEqual(receipts.map(task => task.id))
  expect(h.turns).toHaveLength(2)
  expect(restored.managed.pendingBatches()).toEqual([])
})

it('restores desktop-pending assignments from disk, atomically admits one exact batch, and replays its original receipts', async () => {
  const h = fixture()
  const first = h.open()
  first.workbench.setManagedCodex(true)
  h.untrusted.add('server')
  const items = [item('client', 'Review client'),
    { ...item('server', 'Check server'), prompt: 'Check ONLY the server fixtures.', access: 'read-only' }] as const
  const callId = 'original-assignments', batchId = key('desktop-project', callId)
  const waiting = { reason: 'desktopProjectPending', batchId, project: items[1].project }
  await expect(first.managed.dispatch(callId, items, first.signal)).rejects.toMatchObject(waiting)
  await expect(first.managed.dispatch(callId, items, first.signal)).rejects.toMatchObject(waiting)
  await expect(first.managed.dispatch(callId, [items[0]], first.signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  expect(first.store.get(KV.local.managedDesktopBatch(batchId))).toMatchObject({ callId, items })
  const legacyKey = KV.local.managedDesktopBatch(batchId)
  const { projectRoot: _projectRoot, ...legacy } = requireValue(first.store.get(legacyKey))
  first.store.set(legacyKey, legacy)
  await expect(first.managed.resumeBatch('still-waiting', batchId, first.signal)).rejects.toMatchObject(waiting)
  const pending = first.managed.pendingBatches()
  expect(pending[0]?.createdAt).toBeGreaterThan(0)
  const summaries = pending.map(({ createdAt: _createdAt, ...batch }) => batch)
  expect(summaries).toEqual([{ batchId, items: items.map(({ title, project }) => ({ title, project })) }])
  expect(first.store.keys(KV.local.task)).toEqual([])
  await first.close()

  const restored = h.open()
  expect(restored.store.get(legacyKey)?.projectRoot).toBe(h.projectRoot.get())
  expect(restored.managed.pendingBatches()).toEqual(pending)
  expect(h.turns).toHaveLength(0)
  const otherBatch = key('desktop-project', 'another-call')
  await expect(restored.managed.dispatch('another-call', [items[1]], restored.signal)).rejects.toMatchObject({ batchId: otherBatch })
  await expect(restored.managed.resumeBatch('still-waiting', otherBatch, restored.signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  restored.workbench.setManagedCodex(false)
  await expect(restored.managed.resumeBatch('disabled', batchId, restored.signal)).rejects.toMatchObject({ reason: 'managedDisabled' })
  h.untrusted.clear()
  restored.workbench.setManagedCodex(true)
  const confirmations = ['confirmed', 'confirmed', 'other-confirmation']
  const receipts = await Promise.all(confirmations.map(id => restored.managed.resumeBatch(id, batchId, restored.signal)))
  const ids = receipts[0]!.map(task => task.id)
  expect(h.turns.map(turn => turn.run.task.id)).toEqual(ids)
  expect(receipts.every(tasks => tasks.map(task => task.id).join() === ids.join())).toBe(true)
  for (const id of [callId, 'still-waiting', 'confirmed', 'other-confirmation']) expect(restored.managed.ids(id)).toEqual(ids)
  const conflicting = { kind: 'message', taskId: ids[0]!, text: 'Additional scope' } as const
  await expect(restored.managed.reply('confirmed', conflicting, restored.signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  await expect(restored.managed.reply('another-call', conflicting, restored.signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  expect(h.turns.map(({ run }) => [run.task.title, run.task.prompt, run.task.target.access]))
    .toEqual(items.map(task => [task.title, task.prompt, task.access]))
  expect(h.turns.map(({ run }) => run.task.managed?.projectId)).toEqual(['client', 'server'])
  expect(restored.store.get(KV.local.managedDesktopBatch(batchId))).not.toHaveProperty('items')
  expect(restored.managed.pendingBatches().map(batch => batch.batchId)).toEqual([otherBatch])
  for (const turn of h.turns) turn.finish('completed')
  await waitUntil(() => ids.every(id => restored.store.get(KV.local.task(id))?.status === 'completed'))
  await restored.close()

  const finished = h.open()
  const replay = await finished.managed.resumeBatch('after-completion', batchId, finished.signal)
  expect(replay.map(({ id, status }) => [id, status])).toEqual(ids.map(id => [id, 'completed']))
  expect(finished.managed.ids('after-completion')).toEqual(ids)
  expect((await finished.managed.dispatch(callId, items, finished.signal)).map(task => task.id)).toEqual(ids)
  expect(h.turns).toHaveLength(2)
})

it('admits a batch once, starts independent work together, and releases the next writer after completion', async () => {
  const h = fixture()
  const { store, workbench, managed, signal } = h.open()
  const batch = [item('client', 'First writer'), item('client', 'Second writer'), item('server', 'Independent writer'), item('client', 'Cancel me')]
  const call = randomUUID()
  await expect(managed.dispatch(call, batch, signal)).rejects.toMatchObject({ reason: 'managedDisabled' })
  workbench.setManagedCodex(true)
  await expect(managed.dispatch('invalid-project', [batch[0]!, item('missing', 'Unknown')], signal))
    .rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(store.keys(KV.local.task)).toHaveLength(0)
  const [accepted, duplicate] = await Promise.all([managed.dispatch(call, batch, signal), managed.dispatch(call, batch, signal)])
  const first = accepted[0]!.id, queued = accepted[1]!.id, independent = accepted[2]!.id, cancelled = accepted[3]!.id
  expect(duplicate.map(task => task.id)).toEqual(accepted.map(task => task.id))
  expect(accepted.map(task => task.status)).toEqual(['running', 'queued', 'running', 'queued'])
  expect(h.turns.map(turn => turn.run.task.id)).toEqual([first, independent])
  expect(store.get(KV.local.managedQueue)).toEqual([queued, cancelled])
  await expect(managed.dispatch(call, batch.slice(1), signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  await workbench.stop(cancelled)
  h.turn(first).finish('completed')
  await waitUntil(() => h.turns.length === 3)
  expect(h.turns.map(turn => turn.run.task.id)).toEqual([first, independent, queued])
  expect(store.get(KV.local.managedQueue)).toEqual([])
  expect(managed.status(independent)[0]).toMatchObject({ status: 'running' })
  expect(managed.status(cancelled)[0]).toMatchObject({ status: 'stopped' })
  await workbench.stop(queued)
  await waitUntil(() => store.get(KV.local.task(queued))?.status === 'stopped')
  expect(h.turn(queued).interrupt).toHaveBeenCalledOnce()
  expect(h.turn(independent).interrupt).not.toHaveBeenCalled()
})

it('shares the outcome of a pending interruption and allows a retry after failure', async () => {
  const harness = fixture()
  const { workbench, managed, signal } = harness.open()
  workbench.setManagedCodex(true)
  const [task] = await managed.dispatch('assign', [item('client', 'Review')], signal)
  const id = task!.id
  const { interrupt } = harness.turn(id)
  const response = deferred()
  interrupt.mockImplementationOnce(() => response.promise)
  const stops = Promise.allSettled([workbench.stop(id), workbench.stop(id)])
  await waitUntil(() => interrupt.mock.calls.length === 1)
  response.reject(new Error('Disconnected'))
  expect(await stops).toMatchObject(Array.from({ length: 2 }, () => ({ status: 'rejected', reason: { reason: 'sendUnknown' } })))
  await Promise.all([workbench.stop(id), workbench.stop(id)])
  expect(interrupt).toHaveBeenCalledTimes(2)
})

it('keeps follow-ups behind the newest queued instruction when an earlier turn opens', async () => {
  const harness = fixture()
  const { workbench, managed, signal, store } = harness.open()
  workbench.setManagedCodex(true)
  const [first, blocker] = await managed.dispatch('assign', [item('client', 'Initial'), item('client', 'Other thread')], signal)
  harness.turn(first!.id).finish('completed')
  await waitUntil(() => harness.turns.length === 2)
  const follow = (taskId: string, text: string) => managed.reply(randomUUID(), { kind: 'message', taskId, text }, signal)
  const second = await follow(first!.id, 'Second')
  const third = await follow(second.taskId, 'Third')
  expect(third.status).toBe('queued')
  harness.turn(blocker!.id).finish('completed')
  await waitUntil(() => harness.turns.length === 3)
  const fourth = await follow(third.taskId, 'Fourth')
  expect(harness.turn(second.taskId).steer).not.toHaveBeenCalled()
  expect(fourth.status).toBe('queued')
  expect(store.get(KV.local.task(fourth.taskId))?.managed?.parentId).toBe(third.taskId)
})

it('uses a live project root change only for new workspaces and keeps a queued task in its original directory', async () => {
  const h = fixture()
  const { managed, workbench, store, signal } = h.open()
  h.resolveProject.mockImplementation(async (choice, base) => {
    if ('id' in choice) throw new LocalError('projectUnavailable')
    const cwd = join(base, choice.name)
    mkdirSync(cwd, { recursive: true })
    return { id: choice.name, name: choice.name, cwd }
  })
  const assignment = (name: string): ManagedCodexItem => ({ ...item(name, name), project: { name } })
  workbench.setManagedCodex(true)
  const original = join(h.projectRoot.get(), 'old-project')
  const [running, queued] = await managed.dispatch('old', [assignment('old-project'), assignment('old-project')], signal)
  expect(queued?.status).toBe('queued')

  const newRoot = join(h.root, 'new-base')
  h.projectRoot.set(newRoot)
  const [fresh] = await managed.dispatch('new', [assignment('new-project')], signal)
  expect(h.turn(fresh!.id).run.task.cwd).toBe(join(newRoot, 'new-project'))
  expect(h.turn(running!.id).run.task.cwd).toBe(original)
  expect(store.get(KV.local.task(queued!.id))?.cwd).toBe(original)

  h.turn(running!.id).finish('completed')
  await waitUntil(() => h.turns.length === 3)
  expect(h.turn(queued!.id).run.task.cwd).toBe(original)
})

it('steers the selected turn once and continues its original thread after that turn completes', async () => {
  const h = fixture()
  const { managed, store, workbench, signal } = h.open()
  workbench.setManagedCodex(true)
  const [original, other] = await managed.dispatch('assign', [item('client', 'API review'), item('server', 'CLI review')], signal)
  const taskId = original!.id
  const first = h.turn(taskId)
  const message = { kind: 'message', taskId, text: 'Check error handling too.' } as const
  const liveCall = randomUUID()
  await managed.reply(liveCall, message, signal)
  await managed.reply(liveCall, message, signal)
  expect(first.steer).toHaveBeenCalledExactlyOnceWith(message.text, liveCall)
  expect(h.turn(other!.id).steer).not.toHaveBeenCalled()
  first.run.update('Initial review finished.')
  first.finish('completed')
  await waitUntil(() => store.get(KV.local.task(taskId))?.status === 'completed')
  const followUp = { ...message, text: 'Add the final comparison.' }
  const nextCall = randomUUID()
  const next = await managed.reply(nextCall, followUp, signal)
  expect(next).toMatchObject({ status: 'running', threadId: first.threadId })
  expect(next.taskId).not.toBe(taskId)
  const continuation = h.turn(next.taskId)
  expect(continuation.run).toMatchObject({ handoff: 'closed', task: { prompt: followUp.text, cwd: first.run.task.cwd,
    target: { kind: 'resume', source: 'codex', id: first.threadId, access: 'workspace-write' }, managed: { parentId: taskId } } })
  expect(store.get(KV.local.children(taskId))).toEqual([next.taskId])
  expect(await managed.reply(nextCall, followUp, signal)).toMatchObject({ taskId: next.taskId })
  await expect(managed.reply(nextCall, { ...followUp, text: 'Different request' }, signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  const later = randomUUID()
  expect(await managed.reply(later, message, signal)).toMatchObject({ taskId: next.taskId, threadId: first.threadId })
  expect(continuation.steer).toHaveBeenCalledExactlyOnceWith(message.text, later)
  expect(h.turns).toHaveLength(3)
  expect(managed.status(taskId)[0]).toMatchObject({ status: 'completed', response: 'Initial review finished.' })
  continuation.finish('completed')
  await waitUntil(() => store.get(KV.local.task(next.taskId))?.status === 'completed')
  const automatic = await managed.reply('progress-check', { kind: 'nudge', taskId: next.taskId }, signal)
  const check = h.turn(automatic.taskId)
  expect(check.run.task).toMatchObject({ target: { kind: 'resume', id: first.threadId }, managed: { automatic: true, parentId: next.taskId } })
  check.finish('completed')
  await waitUntil(() => store.get(KV.local.task(automatic.taskId))?.status === 'completed')
  await expect(managed.reply('repeat-check', { kind: 'nudge', taskId: automatic.taskId }, signal)).rejects.toMatchObject({ reason: 'staleTurn' })
  expect(h.turns).toHaveLength(4)
})

it('keeps an unconfirmed live instruction from becoming a new turn when its caller retries after completion', async () => {
  const h = fixture()
  const { store, workbench, managed, signal } = h.open()
  workbench.setManagedCodex(true)
  const [receipt] = await managed.dispatch('assign', [item('client', 'Review API')], signal)
  const taskId = receipt!.id, turn = h.turn(taskId)
  const callId = randomUUID()
  const message = { kind: 'message', taskId, text: 'Include the changed routes.' } as const
  turn.steer.mockRejectedValueOnce(new LocalError('sendUnknown'))
  await expect(managed.reply(callId, message, signal)).rejects.toMatchObject({ reason: 'sendUnknown' })
  turn.finish('completed')
  await waitUntil(() => store.get(KV.local.task(taskId))?.status === 'completed')
  await expect(managed.reply(callId, message, signal)).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(turn.steer).toHaveBeenCalledOnce()
  expect(h.turns).toHaveLength(1)
  expect(store.get(KV.local.children(taskId)) ?? []).toEqual([])
})

it('routes matching task and question IDs once and leaves native approvals for the owner', async () => {
  const h = fixture()
  const { managed, workbench, signal } = h.open()
  workbench.setManagedCodex(true)
  const tasks = await managed.dispatch('assign', [item('client', 'Client review'), item('server', 'Server review')], signal)
  const client = h.turn(tasks[0]!.id), server = h.turn(tasks[1]!.id)
  const taskId = client.run.task.id
  const ask = (turn: typeof client) => track(turn.run.ask!([{ id: 'scope', question: 'Which scope?' }], turn.run.signal))
  const clientAnswer = ask(client), serverAnswer = ask(server)
  const questionId = (id: string) => requireValue(managed.status(id)[0]?.questions[0]).id
  const answer = { kind: 'answer', taskId, requestId: questionId(taskId), replies: { scope: 'Client only' } } as const
  await expect(managed.reply('wrong-turn', { ...answer, requestId: questionId(server.run.task.id) }, signal)).rejects.toMatchObject({ reason: 'approvalGone' })
  await expect(managed.reply('wrong-field', { ...answer, replies: { other: 'Client only' } }, signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  expect(clientAnswer.settled).toBe(false)
  expect(serverAnswer.settled).toBe(false)
  await managed.reply('answer-client', answer, signal)
  await expect(clientAnswer.promise).resolves.toEqual(answer.replies)
  await managed.reply('answer-client', answer, signal)
  await expect(managed.reply('already-answered', answer, signal)).rejects.toMatchObject({ reason: 'approvalGone' })
  const approval = track(client.run.approve('command', 'git diff'))
  const approvalId = requireValue(managed.status(taskId)[0]?.approvals[0]).id
  await expect(managed.reply('approval-as-answer', { ...answer, requestId: approvalId }, signal)).rejects.toMatchObject({ reason: 'approvalGone' })
  await expect(managed.reply('message-during-review', { kind: 'message', taskId, text: 'Continue' }, signal)).rejects.toMatchObject({ reason: 'requestConflict' })
  expect(approval.settled).toBe(false)
  expect(serverAnswer.settled).toBe(false)
  workbench.decide(approvalId, false)
  await expect(approval.promise).resolves.toBe(false)
  server.finish('completed')
  await expect(serverAnswer.promise).resolves.toEqual({})
  expect(client.steer).not.toHaveBeenCalled()
})

it('uses native heartbeat time, reports sustained silence, and sends only one progress request to that turn', async () => {
  const h = fixture()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  const { managed, workbench, signal } = h.open()
  workbench.setManagedCodex(true)
  const [receipt] = await managed.dispatch('assign', [item('client', 'Watch tests')], signal)
  const taskId = receipt!.id, turn = h.turn(taskId)
  await vi.advanceTimersByTimeAsync(900)
  turn.run.activity!()
  await vi.advanceTimersByTimeAsync(800)
  turn.run.activity!()
  await vi.advanceTimersByTimeAsync(600)
  expect(h.notices).not.toHaveBeenCalled()
  expect(managed.status(taskId)[0]?.canNudge).toBe(false)
  await vi.advanceTimersByTimeAsync(700)
  const noticeIds = () => h.notices.mock.calls.map(([id]) => id.split(':').slice(0, 2).join(':'))
  expect(noticeIds()).toEqual([`idle:${taskId}`])
  expect(turn.steer).not.toHaveBeenCalled()
  expect(managed.status(taskId)[0]?.canNudge).toBe(true)
  const input = { kind: 'nudge', taskId } as const
  const nudgeId = randomUUID()
  await managed.reply(nudgeId, input, signal)
  await managed.reply(nudgeId, input, signal)
  await expect(managed.reply('second-nudge', input, signal)).rejects.toMatchObject({ reason: 'staleTurn' })
  await vi.advanceTimersByTimeAsync(4 * idleMs)
  expect(turn.steer).toHaveBeenCalledExactlyOnceWith(expect.any(String), nudgeId)
  expect(noticeIds()).toEqual([`idle:${taskId}`, `quiet:${taskId}`])
})

it('reads a changed idle threshold for an already running managed turn', async () => {
  const h = fixture()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  h.idle.set(3_000)
  const { managed, workbench, signal } = h.open()
  workbench.setManagedCodex(true)
  const [task] = await managed.dispatch('live-idle', [item('client', 'Watch tests')], signal)
  await vi.advanceTimersByTimeAsync(2_900)
  expect(h.notices).not.toHaveBeenCalled()
  h.idle.set(1_000)
  await vi.advanceTimersByTimeAsync(100)
  expect(h.notices).toHaveBeenCalledOnce()
  expect(h.turn(task!.id).interrupt).not.toHaveBeenCalled()
  expect(managed.status(task!.id)[0]?.canNudge).toBe(true)
})

it('keeps a queued writer waiting across a dropped native connection while an unrelated project can start', async () => {
  const h = fixture({ sharedServer: true })
  vi.spyOn(CodexTurns.prototype, 'verifyManagedIdle').mockRejectedValue(new LocalError('sendUnknown'))
  const { workbench, managed, store, signal } = h.open()
  workbench.setManagedCodex(true)
  const [first, queued] = await managed.dispatch('writers', [item('client', 'Observe routes'), item('client', 'Check changes')], signal)
  h.turn(first!.id).disconnect()
  await waitUntil(() => store.get(KV.local.task(first!.id))?.status === 'unknown')
  const [other] = await managed.dispatch('other', [item('server', 'Other folder')], signal)
  expect(h.turns.map(turn => turn.run.task.id)).toEqual([first!.id, other!.id])
  expect(managed.status(queued!.id)[0]?.status).toBe('queued')
  await workbench.stop(queued!.id)
  expect(store.get(KV.local.managedQueue)).not.toContain(queued!.id)
})

it('releases the writer after a restart before turn submission without replaying the unsubmitted prompt', async () => {
  const harness = fixture()
  const before = harness.open()
  before.workbench.setManagedCodex(true)
  harness.runNative.mockImplementationOnce(async (run) => {
    run.opened({ id: randomUUID(), source: 'codex', title: 'Naming thread', project: run.task.cwd, updatedAt: Date.now() })
    return new Promise<NativeResult>((_resolve, reject) => {
      run.signal.addEventListener('abort', () => { reject(new Error('Connection closed before submission')) }, { once: true })
    })
  })
  const [interrupted, queued] = await before.managed.dispatch('batch', [item('client', 'First'), item('client', 'Next')], before.signal)
  expect(interrupted?.session).toBeDefined()
  before.store.db.prepare('VACUUM INTO ?').run(join(harness.root, 'unsubmitted.sqlite'))
  await before.close()
  const recovered = harness.open('unsubmitted.sqlite')
  expect(recovered.managed.status(interrupted!.id)[0]).toMatchObject({ status: 'failed', failure: 'notSubmitted' })
  expect(harness.turns.map(turn => turn.run.task.id)).toEqual([queued!.id])
})

it('recovers a crash snapshot without replaying the interrupted turn or starting another writer before native idle confirmation', async () => {
  const h = fixture({ sharedServer: true })
  let nativeIdle = false
  vi.spyOn(CodexTurns.prototype, 'verifyManagedIdle').mockImplementation(async () => {
    if (!nativeIdle) throw new LocalError('sendUnknown')
  })
  const before = h.open()
  before.workbench.setManagedCodex(true)
  const items = [item('client', 'In flight'), item('client', 'Queued')]
  const receipts = await before.managed.dispatch('durable-batch', items, before.signal)
  const running = receipts[0]!.id, queued = receipts[1]!.id
  expect(h.turns.map(turn => turn.run.task.id)).toEqual([running])
  before.workbench.setManagedCodex(false)
  before.store.db.prepare('VACUUM INTO ?').run(join(h.root, 'crash.sqlite'))
  await before.close()
  const recovered = h.open('crash.sqlite')
  expect(recovered.managed.status(running)[0]).toMatchObject({ status: 'unknown', failure: 'sendUnknown', threadId: h.turn(running).threadId })
  expect(recovered.managed.status(queued)[0]).toMatchObject({ status: 'queued' })
  expect(h.turns).toHaveLength(1)
  recovered.workbench.setManagedCodex(true)
  const [independent] = await recovered.managed.dispatch('independent', [item('server', 'Other project')], recovered.signal)
  expect(h.turns.map(turn => turn.run.task.id)).toEqual([running, independent!.id])
  const retry = await recovered.managed.dispatch('durable-batch', items, recovered.signal)
  expect(retry.map(({ id, status }) => [id, status])).toEqual([[running, 'unknown'], [queued, 'queued']])
  await waitUntil(() => h.notices.mock.calls.some(([id]) => id === `finished:${running}`))
  const message = { kind: 'message', taskId: running, text: 'Continue with the remaining tests.' } as const
  await expect(recovered.managed.reply('automatic-replay', { kind: 'nudge', taskId: running }, recovered.signal)).rejects.toMatchObject({ reason: 'staleTurn' })
  await expect(recovered.managed.reply('human-recovery', message, recovered.signal)).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(h.turns).toHaveLength(2)
  nativeIdle = true
  const [next, repeated] = await Promise.all([
    recovered.managed.reply('human-recovery', message, recovered.signal),
    recovered.managed.reply('human-recovery', message, recovered.signal),
  ])
  expect(repeated.taskId).toBe(next.taskId)
  await waitUntil(() => h.turns.length === 3)
  const firstWriter = h.turns[2]!
  expect([queued, next.taskId]).toContain(firstWriter.run.task.id)
  const waitingWriter = firstWriter.run.task.id === queued ? next.taskId : queued
  expect(recovered.managed.status(waitingWriter)[0]?.status).toBe('queued')
  firstWriter.finish('completed')
  await waitUntil(() => h.turns.length === 4)
  expect(h.turns[3]!.run.task.id).toBe(waitingWriter)
  expect(h.turn(next.taskId).run.task).toMatchObject({ prompt: message.text,
    target: { kind: 'resume', id: h.turn(running).threadId }, managed: { parentId: running } })
})
