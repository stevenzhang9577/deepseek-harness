/** Private and shared Codex turns through deterministic App Server peers. */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { CodexTurns } from '../src/local/codex.ts'
import { codexSource } from '../src/analysis/codex.ts'
import { DesktopCodexProjects } from '../src/local/desktop-projects.ts'
import type { NativeRun } from '../src/local/native.ts'

const id = '3fbf05aa-fd10-40af-87ac-e0cccfbfa45a'
const taskId = '1ad6a489-028f-413d-a34b-2d9a635aa832'
const turn = { id: 'current-turn', status: 'inProgress' }

it('keeps desktop project registration enabled when using the local shared daemon', async () => {
  const signal = new AbortController().signal
  const desktop = vi.spyOn(DesktopCodexProjects.prototype, 'projects').mockResolvedValue([])
  try {
    const runtime = { spawn: vi.fn<SubprocessRuntime['spawn']>() }
    const provider = new CodexTurns(runtime, undefined, '/local/control.sock', { warn: vi.fn() }, true)
    await expect(provider.projects(signal)).resolves.toEqual([])
    expect(desktop).toHaveBeenCalledExactlyOnceWith(signal)
    expect(runtime.spawn).not.toHaveBeenCalled()
  } finally { desktop.mockRestore() }
})

const firstLine = '📚'.repeat(72)
it.each([
  { kind: 'new', title: 'Review receipts', nativeName: null, requested: 'Review receipts', result: 'Review receipts' },
  { kind: 'new', title: undefined, nativeName: null, requested: firstLine, result: firstLine },
  { kind: 'new', title: undefined, nativeName: 'Native name', requested: null, result: 'Native name' },
  { kind: 'new', title: 'Rejected name', nativeName: null, requested: 'Rejected name', result: '' },
  { kind: 'resume', title: 'Follow-up', nativeName: null, requested: null, result: '' },
] as const)('reports the native name for a $kind task (requested: $requested, result: $result)', async (testCase) => {
  const cwd = process.cwd()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const server = new JsonRpcLineTransport(stdin, stdout)
  const requests: string[] = []
  const names: unknown[] = []
  const warn = vi.fn()
  server.onRequest(async (method, params) => {
    requests.push(method)
    switch (method) {
      case 'initialize': return {}
      case 'thread/read':
      case 'thread/resume':
      case 'thread/start': return { thread: { id, cwd, updatedAt: 1, name: testCase.nativeName, ephemeral: false } }
      case 'thread/name/set':
        names.push(params)
        if (testCase.title === 'Rejected name') throw new Error('Name refused')
        return {}
      case 'turn/start': return { turn: { ...turn, status: 'completed' } }
      default: throw new Error(`Unexpected request ${method}`)
    }
  })
  server.start()
  const exited = Promise.withResolvers<{ exitCode: number; signal: null }>()
  const runtime = { spawn: vi.fn<SubprocessRuntime['spawn']>(() => ({
    stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: exited.promise,
    terminate() { exited.resolve({ exitCode: 0, signal: null }) }, waitForExit: async () => { await exited.promise; return true },
  })) }
  try {
    const opened = vi.fn<NativeRun['opened']>()
    const target = testCase.kind === 'new' ? { kind: 'new', cwd } as const : { kind: 'resume', id } as const
    const outcome = await new CodexTurns(runtime, process.execPath, undefined, { warn }).run({
      task: { id: taskId, cwd, status: 'running', target: { ...target, source: 'codex', access: 'read-only' },
        supervisor: false, createdAt: 0, prompt: `${firstLine}Extra\nDo not include the diff in the title.`,
        ...(testCase.title && { title: testCase.title }) },
      handoff: testCase.kind === 'resume' ? 'closed' : undefined, signal: new AbortController().signal,
      approve: async () => false, opened, submitted: vi.fn(), controls: vi.fn(), update: vi.fn(),
    })
    expect(outcome).toBe('completed')
    expect(names).toEqual(testCase.requested === null ? [] : [{ threadId: id, name: testCase.requested }])
    expect(requests.filter(method => method.startsWith('turn/'))).toEqual(['turn/start'])
    expect(warn).toHaveBeenCalledTimes(testCase.title === 'Rejected name' ? 1 : 0)
    expect(opened).toHaveBeenCalledExactlyOnceWith({ source: 'codex', id, title: testCase.result, project: cwd, updatedAt: 1000 })
  } finally {
    server.close()
    stdin.destroy()
    stdout.destroy()
  }
})

