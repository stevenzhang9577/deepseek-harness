/** Loopback-only management HTTP routes for the Desktop and Web panels. */
import { requireValue } from '../core/errors.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  THREAD_FILTERS,
  TICKET_FILTERS,
  type Api,
  type ApiResponse,
  type GovernedMergeView,
  type RouteParams,
} from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import {
  PromptConflict,
  SKILL_NAME,
  SKILL_PREFIX,
  TEAM_SECTIONS,
  builtInBase,
  builtInParts,
  defaultPrompts,
  savePrompts,
  type Prompts,
} from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import { githubPage } from '../sources/github-trigger.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import type { GovernedMerge } from './governed-merge.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { externalSourceSchema, previewRequestSchema, sessionRefSchema } from '../analysis/contracts.ts'
import type { LocalAnalysis } from '../analysis/engine.ts'
import { LocalAnalysisError } from '../analysis/errors.ts'
import { handoffSchema, localPrompt, startSchema } from '../local/contracts.ts'
import { boardKeySchema, boardQuerySchema, idleDaysSchema, terminalProcessSchema } from '../local/board-types.ts'
import { BoardPages } from '../local/board.ts'
import { LocalError } from '../local/native.ts'
import type { LocalWorkbench } from '../local/workbench.ts'

export interface HttpHost {
  readonly analysis?: LocalAnalysis
  readonly local?: LocalWorkbench
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly governedMerge?: Pick<GovernedMerge, 'forTicket' | 'reviewers'>
  reconcileMerge?(ticketId: string, operationId: string): ReturnType<GovernedMerge['reconcileOperation']>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing error whose status and message registerHttp returns to the panel.
 */
class RouteError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message)
  }
}
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0
  const chunks: Uint8Array[] = []
  for await (const chunk of req) {
    const data: unknown = chunk
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
      throw new RouteError(400, 'The request body contains invalid data')
    }
    const bytes = typeof data === 'string' ? Buffer.from(data) : data
    size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return body
  } catch {
    throw new RouteError(400, 'The request body is not JSON')
  }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  const implicitHttpPort = port === 80 && (host === '127.0.0.1' || host === 'localhost')
  if (!implicitHttpPort && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return (
    req.headers['x-orchestrator-request'] === '1' &&
    (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
  )
}

/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof LocalAnalysisError) {
    const status = error.reason === 'reportMissing' ? 404 : error.reason === 'analysisBusy' ? 409 : 422
    return [status, { error: error.message, analysis: error.reason }]
  }
  if (error instanceof LocalError) {
    const status = error.reason === 'notFound' ? 404 : error.reason === 'nativeUnavailable' ? 422 : 409
    return [status, { local: error.reason }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError)
    return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView(machine: Machine) {
  const localClaudeModel = machine.localClaudeModel.get()
  return {
    stateDir: machine.stateDir,
    promptMaxChars: machine.promptMaxChars.get(),
    admissionContextMaxPages: machine.admissionContextMaxPages.get(),
    admissionContextTimeoutMs: machine.admissionContextTimeoutMs.get(),
    localCodexProjectRoot: machine.localCodexProjectRoot.get(),
    localCodexIdleMs: machine.localCodexIdleMs.get(),
    localClaudeUseUserConnection: machine.localClaudeUseUserConnection.get(),
    ...(localClaudeModel === undefined ? {} : { localClaudeModel }),
  }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine),
    problem: runtime.setupProblem ?? null,
    feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved
      ? {
        repository: resolved.repository,
        agent: resolved.github.login,
        feishu: resolved.feishu
          ? {
            appId: resolved.feishu.appId,
            brand: resolved.feishu.brand,
            botId: resolved.feishu.botId,
            name: resolved.feishu.name,
          }
          : null,
      }
      : null,
  }
}
/**
 * Build the `/orchestrator/api/state` response consumed by the management panel.
 */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return {
    setup: setupView(runtime),
    load: {
      ...executorLoad(runtime.store, runtime.executor.activeCount()),
      maxWorkers: settings.executor.maxWorkers,
    },
    masterId: runtime.masterId,
    paused: settings.paused,
    health: runtime.health,
  }
}
const views = (runtime: HttpHost): ViewHost => ({
  store: runtime.store,
  sources: runtime.sources,
  links: runtime.links(),
})
const setupState = (runtime: HttpHost): SetupState => ({
  deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem,
  feishuProblem: runtime.feishuProblem,
})
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id),
    ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  const merge = runtime.governedMerge
  const governedMerges = merge?.forTicket(id).map(
    (record): GovernedMergeView => ({
      id: record.id,
      pullNumber: record.pullNumber,
      pullUrl: githubPage(record.repository, record.pullNumber, true),
      head: record.head,
      reviewers: merge.reviewers,
      state: record.state,
      ...(record.reviewer === undefined ? {} : { reviewer: record.reviewer }),
      ...(record.approvedAt === undefined ? {} : { approvedAt: record.approvedAt }),
      ...(record.detail === undefined ? {} : { detail: record.detail }),
    }),
  )
  return {
    ...detail,
    environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [],
    ...(governedMerges?.length ? { governedMerges } : {}),
  }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown =
    revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({
    key,
    ...part,
    base: builtInBase(part.text),
  }))
  return {
    masterId: runtime.masterId,
    current: shown,
    defaults: defaultPrompts(),
    sections: TEAM_SECTIONS,
    skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills),
    skillPrefix: SKILL_PREFIX,
    parts,
    defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(),
    ...runtime.prompts.history(offset),
  }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>
  query: Record<string, string>
  body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) =>
  z.coerce
    .number()
    .int()
    .positive()
    .catch(fallback)
    .transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({
  filter: z.enum(THREAD_FILTERS).catch('subscribed'),
  offset,
  limit: limit(20, 1000),
})
const ThreadQuery = z.object({
  limit: limit(50, 100),
  before: z.string().optional(),
  around: z.string().optional(),
})
const DecisionsQuery = z.object({
  kind: z.string().default(''),
  window: z.literal('24h').optional().catch(undefined),
  offset,
  limit: limit(30, 200),
})
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
const FeishuSaveRequest = z.strictObject({ enabled: z.boolean().nullable(), expected: z.boolean() })
const FeishuConfig = z.object({ enableFeishu: z.boolean() })

