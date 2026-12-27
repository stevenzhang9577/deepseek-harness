/** Managed project and thread operations through isolated Codex App Server peers. */
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { CodexTurns, withCodex } from '../src/local/codex.ts'
import { bindDesktopProject } from '../src/local/codex-projects.ts'
import type { NativeRun } from '../src/local/native.ts'

const threadId = '7803e5ad-da7d-4105-848e-5d130dd92352'
const otherId = 'a6de854d-a066-409c-9c47-82ac2ec5f5f7'
const signal = new AbortController().signal
const managed = { projectId: 'native-id', projectName: 'Project' }
const turn = { id: 'native-turn', status: 'completed' }
const createParams = z.object({ idempotencyKey: z.string().min(1), name: z.string(), roots: z.array(z.object({ path: z.string() })) })
type Project = { id: string; name: string; roots: { path: string }[] }

async function tempDirectory() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'superagent-codex-')))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  return base
}

function fixture(handle: (method: string, params: Record<string, unknown>, peer: JsonRpcLineTransport) => unknown) {
  const request = vi.fn(handle)
  const spawn = vi.fn<SubprocessRuntime['spawn']>(() => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const server = new JsonRpcLineTransport(stdin, stdout)
    const exited = Promise.withResolvers<{ exitCode: number; signal: null }>()
    server.onRequest(async (method, params) => method === 'initialize' ? {} : request(method, params, server))
    server.start()
    return { stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: exited.promise,
      terminate() { server.close(); stdin.destroy(); stdout.destroy(); exited.resolve({ exitCode: 0, signal: null }) },
      waitForExit: async () => { await exited.promise; return true } }
  })
  return { adapter: new CodexTurns({ spawn }, process.execPath, undefined, { warn: vi.fn() }), request, spawn }
}

function catalog(projects: Project[], beforeFirstPage?: () => Promise<void>) {
  const byKey = new Map<string, Project>()
  return fixture(async (method, params) => {
    if (method === 'project/read') return { project: projects.find(project => project.id === params.projectId) }
    if (method === 'project/list') {
      const index = Number(params.cursor ?? 0)
      const page = { data: projects.slice(index, index + 1), nextCursor: index + 1 < projects.length ? String(index + 1) : null }
      if (!projects.length) await beforeFirstPage?.()
      return page
    }
    if (method !== 'project/create') throw new Error(`Unexpected ${method}`)
    const { idempotencyKey, name, roots } = createParams.parse(params)
    const known = byKey.get(idempotencyKey)
    if (known) return { project: known }
    const project = { id: `project-${projects.length + 1}`, name, roots }
    projects.push(project)
    byKey.set(idempotencyKey, project)
    return { project }
  })
}

function runAt(cwd: string, kind: 'new' | 'resume' = 'new') {
  const target = kind === 'new' ? { kind, cwd } as const : { kind, id: threadId } as const
  return {
    task: { managed, id: '880ebd6c-3fa1-43c0-834c-9be70aaf202d', cwd, createdAt: 1, supervisor: true, status: 'running',
      target: { ...target, source: 'codex', access: 'read-only' }, prompt: 'Review the fixture.' },
    handoff: kind === 'new' ? undefined : 'closed', signal, approve: async () => false,
    opened: vi.fn<NativeRun['opened']>(), submitted: vi.fn(), activity: vi.fn(), update: vi.fn(), controls: vi.fn(),
  } satisfies NativeRun
}