async function sharedFixture(socket: string, handle?: (method: string, params: Record<string, unknown>) => unknown) {
  const server = createServer()
  const web = new WebSocketServer({ server })
  const connection = Promise.withResolvers<JsonRpcLineTransport>()
  const cwd = process.cwd()
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'initialize') return {}
    if (handle) return handle(method, params)
    if (params.threadId !== id) throw new Error('Unexpected thread')
    if (method === 'thread/read' || method === 'thread/resume')
      return { thread: { id, cwd, updatedAt: 100, status: { type: 'active' } } }
    if (method === 'thread/turns/list') return { data: [turn] }
    if (method === 'turn/steer') return { turnId: turn.id }
    if (method === 'turn/interrupt') return {}
    throw new Error(`Unexpected request ${method}`)
  })
  web.on('connection', (socket) => {
    const input = new PassThrough()
    const output = new Writable({ write(frame, _encoding, callback) { socket.send(String(frame).trimEnd(), callback) } })
    const peer = new JsonRpcLineTransport(input, output)
    output.on('error', () => { peer.close() })
    socket.on('message', (data) => { if (Buffer.isBuffer(data)) input.write(`${data.toString('utf8')}\n`) })
    socket.on('close', () => { peer.close(); input.destroy(); output.destroy() })
    peer.onRequest((method, params) => request(method, params))
    peer.start()
    connection.resolve(peer)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, () => { server.off('error', reject); resolve() })
  })
  const runtime = { spawn: vi.fn<SubprocessRuntime['spawn']>(() => { throw new Error('Unexpected private process') }) }
  const lifetime = new AbortController()
  const exposed = Promise.withResolvers<Parameters<NativeRun['controls']>[0]>()
  const ask = vi.fn<NativeRun['approve']>(async () => true)
  const run = {
    task: { id: taskId, target: { kind: 'resume', source: 'codex', id, access: 'read-only' },
      cwd, supervisor: false, status: 'running', prompt: 'Please summarize the remaining work.', createdAt: 0 },
    handoff: 'shared', signal: lifetime.signal,
    opened: vi.fn(), submitted: vi.fn(), update: vi.fn(), controls: exposed.resolve, approve: ask,
  } satisfies NativeRun
  const close = () => {
    for (const client of web.clients) client.terminate()
    web.close()
    return new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }
  return { adapter: new CodexTurns(runtime, process.execPath, socket, { warn: vi.fn() }), runtime, connection: connection.promise,
    request, ask, run, exposed, lifetime, close }
}