function routes(ctx: Context, runtime: HttpHost): Routes {
  const boardPages = new BoardPages()
  const { store } = runtime
  const entry = ctx.fiber.entry
  const analysis = () => {
    if (!runtime.analysis) throw new LocalAnalysisError('sourceUnavailable')
    return runtime.analysis
  }
  const local = () => {
    if (!runtime.local) throw new LocalError('nativeUnavailable')
    return runtime.local
  }
  const ticket = (id: string) => {
    if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found')
    return id
  }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) =>
    input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET local': () => local().view(),
    'PUT local/codex/settings': async (input) => {
      const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await input.body(512))
      local().setManagedCodex(enabled)
      return { accepted: true }
    },
    'GET local/board': () => local().boardView(),
    'POST local/codex/:id/open': async (input) => {
      await local().openCodexReference(z.uuid().parse(input.params.id))
      return { accepted: true }
    },
    'POST local/board': async input => boardPages.read(local().boardView(), boardQuerySchema.parse(await input.body(32_768))),
    'GET local/board/codex/:id/turn': async input => ({ turnId: await local().sharedTurn(z.uuid().parse(input.params.id)) }),
    'POST local/board/claude/:id/attach': async (input) => {
      await local().attachClaude(z.uuid().parse(input.params.id), terminalProcessSchema.parse(await input.body(512)))
      return { accepted: true }
    },
    'GET local/board/tasks/:id': input => local().selectedTask(z.uuid().parse(input.params.id)),
    'PUT local/board/settings': async (input) => {
      const { days } = z.object({ days: idleDaysSchema }).strict().parse(await input.body(512))
      local().board.setDays(days)
      return { accepted: true }
    },
    'PUT local/board/placement': async (input) => {
      const { key, later } = z.object({ key: boardKeySchema, later: z.boolean() }).strict().parse(await input.body(1024))
      local().board.setLater(key, later)
      return { accepted: true }
    },
    'POST local/questions/:id': async (input) => {
      const { replies } = z.object({ replies: z.record(z.string().max(128), localPrompt) }).strict().parse(await input.body(96_000))
      local().answer(z.uuid().parse(input.params.id), replies)
      return { accepted: true }
    },
    'POST local/message': async (input) => {
      const { id, text } = z.object({ id: z.uuid(), text: localPrompt }).strict().parse(await input.body(96_000))
      return local().send(id, text)
    },
    'POST local/stop': () => {
      local().chat.stop()
      return { accepted: true }
    },
    'POST local/tasks': async input => local().start(startSchema.parse(await input.body(96_000))),
    'POST local/tasks/:id/dispatch': async (input) => {
      const { handoff, prompt, separate } = z.object({ handoff: handoffSchema.optional(), prompt: localPrompt.optional(),
        separate: z.literal(true).optional() }).strict().parse(await input.body(96_000))
      return local().approveDraft(z.uuid().parse(input.params.id), handoff, prompt, separate)
    },
    'POST local/tasks/:id/append': async (input) => {
      const { to, prompt } = z.object({ to: z.uuid(), prompt: localPrompt }).strict().parse(await input.body(96_000))
      return local().appendDraft(z.uuid().parse(input.params.id), to, prompt)
    },
    'POST local/tasks/:id/steer': async (input) => {
      const { requestId, text } = z.object({ requestId: z.uuid(), text: localPrompt }).strict().parse(await input.body(96_000))
      await local().steer(z.uuid().parse(input.params.id), requestId, text)
      return { accepted: true }
    },
    'POST local/tasks/:id/return': async (input) => {
      const { requestId, text } = z.object({ requestId: z.uuid(), text: localPrompt }).strict().parse(await input.body(96_000))
      return local().returnToDsh(z.uuid().parse(input.params.id), requestId, text)
    },
    'POST local/tasks/:id/open-codex': async (input) => {
      await local().openCodexThread(z.uuid().parse(input.params.id))
      return { accepted: true }
    },
    'POST local/tasks/:id/stop': async (input) => {
      await local().stop(z.uuid().parse(input.params.id))
      return { accepted: true }
    },
    'POST local/tasks/:id/release': (input) => {
      local().release(z.uuid().parse(input.params.id))
      return { accepted: true }
    },
    'POST local/approvals/:id': async (input) => {
      const { accepted } = z.object({ accepted: z.boolean() }).strict().parse(await input.body(512))
      local().decide(z.uuid().parse(input.params.id), accepted)
      return { accepted: true }
    },
    'GET analysis/catalog': input => analysis().list(externalSourceSchema.parse(input.query.source), undefined,
      z.literal('all').optional().parse(input.query.scope) === 'all'),
    'GET analysis/session': input => analysis().read(sessionRefSchema.parse(input.query)),
    'GET analysis/reports': () => analysis().recent(),
    'GET analysis/reports/:id': input => analysis().report(z.uuid().parse(input.params.id)),
    'POST analysis/preview': async input => analysis().preview(previewRequestSchema.parse(await input.body(16_384))),
    'POST analysis/run': async (input) => {
      const { previewId } = z.object({ previewId: z.uuid() }).strict().parse(await input.body(1024))
      return analysis().analyze(previewId)
    },
    'GET state': () => stateView(runtime),
    'GET overview': () =>
      overview(
        views(runtime),
        runtime.health,
        policyVersion(store.settings()),
        executorLoad(store, runtime.executor.activeCount()),
        runtime.setupProblem ?? runtime.feishuProblem,
      ),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () =>
      settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'GET deployment/feishu': () => ({
      enabled: runtime.machine.enableFeishu ?? false,
      writable: entry !== undefined && (ctx.get('configEditor')?.entries().includes(entry) ?? false),
    }),
    'PUT deployment/feishu': async ({ body }) => {
      const { enabled, expected } = FeishuSaveRequest.parse(await body(512))
      const editor = ctx.get('configEditor')
      if (entry === undefined || editor === undefined || !editor.entries().includes(entry))
        throw new RouteError(409, 'Feishu configuration cannot be edited in this profile')
      const forms = ctx.get('settings')
      const requestConfig = entry.fiber?.effectiveConfig
      let previousConfig = requestConfig
      try {
        await editor.edit(entry, (current, inherited) => {
          // The editor synchronizes the Loader with disk under its lock before invoking this callback.
          previousConfig = entry.fiber?.effectiveConfig
          if (FeishuConfig.parse(previousConfig).enableFeishu !== expected)
            throw new RouteError(409, 'Feishu configuration changed. Reload before saving.')
          const next = { ...current }
          if (enabled !== null) next.enableFeishu = enabled
          else if (Object.hasOwn(inherited, 'enableFeishu')) next.enableFeishu = inherited.enableFeishu
          else delete next.enableFeishu
          return next
        })
      } finally {
        // During a remount the forms service may have observed the temporarily inactive entry.
        // Refresh after reconciliation, including after a rejected edit that rolled back.
        if (requestConfig !== entry.fiber?.effectiveConfig) {
          try {
            forms?.describe()
          } catch (error) {
            ctx.logger.error('dsh-superagent could not refresh configuration forms: %s', String(error))
          }
        }
      }
      const appliedConfig = entry.fiber?.effectiveConfig
      return { enabled: FeishuConfig.parse(appliedConfig).enableFeishu, restarting: previousConfig !== appliedConfig }
    },
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return {
        removed,
        thread: params.key,
        context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`),
      }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => {
      runtime.engine.dismiss(params.id)
      return { dismissed: true }
    },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => {
      const id = ticket(params.id)
      runtime.engine.retryTicket(id)
      return { retried: true }
    },
    'POST tickets/:id/stop': ({ params }) => {
      const id = ticket(params.id)
      runtime.engine.stopTicket(id)
      return { stopped: true }
    },
    'POST tickets/:id/merges/:operation/reconcile': async ({ params }) => {
      const id = ticket(params.id)
      const record = await runtime.reconcileMerge?.(id, params.operation)
      if (!record) throw new RouteError(404, 'Merge request not found')
      return { state: record.state }
    },
    'POST executor/pause': async ({ body }) =>
      runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known =
        !block.startsWith('source:') ||
        runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => {
      runtime.checkSetup()
      return { restarting: true }
    },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => {
      const { revision, offset } = PromptsQuery.parse(query)
      return promptsView(runtime, revision, offset)
    },
    'PUT prompts': async (input) => {
      const request = z
        .object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() })
        .parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new RouteError(400, 'A path segment has a malformed escape')
  }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits =
      pattern.length === segments.length &&
      pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => {
      if (part.startsWith(':')) params[part.slice(1)] = decoded(requireValue(segments[index]))
    })
    return { run: run as (input: Input<keyof Api>) => unknown, params,
      waitForStartup: path !== 'local' && !path.startsWith('local/') && !path.startsWith('analysis/')
        && path !== 'deployment/feishu' && route !== 'GET models' }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(ctx, runtime)
  const disposers = [
    ctx.webServer.register({
      kind: 'prefix',
      path: '/orchestrator',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          json(res, 403, { error: 'Host owner access required' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (!url.pathname.startsWith('/orchestrator/api/')) {
          res.writeHead(404)
          res.end()
          return
        }
        const port = ctx.webServer.port
        if (port === undefined || !sameOrigin(req, port)) {
          json(res, 403, { error: 'Same-origin management request required' })
          return
        }
        try {
          const route = match(
            table,
            req.method ?? 'GET',
            url.pathname.slice('/orchestrator/api/'.length).split('/'),
          )
          if (!route) throw new RouteError(404, 'Unknown operation')
          if (route.waitForStartup) await runtime.ready
          const query = Object.fromEntries(url.searchParams)
          json(
            res,
            200,
            await route.run({ params: route.params, query, body: maxBytes => readBody(req, maxBytes) }),
          )
        } catch (error) {
          json(res, ...failure(error))
        }
      },
    }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