it('lists every native project and resolves only usable registered roots, including aliases', async () => {
  const base = await tempDirectory()
  const first = join(base, 'first'), second = join(base, 'second'), alias = join(base, 'alias'), file = join(base, 'file')
  await Promise.all([mkdir(first), mkdir(second), writeFile(file, '')])
  await symlink(first, alias, 'junction')
  const paths = [join(base, 'missing'), file, alias, first]
  const projects = [{ id: 'one', name: 'Empty', roots: [] },
    { id: 'two', name: '研究 Project', roots: paths.map(path => ({ path })) }]
  const { adapter, request } = catalog(projects)
  await expect(adapter.projects(signal)).resolves.toEqual([{ id: 'one', name: 'Empty', roots: [] },
    { id: 'two', name: '研究 Project', roots: paths }])
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([['project/list', {}], ['project/list', { cursor: '1' }]])
  await expect(adapter.resolveProject({ name: ' 研究 PROJECT ' }, base, signal)).resolves.toEqual({ id: 'two', name: '研究 Project', cwd: first })
  projects[1]!.roots.push({ path: second })
  await expect(adapter.resolveProject({ id: 'two' }, base, signal)).rejects.toMatchObject({ reason: 'projectAmbiguous' })
  await expect(adapter.resolveProject({ id: 'two', root: alias }, base, signal)).resolves.toMatchObject({ cwd: first })
  await expect(adapter.resolveProject({ name: '研究 project', directory: second }, base, signal)).resolves.toMatchObject({ cwd: second })
  await expect(adapter.resolveProject({ id: 'two', root: base }, base, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
  await expect(adapter.resolveProject({ id: 'absent' }, base, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(request.mock.calls.map(([method]) => method)).not.toContain('project/create')
})

it('uses the native ID for a stable workspace even when an empty project is renamed', async () => {
  const base = await tempDirectory()
  const project = { id: '../unsafe/id', name: 'First label', roots: [] }
  const { adapter } = catalog([project])
  const managedBase = join(base, 'managed')
  const original = await adapter.resolveProject({ id: project.id }, managedBase, signal)
  project.name = 'Renamed'
  await expect(adapter.resolveProject({ name: 'renamed' }, managedBase, signal)).resolves.toEqual({ ...original, name: 'Renamed' })
  expect(dirname(original.cwd)).toBe(managedBase)
  expect((await stat(original.cwd)).isDirectory()).toBe(true)
  const otherBase = join(base, 'other')
  await mkdir(otherBase)
  await symlink(managedBase, join(otherBase, basename(original.cwd)), 'junction')
  await expect(adapter.resolveProject({ id: project.id }, otherBase, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
})

it('keeps existing rootless native projects in their original fallback base when the creation base changes', async () => {
  const base = await tempDirectory()
  const existing = { id: 'existing', name: 'Existing', roots: [] }
  const { spawn } = catalog([existing])
  const originalBase = join(base, 'original')
  const newBase = join(base, 'new')
  const adapter = new CodexTurns({ spawn }, process.execPath, undefined, { warn: vi.fn() }, false, originalBase)
  const original = await adapter.resolveProject({ id: existing.id }, originalBase, signal)
  await expect(adapter.resolveProject({ id: existing.id }, newBase, signal)).resolves.toEqual(original)
  const created = await adapter.resolveProject({ name: 'New' }, newBase, signal)
  expect(dirname(original.cwd)).toBe(originalBase)
  expect(dirname(created.cwd)).toBe(newBase)
})

it('coalesces concurrent case variants through a stable native idempotency key and a safe workspace', async () => {
  const base = await tempDirectory()
  const projects: Project[] = []
  let reads = 0
  const concurrent = Promise.withResolvers<undefined>()
  const { adapter, request } = catalog(projects, async () => {
    if (++reads === 2) concurrent.resolve(undefined)
    await concurrent.promise
  })
  const [first, second] = await Promise.all(['../中文/Study', '../中文/STUDY'].map(name => adapter.resolveProject({ name }, base, signal)))
  expect(first).toEqual(second)
  expect(projects).toHaveLength(1)
  expect(projects[0]!.roots).toEqual([{ path: first!.cwd }])
  expect(dirname(first!.cwd)).toBe(base)
  expect(basename(first!.cwd)).toContain('中文')
  expect((await stat(first!.cwd)).isDirectory()).toBe(true)
  const creates = request.mock.calls.filter(([method]) => method === 'project/create').map(([, params]) => params.idempotencyKey)
  expect(creates).toHaveLength(2)
  expect(new Set(creates).size).toBe(1)
  const distinct = await adapter.resolveProject({ name: '../中文 Study' }, base, signal)
  expect(distinct.cwd).not.toBe(first!.cwd)
})

it('rejects ambiguous names, stale registered roots and non-directory explicit paths before creation', async () => {
  const base = await tempDirectory()
  const missing = join(base, 'absent'), file = join(base, 'file')
  await writeFile(file, '')
  const { adapter, request } = catalog([{ id: 'a', name: 'Team', roots: [] }, { id: 'b', name: 'TEAM', roots: [] },
    { id: 'c', name: 'Stale', roots: [{ path: missing }, { path: file }] }])
  await expect(adapter.resolveProject({ name: 'team' }, base, signal)).rejects.toMatchObject({ reason: 'projectAmbiguous' })
  await expect(adapter.resolveProject({ id: 'c' }, base, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
  for (const directory of [file, missing])
    await expect(adapter.resolveProject({ name: 'New', directory }, base, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
  expect(request.mock.calls.map(([method]) => method)).not.toContain('project/create')
  await expect(adapter.resolveProject({ name: 'New', directory: base }, missing, signal)).resolves.toMatchObject({ cwd: base })
  await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('fails when the native cursor repeats, without treating an incomplete project list as empty', async () => {
  const { adapter, request } = fixture(() => ({ data: [], nextCursor: 'same' }))
  await expect(adapter.resolveProject({ name: 'New' }, process.cwd(), signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(request.mock.calls.map(([method]) => method)).toEqual(['project/list', 'project/list'])
})

it('uses the exact desktop-generated legacy key and native root objects to recover the backend ID', async () => {
  const roots = [process.cwd()]
  const desktop = { id: 'local:desktop-issued-id', name: 'Desktop project', roots }
  const native = { id: 'server-issued-id', name: desktop.name, roots: roots.map(path => ({ path })) }
  const { request, spawn } = fixture(() => ({ project: native }))
  await expect(withCodex({ spawn }, process.execPath, signal, peer => bindDesktopProject(peer, desktop, signal)))
    .resolves.toEqual({ id: native.id, name: desktop.name, roots })
  expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([['project/create', {
    idempotencyKey: desktop.id, name: desktop.name, roots: native.roots,
  }]])
})

it.each([
  { projectId: null, ephemeral: false, reason: 'projectUnavailable' },
  { projectId: 'foreign-project', ephemeral: false, reason: 'projectUnavailable' },
  { projectId: managed.projectId, ephemeral: true, reason: 'sessionUnavailable' },
])('submits no work after a new thread reports another project or is ephemeral ($projectId, $ephemeral)', async ({ projectId, ephemeral, reason }) => {
  const cwd = process.cwd(), run = runAt(cwd)
  const { adapter, request } = fixture(() => ({ thread: { id: threadId, cwd, updatedAt: 1, projectId, ephemeral } }))
  await expect(adapter.run(run)).rejects.toMatchObject({ reason })
  expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/start'])
  expect(run.opened).not.toHaveBeenCalled()
})

it('checks a queued managed workspace still resolves to the selected directory before opening a thread', async () => {
  const base = await tempDirectory(), cwd = join(base, 'selected')
  const { adapter, spawn } = fixture(() => { throw new Error('Unexpected native call') })
  await expect(adapter.run(runAt(cwd))).rejects.toMatchObject({ reason: 'badDirectory' })
  await symlink(base, cwd, 'junction')
  await expect(adapter.run(runAt(cwd))).rejects.toMatchObject({ reason: 'badDirectory' })
  expect(spawn).not.toHaveBeenCalled()
})

it.each([
  { read: 'native-id', resume: 'wrong', id: threadId, reason: 'projectUnavailable', expectedResumes: 1 },
  { read: 'wrong', resume: 'native-id', id: threadId, reason: 'projectUnavailable', expectedResumes: 0 },
  { read: 'native-id', resume: 'native-id', id: otherId, reason: 'sessionUnavailable', expectedResumes: 1 },
])('requires the original thread and project on both managed resume receipts ($read, $resume, $id)', async (testCase) => {
  const cwd = process.cwd(), run = runAt(cwd, 'resume')
  const { adapter, request } = fixture((method) => {
    if (method === 'thread/turns/list') return { data: [turn] }
    return { thread: { id: method === 'thread/read' ? threadId : testCase.id, cwd, updatedAt: 1, ephemeral: false,
      status: { type: 'idle' }, projectId: method === 'thread/read' ? testCase.read : testCase.resume } }
  })
  await expect(adapter.run(run)).rejects.toMatchObject({ reason: testCase.reason })
  expect(request.mock.calls.filter(([method]) => method === 'thread/resume')).toHaveLength(testCase.expectedResumes)
  expect(request.mock.calls.map(([method]) => method)).not.toContain('turn/start')
  expect(run.opened).not.toHaveBeenCalled()
})

it.each([
  { state: 'active', latest: 'completed', allowed: false }, { state: 'idle', latest: 'inProgress', allowed: false },
  { state: 'notLoaded', latest: null, allowed: false }, { state: 'idle', latest: 'failed', allowed: true },
  { state: 'notLoaded', latest: 'interrupted', allowed: true }, { state: 'idle', latest: 'completed', allowed: true },
])('checks native idle state and the latest persisted turn before continuing ($state, $latest)', async ({ state, latest, allowed }) => {
  const cwd = process.cwd(), run = runAt(cwd, 'resume')
  const { adapter, request } = fixture((method) => {
    if (method === 'thread/turns/list') return { data: latest === null ? [] : [{ ...turn, status: latest }] }
    if (method === 'turn/start') return { turn }
    return { thread: { id: threadId, cwd, projectId: managed.projectId, updatedAt: 1, ephemeral: false, status: { type: state } } }
  })
  const verification = adapter.verifyManagedIdle(run.task, signal)
  if (allowed) await expect(verification).resolves.toBeUndefined()
  else await expect(verification).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(request.mock.calls.every(([method]) => method === 'thread/read' || method === 'thread/turns/list')).toBe(true)
  if (allowed) await expect(adapter.run(run)).resolves.toBe('completed')
  else await expect(adapter.run(run)).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(allowed ? 1 : 0)
  for (const [, params] of request.mock.calls.filter(([method]) => method === 'thread/turns/list'))
    expect(params).toEqual({ threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' })
})

it('stops before submitting if another native turn starts during managed resume', async () => {
  const cwd = process.cwd(), run = runAt(cwd, 'resume')
  const { adapter } = fixture((method, _params, peer) => {
    if (method === 'thread/turns/list') return { data: [turn] }
    if (method === 'thread/resume') peer.notify('turn/started', { threadId, turn: { id: 'other', status: 'inProgress' } })
    return { thread: { id: threadId, cwd, projectId: managed.projectId, updatedAt: 1, ephemeral: false, status: { type: 'idle' } } }
  })
  await expect(adapter.run(run)).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(run.opened).toHaveBeenCalledOnce()
  expect(run.submitted).not.toHaveBeenCalled()
})

it('retains the verified thread receipt on a failed dispatch and refuses to create a second one from it', async () => {
  const cwd = process.cwd(), run = runAt(cwd)
  let receiptsAtNaming = 0
  const { adapter, request, spawn } = fixture((method) => {
    if (method === 'thread/start') return { thread: { id: threadId, cwd, updatedAt: 1, projectId: managed.projectId, ephemeral: false } }
    if (method === 'thread/name/set') { receiptsAtNaming = run.opened.mock.calls.length; return {} }
    throw new Error('Native turn rejected')
  })
  await expect(adapter.run(run)).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(request.mock.calls[0]?.slice(0, 2)).toEqual(['thread/start', expect.objectContaining({ ephemeral: false, projectId: managed.projectId })])
  const receipt = { source: 'codex' as const, id: threadId, title: run.task.prompt, project: cwd, updatedAt: 1000 }
  expect(receiptsAtNaming).toBe(1)
  expect(run.opened).toHaveBeenLastCalledWith(receipt)
  await expect(adapter.run({ ...run, task: { ...run.task, session: receipt } })).rejects.toMatchObject({ reason: 'sendUnknown' })
  expect(spawn).toHaveBeenCalledOnce()
})
