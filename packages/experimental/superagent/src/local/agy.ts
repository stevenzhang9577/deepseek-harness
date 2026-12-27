/** Antigravity CLI history and owner-reviewed turns over its native ACP connection. */
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import type { AnalysisSession, TranscriptEntry } from '../analysis/contracts.ts'
import { LocalAnalysisError } from '../analysis/errors.ts'
import { object, type HistorySource } from '../analysis/sources.ts'
import { excerptText } from '../analysis/contracts.ts'
import { findLocalCli, LocalError, type NativeResult, type NativeRun } from './native.ts'

const sessionInfo = z.object({
  sessionId: z.uuid(), cwd: z.string().refine(isAbsolute), title: z.string().nullish(),
  updatedAt: z.iso.datetime({ offset: true }).nullish(),
})
const pageSchema = z.object({ sessions: z.array(sessionInfo), nextCursor: z.string().nullish() })
const opened = z.object({ sessionId: z.uuid() })
const permission = z.object({ sessionId: z.uuid(), toolCall: z.object({ title: z.string(), rawInput: z.unknown().optional() }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })) })

async function connect<Value>(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string | undefined, signal: AbortSignal,
  use: (peer: JsonRpcLineTransport) => Promise<Value>): Promise<Value> {
  signal.throwIfAborted()
  const child = runtime.spawn({ argv: [findLocalCli('agy', executable), 'acp', '--sandbox'], cwd: homedir(),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, signal, graceMs: 1000 })
  const closed = child.done.then(() => { throw new LocalError('nativeUnavailable') })
  void closed.catch(() => undefined)
  try {
    child.stderr?.resume()
    if (!child.stdout || !child.stdin) throw new LocalError('nativeUnavailable')
    child.stdin.on('error', () => { child.terminate() })
    const peer = new JsonRpcLineTransport(child.stdout, child.stdin)
    peer.start()
    try {
      const handshake = await Promise.race([closed, peer.request('initialize', { protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'dsh-superagent', version: '1' } }, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))])
      z.object({ protocolVersion: z.literal(1) }).parse(handshake)
      return await Promise.race([closed, use(peer)])
    } finally {
      peer.close()
    }
  } catch (error) {
    if (error instanceof JsonRpcResponseError && error.code === -32000) throw new LocalError('agyLogin', error)
    throw error
  } finally {
    child.terminate()
    await Promise.allSettled([child.waitForExit(AbortSignal.timeout(3000))])
  }
}

async function* pages(peer: JsonRpcLineTransport, signal: AbortSignal) {
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = pageSchema.parse(await peer.request('session/list', cursor ? { cursor } : {}, signal))
    yield { sessions: page.sessions.map((row): AnalysisSession => ({ source: 'agy', id: row.sessionId, project: row.cwd,
      title: row.title ?? '', updatedAt: row.updatedAt ? Date.parse(row.updatedAt) : 0 })), hasMore: !!page.nextCursor }
    cursor = page.nextCursor ?? undefined
    if (cursor && seen.has(cursor)) throw new LocalAnalysisError('sourceUnavailable')
    if (cursor) seen.add(cursor)
  } while (cursor)
}

async function findSession(peer: JsonRpcLineTransport, id: string, signal: AbortSignal) {
  for await (const page of pages(peer, signal)) {
    const session = page.sessions.find(item => item.id === id)
    if (session) return session
  }
  throw new LocalAnalysisError('sessionUnavailable')
}

