import { matching } from './fixtures/matching.ts'
import { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { editorProfile } from '../../../boot/config-editor/tests/profile-fixture.ts'
import { LocalAnalysis } from '../src/analysis/engine.ts'
import { Config, type DeploymentConfig } from '../src/deployment.ts'
import { registerHttp, sameOrigin } from '../src/app/http.ts'
import type { GovernedMergeRecord } from '../src/app/governed-merge.ts'
import type { Ticket } from '../src/core/index.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SetupError } from '../src/setup.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { LocalWorkbench } from '../src/local/workbench.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { githubKind } from '../src/sources/github.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'

type Handler = (req: unknown, res: unknown, peer?: { principal: { kind: string } }) => Promise<void>
type Headers = Record<string, string | undefined>
type HttpFixture = Partial<Pick<HttpHost, 'governedMerge'>> & {
  context?: Context
  register?: typeof registerHttp
  ready?: Promise<void>
  seed?: (store: Store) => void
  local?: (ctx: Context, store: Store, machine: HttpHost['machine'], lifetime: AbortSignal) => LocalWorkbench
  reads?: Partial<Store['read']>
  engine?: Partial<HttpHost['engine']>
  prompts?: Partial<HttpHost['prompts']>
  settings?: Partial<HttpHost['settings']>
  sessions?: Partial<HttpHost['sessions']>
}
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(fixture: HttpFixture, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = fixture.context ?? new Context()
  ctx.reflect.provide('webServer', {
    host,
    port: 3082,
    register: (route: { handler: Handler }) => {
      handler = route.handler
      return () => {}
    },
  })
  const directory = mkdtempSync(join(tmpdir(), 'superagent-http-'))
  const store = new Store(join(directory, 'db.sqlite'))
  const machine = testMachine({ stateDir: directory })
  const lifetime = new AbortController()
  const local = fixture.local?.(ctx, store, machine, lifetime.signal)
  onTestFinished(async () => {
    lifetime.abort()
    await local?.drain()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  fixture.seed?.(store)
  Object.assign(store.read, fixture.reads)
  const sources = new SourceRegistry(() => store.settings())
  sources.register(githubKind)
  const unavailable = (): never => { throw new Error('Unexpected HTTP fixture operation') }
  const runtime: HttpHost = {
    store,
    ...(local && { local }),
    sources,
    sourceLinks: { entries: unavailable },
    prompts: {
      current: unavailable, version: unavailable, history: unavailable,
      preview: unavailable, save: unavailable, defaultChanged: unavailable,
      ...fixture.prompts,
    },
    sessions: { status: unavailable, notify: () => {}, delivery: async () => 'injected', ...fixture.sessions },
    settings: {
      view: unavailable, save: unavailable, pause: unavailable, sync: unavailable, refreshLabels: unavailable,
      ...fixture.settings,
    },
    engine: {
      stopTicket: unavailable, retryTicket: unavailable, reevaluate: unavailable, unsubscribe: unavailable, dismiss: unavailable,
      ...fixture.engine,
    },
    executor: { activeCount: () => 0 },
    ...(fixture.governedMerge ? { governedMerge: fixture.governedMerge } : {}),
    health: {},
    machine,
    masterId: 'router',
    ready: fixture.ready ?? Promise.resolve(),
    deployment: testDeployment({ stateDir: directory }),
    configured: () => false,
    links: () => channel => sources.link(channel, {}),
    ticketEnvironment: () => [],
    checkSetup: unavailable,
    requestPass: unavailable,
    models: unavailable,
  }
  onTestFinished((fixture.register ?? registerHttp)(ctx, runtime))
  return async (
    method: string,
    path: string,
    body?: unknown,
    headers: Headers = {},
    principal: string | null = 'owner',
  ) => {
    let status = 0,
      text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(
      Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(
        ([, value]) => value !== undefined,
      ),
    )
    const req = {
      method,
      url: `/orchestrator/api/${path}`,
      headers: sent,
      async *[Symbol.asyncIterator]() {
        yield* chunks
      },
    }
    await handler(
      req,
      {
        writeHead: (code: number) => {
          status = code
        },
        end: (data: string) => {
          text = data
        },
      },
      principal === null ? undefined : { principal: { kind: principal } },
    )
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    settings: {
      save: async (...args: unknown[]) => {
        saves.push(args)
        if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
        if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
        if (args[1] === 'refused') throw new SetupError('agentCliUnset')
        if (args[1] === 'broken') throw new Error('disk full')
        return { saved: true, revision: 1, restarting: false, policy_changed: false, context_delivery: 'injected' }
      },
    },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({
    status: 400,
    body: { issues: [{ path: 'maxWorkers' }] },
  })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({
    status: 400,
    body: { setup: { code: 'agentCliUnset', place: 'github' } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({
    status: 500,
    body: { error: 'disk full' },
  })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({
    status: 404,
    body: { error: 'Source not found' },
  })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({
    status: 400,
    body: { error: 'The request body is not JSON' },
  })
})

it("decodes path parameters and parses each route's query", async () => {
  const seen: unknown[] = []
  const call = serve({
    reads: {
      decisions: (filter, offset, limit) => {
        seen.push({ filter, offset, limit })
        return { items: [], more: false }
      },
    },
    engine: {
      unsubscribe: (key: string) => {
        seen.push(key)
        return true
      },
    },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({
    status: 200,
    body: { context_delivery: 'injected' },
  })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({
    status: 200,
    body: { items: [], next_offset: null },
  })
  expect(seen).toEqual([
    'feishu:oc_1:om/root',
    { filter: { kinds: ['accept', 'reopen'], since: matching.any(String) }, offset: 0, limit: 200 },
  ])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [
    { 'x-orchestrator-request': undefined },
    { host: 'evil.example:3082' },
    { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' },
    { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' },
  ]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({
      status: 403,
      body: { error: 'Same-origin management request required' },
    })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('rejects visitor and absent Host identities independently of the Origin', async () => {
  const unsubscribe = () => {
    throw new Error('A visitor reached the management operation')
  }
  const call = serve({ engine: { unsubscribe } })
  for (const principal of [null, 'remote'] as const) {
    expect(await call('POST', 'threads/github%3A1/unsubscribe', undefined, {}, principal)).toEqual({
      status: 403,
      body: { error: 'Host owner access required' },
    })
  }
})

it('reports Feishu as read-only when the profile editor has no owning entry', async () => {
  const call = serve({})
  expect(await call('GET', 'deployment/feishu')).toEqual({ status: 200, body: { enabled: true, writable: false } })
  expect((await call('PUT', 'deployment/feishu', { expected: true, enabled: false })).status).toBe(409)
})

it.each([false, true])('edits only Feishu, sends a response after remount and resets to %s', async (inherited) => {
  const { ctx, row } = await editorProfile()
  const config = inherited ? { enableFeishu: true, localCodexIdleMs: 1000 } : { localCodexIdleMs: 1000 }
  let host: HttpHost
  const call = serve({
    context: ctx,
    ready: new Promise(() => {}),
    register(_ctx, runtime) {
      host = runtime
      return () => {}
    },
  })
  const starts: boolean[] = []
  const describe = vi.fn(() => [...starts])
  ctx.reflect.provide('settings', { describe })
  ctx.loader.builtins.feishu = {
    Config,
    apply(plugin: Context, deployment: DeploymentConfig) {
      const enabled = deployment.enableFeishu
      starts.push(enabled)
      plugin.effect(() => registerHttp(plugin, { ...host, machine: { ...host.machine, enableFeishu: enabled } }))
    },
  }
  await ctx.configEditor.insert({ id: 'feishu', name: 'cordis:feishu', config })
  const route = 'deployment/feishu'
  expect(await call('GET', route)).toEqual({ status: 200, body: { enabled: inherited, writable: true } })
  expect((await call('GET', route, undefined, {}, 'remote')).status).toBe(403)
  const change = { expected: inherited, enabled: !inherited }
  for (const principal of [null, 'remote']) expect((await call('PUT', route, change, {}, principal)).status).toBe(403)
  expect((await call('PUT', route, change, { origin: 'https://example.com' })).status).toBe(403)
  expect((await call('PUT', route, { ...change, localCodexIdleMs: 5000 })).status).toBe(400)
  expect((await call('PUT', route, { enabled: !inherited })).status).toBe(400)
  expect((await call('PUT', route, { ...change, expected: !inherited })).status).toBe(409)
  expect(starts).toEqual([inherited])
  expect(describe).not.toHaveBeenCalled()
  expect(await call('PUT', route, change)).toEqual({ status: 200, body: { enabled: !inherited, restarting: true } })
  expect(describe).toHaveLastReturnedWith([inherited, !inherited])
  expect(await call('GET', route)).toEqual({ status: 200, body: { enabled: !inherited, writable: true } })
  expect(row('feishu').options.config).toEqual({ ...config, enableFeishu: !inherited })
  expect(await call('PUT', route, { expected: !inherited, enabled: !inherited })).toEqual({
    status: 200, body: { enabled: !inherited, restarting: false },
  })
  expect(await call('PUT', route, { expected: !inherited, enabled: null })).toEqual({
    status: 200, body: { enabled: inherited, restarting: true },
  })
  expect(starts).toEqual([inherited, !inherited, inherited])
  expect(describe).toHaveBeenCalledTimes(2)
  expect(row('feishu').options.config).toEqual(config)
})

it('lets the same-origin owner open Codex threads verified by native metadata or a receipt', async () => {
  const id = randomUUID(), threadId = randomUUID()
  const spawn = vi.fn(() => ({ done: Promise.resolve({ exitCode: 0 }) }))
  const call = serve({
    seed: (store) => {
      store.set(KV.local.task(id), { id, createdAt: 1, cwd: '/project', status: 'completed', supervisor: false,
        target: { kind: 'new', source: 'codex', cwd: '/project', access: 'read-only' }, prompt: 'Read the changelog.',
        session: { source: 'codex', id: threadId, title: 'Changelog', updatedAt: 2 } })
    },
    local: (ctx, store, machine, signal) => {
      ctx.reflect.provide('agents', { list: () => [], get: () => undefined })
      ctx.reflect.provide('subprocess', { spawn })
      const unused = (): never => { throw new Error('The settings and open actions do not call a model') }
      const sources = { dsh: unused, claude: unused, agy: unused, codex: () => ({
        list: unused, read: unused, session: async () => ({ source: 'codex' as const, id: threadId, title: 'Changelog', updatedAt: 2 }),
      }) }
      const analysis = new LocalAnalysis(sources, { prepareCall: unused }, store, signal)
      return new LocalWorkbench(ctx, store, analysis, machine, signal)
    },
  })
  const settings = 'local/codex/settings', open = `local/tasks/${id}/open-codex`
  const reference = `local/codex/${threadId}/open`
  for (const principal of [null, 'remote']) {
    expect((await call('PUT', settings, { enabled: true }, {}, principal)).status).toBe(403)
    expect((await call('POST', open, undefined, {}, principal)).status).toBe(403)
    expect((await call('POST', reference, undefined, {}, principal)).status).toBe(403)
  }
  expect((await call('PUT', settings, { enabled: true }, { origin: 'https://example.com' })).status).toBe(403)
  for (const invalid of [{ enabled: 'true' }, { enabled: true, mode: 'always' }, {}])
    expect((await call('PUT', settings, invalid)).status).toBe(400)
  expect((await call('GET', 'local')).body.managedCodex).toBe(false)
  for (const enabled of [true, false]) {
    expect(await call('PUT', settings, { enabled })).toEqual({ status: 200, body: { accepted: true } })
    expect((await call('GET', 'local')).body.managedCodex).toBe(enabled)
  }
  expect((await call('POST', 'local/tasks/not-a-uuid/open-codex')).status).toBe(400)
  expect((await call('POST', `local/tasks/${threadId}/open-codex`)).status).toBe(404)
  expect((await call('POST', reference, undefined, { origin: 'https://example.com' })).status).toBe(403)
  expect((await call('POST', 'local/codex/invalid/open')).status).toBe(400)
  expect((await call('POST', `local/codex/${id}/open`)).body).toEqual({ local: 'sessionUnavailable' })
  expect(spawn).not.toHaveBeenCalled()
  if (process.platform === 'darwin') {
    expect(await call('POST', open)).toEqual({ status: 200, body: { accepted: true } })
    expect(spawn).toHaveBeenCalledExactlyOnceWith(matching.objectContaining({ argv: ['/usr/bin/open', '-b', 'com.openai.codex', `codex://threads/${threadId}`] }))
    expect((await call('POST', reference)).status).toBe(200)
    expect(spawn).toHaveBeenNthCalledWith(2, matching.objectContaining({ argv: ['/usr/bin/open', '-b', 'com.openai.codex', `codex://threads/${threadId}`] }))
  } else {
    expect((await call('POST', open)).body).toEqual({ local: 'codexOpenFailed' })
    expect((await call('POST', reference)).body).toEqual({ local: 'codexOpenFailed' })
    expect(spawn).not.toHaveBeenCalled()
  }
})

it('recognizes the implicit default HTTP port only for its loopback listener', () => {
  const request = { headers: { host: 'localhost', origin: 'http://localhost', 'x-orchestrator-request': '1' } }
  expect(sameOrigin(request, 80)).toBe(true)
  expect(sameOrigin(request, 3082)).toBe(false)
})

it('projects a governed merge waiting on checks only for its own Ticket', async () => {
  const at = '2026-09-22T00:06:00Z',
    head = 'b'.repeat(40)
  const ticket: Ticket = {
    id: 't1',
    title: 'Fix login',
    decisionId: 'd1',
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    mandate: {
      strength: 'explicit',
      policyVersion: 'current',
      actor: { source: 'github', id: 'alice' },
      scope: 'Fix login',
      basis: { via: 'addressed', addressed: 'mention' },
    },
    createdAt: at,
    updatedAt: at,
    origin: { triggerId: 'g1', triggerIds: ['g1'] },
  }
  const record: GovernedMergeRecord = {
    id: 'm1',
    ticketId: 't1',
    repository: 'acme/widgets',
    pullNumber: 42,
    head,
    state: 'awaiting_checks',
    requestedAt: at,
    approvedAt: at,
    reviewer: 'alice',
    reviewId: 101,
    detail: 'Pending GitHub checks.',
  }
  const call = serve({
    seed: (store) => {
      store.tickets.save(ticket)
      store.tickets.save({ ...ticket, id: 't2' })
    },
    governedMerge: { reviewers: ['alice'], forTicket: (id: string) => (id === ticket.id ? [record] : []) },
  })
  const response = await call('GET', 'tickets/t1')
  expect(response.status).toBe(200)
  expect(response.body.governedMerges).toEqual([
    {
      id: 'm1',
      pullNumber: 42,
      pullUrl: 'https://github.com/acme/widgets/pull/42',
      head,
      reviewers: ['alice'],
      approvedAt: at,
      reviewer: 'alice',
      detail: 'Pending GitHub checks.',
      state: 'awaiting_checks',
    },
  ])
  const other = await call('GET', 'tickets/t2')
  expect(other.status).toBe(200)
  expect(other.body.governedMerges).toBeUndefined()
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    prompts: {
      save: () => {
        throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving')
      },
    },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: {
      save: async (...args: unknown[]) => {
        saves.push(args)
        return { saved: true, revision: 1, restarting: false, policy_changed: false, context_delivery: 'injected' }
      },
    },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 })).toEqual({
    status: 409,
    body: { error: 'Prompt version changed to 3; compare the latest version before saving' },
  })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({
    status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` },
  })
  expect(saves).toEqual([])
})