it.skipIf(process.platform === 'win32')('resolves a Codex continuation without fetching any turn history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sa-'))
  const socket = join(directory, 'codex.sock')
  const fixture = await sharedFixture(socket)
  try {
    const source = codexSource(fixture.runtime, process.execPath, socket)
    await expect(source.session(id, fixture.lifetime.signal)).resolves.toMatchObject({ id, project: process.cwd() })
    expect(fixture.request.mock.calls.filter(([method]) => method !== 'initialize')).toEqual([
      ['thread/read', { threadId: id, includeTurns: false }],
    ])
  } finally {
    await fixture.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('only acts on the observed shared turn and detaches without interrupting it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sa-'))
  try {
    const socket = join(directory, 'codex.sock')
    const fixture = await sharedFixture(socket)
    try {
      const job = fixture.adapter.run({ ...fixture.run, task: { ...fixture.run.task, expectedTurnId: turn.id } })
      void job.catch(() => undefined)
      try {
        const controls = await Promise.race([
          fixture.exposed.promise,
          job.then(() => { throw new Error('The shared turn unexpectedly finished') }),
        ])
        const peer = await fixture.connection
        expect(fixture.runtime.spawn).not.toHaveBeenCalled()
        expect(fixture.request.mock.calls).toContainEqual(['initialize', expect.objectContaining({
          capabilities: { experimentalApi: true },
        })])
        expect(fixture.request.mock.calls).toContainEqual(['thread/resume', { threadId: id, excludeTurns: true }])
        expect(fixture.request.mock.calls).toContainEqual(['turn/steer', expect.objectContaining({
          threadId: id, expectedTurnId: turn.id, clientUserMessageId: taskId,
        })])
        await expect(peer.request('item/commandExecution/requestApproval', {
          threadId: id, turnId: 'stale-turn', command: 'unrelated',
        })).resolves.toEqual({ decision: 'decline' })
        expect(fixture.ask).not.toHaveBeenCalled()
        await expect(peer.request('item/commandExecution/requestApproval', {
          threadId: id, turnId: turn.id, command: 'git status',
        })).resolves.toEqual({ decision: 'accept' })
        await controls.steer!('Keep it short.', 'followup')
        expect(fixture.request.mock.calls).toContainEqual(['turn/steer', expect.objectContaining({
          threadId: id, expectedTurnId: turn.id, clientUserMessageId: 'followup',
        })])
      } finally {
        fixture.lifetime.abort()
        await Promise.allSettled([job])
      }
      expect(fixture.request.mock.calls.map(([method]) => method)).not.toContain('turn/interrupt')
      expect(fixture.request.mock.calls.map(([method]) => method)).not.toContain('turn/start')
    } finally {
      await fixture.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('rejects a shared turn that changed after the owner reviewed it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sa-'))
  try {
    const fixture = await sharedFixture(join(directory, 'codex.sock'))
    try {
      expect(await fixture.adapter.currentTurn(id, fixture.run.signal)).toBe(turn.id)
      await expect(fixture.adapter.run({ ...fixture.run, task: { ...fixture.run.task, expectedTurnId: 'ended-turn' } }))
        .rejects.toMatchObject({ reason: 'staleTurn' })
      expect(fixture.run.submitted).not.toHaveBeenCalled()
      expect(fixture.request.mock.calls.map(([method]) => method)).not.toEqual(expect.arrayContaining(['turn/steer']))
      expect(fixture.request.mock.calls.map(([method]) => method)).not.toContain('turn/start')
    } finally { await fixture.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('reads projects, creates managed threads and recovers them on the same configured socket', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sa-'))
  try {
    const cwd = process.cwd(), project = { id: 'native-project', name: 'Native project', roots: [{ path: cwd }] }
    const fixture = await sharedFixture(join(directory, 'codex.sock'), (method) => {
      switch (method) {
        case 'project/list': return { data: [project], nextCursor: null }
        case 'project/read': return { project }
        case 'thread/start': case 'thread/read': case 'thread/resume':
          return { thread: { id, cwd, updatedAt: 1, ephemeral: false, projectId: project.id, name: 'Managed task', status: { type: 'idle' } } }
        case 'thread/turns/list': return { data: [{ ...turn, status: 'completed' }] }
        case 'turn/start': return { turn: { ...turn, status: 'completed' } }
        default: throw new Error(`Unexpected ${method}`)
      }
    })
    try {
      const { adapter, request, run } = fixture, { signal } = run
      const task = { ...run.task, managed: { projectId: project.id, projectName: project.name } }
      await expect(adapter.projects(signal)).resolves.toEqual([{ id: project.id, name: project.name, roots: [cwd] }])
      await expect(adapter.resolveProject({ id: project.id }, directory, signal))
        .resolves.toEqual({ id: project.id, name: project.name, cwd })
      const target = { kind: 'new', source: 'codex', access: 'read-only', cwd } as const
      await expect(adapter.run({ ...run, handoff: undefined, task: { ...task, target } })).resolves.toBe('completed')
      await expect(adapter.verifyManagedIdle(task, signal)).resolves.toBeUndefined()
      await expect(adapter.run({ ...run, handoff: 'closed', task })).resolves.toBe('completed')
      expect(request.mock.calls).toContainEqual(['thread/start', expect.objectContaining({ projectId: project.id, ephemeral: false })])
      expect(request.mock.calls).toContainEqual(['thread/resume', expect.objectContaining({ threadId: id })])
      expect(fixture.runtime.spawn).not.toHaveBeenCalled()
    } finally { await fixture.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('heartbeats only for native activity on the observed turn without logging its payloads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sa-'))
  try {
    const fixture = await sharedFixture(join(directory, 'codex.sock'))
    try {
      const activity = vi.fn(), progress = vi.fn()
      const job = fixture.adapter.run({ ...fixture.run, activity, progress })
      try {
        await Promise.race([fixture.exposed.promise, job.then(() => { throw new Error('Shared turn ended before controls') })])
        const peer = await fixture.connection
        const data = { threadId: id, turnId: turn.id, itemId: 'item', delta: 'private provider output' }
        peer.notify('item/reasoning/textDelta', { ...data, threadId: taskId })
        peer.notify('item/commandExecution/outputDelta', { ...data, turnId: 'other-turn' })
        peer.notify('thread/status/changed', data)
        for (const method of ['item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/commandExecution/outputDelta',
          'item/fileChange/outputDelta', 'item/fileChange/patchUpdated', 'item/mcpToolCall/progress']) peer.notify(method, data)
        peer.notify('item/started', { ...data, item: { type: 'reasoning', id: 'reasoning' } })
        peer.notify('turn/completed', { threadId: id, turn: { ...turn, status: 'completed' } })
        await expect(job).resolves.toBe('completed')
        expect(activity.mock.calls).toEqual(Array.from({ length: 7 }, () => []))
        expect(progress).not.toHaveBeenCalled()
        expect(fixture.run.update).not.toHaveBeenCalled()
      } finally { fixture.lifetime.abort(); await Promise.allSettled([job]) }
    } finally { await fixture.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