function messageText(update: Record<string, unknown>): string {
  const content = object(update.content)
  return content.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

/**
 * List native conversations and replay the selected history without submitting a prompt.
 * @param runtime - Owner of the local ACP child.
 * @param executable - Optional configured agy executable.
 * @returns Readers for Antigravity's CLI profile.
 */
export function agySource(runtime: Pick<SubprocessRuntime, 'spawn'>, executable?: string): HistorySource {
  return {
    list: (signal, pinned, all) => connect(runtime, executable, signal, async (peer) => {
      const sessions: AnalysisSession[] = []
      const missing = new Set(pinned)
      let hasMore = false
      for await (const page of pages(peer, signal)) {
        for (const session of page.sessions) {
          const saved = missing.delete(session.id)
          if (all || sessions.length < 250 || saved) sessions.push(session)
          else hasMore = true
        }
        if (!all && sessions.length >= 250 && !missing.size) return { sessions, hasMore: hasMore || page.hasMore }
      }
      return { sessions, hasMore }
    }),
    session: (id, signal) => connect(runtime, executable, signal, peer => findSession(peer, id, signal)),
    read: (id, signal) => connect(runtime, executable, signal, async (peer) => {
      const session = await findSession(peer, id, signal)
      const entries: TranscriptEntry[] = []
      let position = 0
      let partial = false
      peer.onNotification((method, params) => {
        if (method !== 'session/update' || params.sessionId !== id) return
        const update = object(params.update)
        const kind = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_message_chunk' ? 'assistant'
          : update.sessionUpdate === 'tool_call' ? 'tool' : undefined
        const text = kind === 'tool' && typeof update.title === 'string' ? update.title : messageText(update)
        if (!kind || !text) return
        if (text.length > 12_000) partial = true
        entries.push({ anchor: `event-${++position}`, kind, text: excerptText(text, 12_000).text })
        if (entries.length > 500) { entries.shift(); partial = true }
      })
      await peer.request('session/load', { sessionId: id, cwd: session.project, mcpServers: [] }, signal)
      return { session, entries, partial }
    }),
  }
}

/**
 * Run one new or explicitly closed native conversation with Antigravity's terminal sandbox and permission rules.
 * @param runtime - Owner of the ACP child process.
 * @param executable - Optional configured agy executable.
 * @param run - Reviewed task, approval callbacks and lifetime.
 * @returns The native prompt's terminal result.
 */
export function runAgy(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string | undefined, run: NativeRun): Promise<NativeResult> {
  const { task, signal } = run
  if (task.target.access !== 'agy-native') throw new LocalError('requestConflict')
  return connect(runtime, executable, signal, async (peer) => {
    const params = { cwd: task.cwd, mcpServers: [] }
    const setup = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    let id: string
    if (task.target.kind === 'resume') {
      if (run.handoff !== 'closed') throw new LocalError('handoffRequired')
      id = task.target.id
      await peer.request('session/resume', { ...params, sessionId: id }, setup)
    } else {
      id = opened.parse(await peer.request('session/new', params, setup)).sessionId
    }
    run.opened({ source: 'agy', id, project: task.cwd, title: task.title ?? task.prompt.slice(0, 72), updatedAt: Date.now() })
    let response = ''
    peer.onNotification((method, params) => {
      if (method !== 'session/update' || params.sessionId !== id) return
      const update = object(params.update)
      if (update.sessionUpdate === 'agent_message_chunk') {
        response = excerptText(response + messageText(update), 32_000).text
        run.update(response)
      } else if (update.sessionUpdate === 'tool_call' && typeof update.title === 'string') run.progress?.('message', update.title)
    })
    peer.onRequest(async (method, params) => {
      if (method !== 'session/request_permission') throw new LocalError('requestConflict')
      const request = permission.parse(params)
      const once = request.options.find(option => option.kind === 'allow_once')
      const detail = JSON.stringify(request.toolCall.rawInput ?? request.toolCall.title, null, 2)
      return { outcome: request.sessionId === id && once && detail.length <= 12_000
        && await run.approve(request.toolCall.title, detail, signal)
        ? { outcome: 'selected', optionId: once.optionId } : { outcome: 'cancelled' } }
    })
    run.submitted()
    const prompt = peer.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: task.prompt }] }, signal)
    run.controls({ shared: false, interrupt() {
      peer.notify('session/cancel', { sessionId: id })
      return Promise.resolve()
    } })
    const reason = z.object({ stopReason: z.string() }).parse(await prompt).stopReason
    // Antigravity can end a turn normally when it displays its account verification notice.
    if (reason === 'end_turn' && response.length < 32_000 && response.trim() === '⚠ Verification Required') return 'failed'
    return reason === 'end_turn' ? 'completed' : reason === 'cancelled' ? 'stopped' : 'failed'
  })
}
