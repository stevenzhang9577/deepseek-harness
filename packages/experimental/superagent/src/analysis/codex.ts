/** Metadata and committed turns from the installed Codex App Server over stdio. */
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { z } from 'zod'
import type { AnalysisSession, TranscriptEntry } from './contracts.ts'
import { LocalAnalysisError } from './errors.ts'
import { externalText, object, type HistorySource } from './sources.ts'
import { withCodex } from '../local/codex.ts'
import type { BoardSession } from '../local/board-types.ts'

const CATALOG_LIMIT = 150
const TURN_LIMIT = 48
const threadSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  preview: z.string().default(''),
  cwd: z.string().optional(),
  updatedAt: z.number().int().nonnegative(),
  parentThreadId: z.string().nullish(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }).optional(),
})
const pageSchema = <Value extends z.ZodType>(value: Value) =>
  z.object({ data: z.array(value), nextCursor: z.string().nullish() })
const itemSchema = z.looseObject({ id: z.string(), type: z.string() })
const turnSchema = z.object({ id: z.string(), status: z.string(), items: z.array(itemSchema),
  startedAt: z.number().nullish(), completedAt: z.number().nullish() })

function sessionOf(thread: z.infer<typeof threadSchema>): AnalysisSession {
  return { source: 'codex', id: thread.id, title: thread.name || thread.preview, updatedAt: thread.updatedAt * 1000,
    ...(thread.cwd ? { project: thread.cwd } : {}) }
}

async function* threadPages(peer: JsonRpcLineTransport, archived: boolean, signal: AbortSignal) {
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = pageSchema(threadSchema).parse(await peer.request('thread/list', {
      archived, limit: CATALOG_LIMIT, sortKey: 'updated_at', modelProviders: [], useStateDbOnly: true, ...(cursor && { cursor }),
    }, signal))
    yield page
    cursor = page.nextCursor ?? undefined
    if (cursor && cursors.has(cursor)) throw new LocalAnalysisError('sourceUnavailable')
    if (cursor) cursors.add(cursor)
  } while (cursor)
}

/**
 * Read the interactive Codex directory, including archived conversations and observable live state.
 * @param runtime - Local subprocess owner.
 * @param configured - Selected Codex CLI.
 * @param socket - Shared App Server when configured.
 * @param signal - Directory refresh lifetime.
 * @returns Top-level native sessions across all pages.
 */
export function boardCodexSessions(runtime: SubprocessRuntime, configured: string | undefined, socket: string | undefined,
  signal: AbortSignal): Promise<readonly BoardSession[]> {
  return withCodex(runtime, configured, signal, async (peer) => {
    const rows = new Map<string, BoardSession>()
    for (const archived of [false, true]) {
      for await (const page of threadPages(peer, archived, signal)) {
        for (const thread of page.data) {
          if (thread.parentThreadId || rows.has(thread.id)) continue
          const waiting = thread.status?.activeFlags?.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')
          rows.set(thread.id, { ...sessionOf(thread), archived,
            state: thread.status?.type === 'active' ? waiting ? 'waiting' : 'running' : 'recent' })
        }
      }
    }
    return [...rows.values()]
  }, socket)
}

/**
 * Map visible historical items to analysis evidence.
 * @param turns - App Server results, oldest first.
 * @returns ordered entries.
 */
export function codexEntries(turns: readonly z.infer<typeof turnSchema>[]): TranscriptEntry[] {
  return turns.flatMap((turn) => {
    const at = turn.startedAt == null ? {} : { at: turn.startedAt * 1000 }
    const entries = turn.items.flatMap((item): TranscriptEntry[] => {
      const location = { anchor: `${turn.id}:${item.id}`, ...at }
      switch (item.type) {
        case 'userMessage': return [{ ...location, kind: 'user', text: externalText(item.content) }]
        case 'agentMessage': return typeof item.text === 'string' ? [{ ...location, kind: 'assistant', text: item.text }] : []
        case 'commandExecution': {
          const status = typeof item.status === 'string' ? item.status : ''
          const exit = typeof item.exitCode === 'number' ? `exit ${item.exitCode}` : ''
          const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
          return [{ ...location, kind: 'tool', text: [
            ['Command', status, exit].filter(Boolean).join(' · '), output,
          ].filter(Boolean).join('\n') }]
        }
        case 'mcpToolCall':
        case 'dynamicToolCall':
        case 'fileChange':
        case 'webSearch': {
          const result = object(item.result)
          const output = externalText(result.content ?? item.contentItems)
          const label = typeof item.tool === 'string' ? item.tool : item.type
          const status = typeof item.status === 'string' ? item.status : ''
          return [{ ...location, kind: 'tool', text: [
            [label, status].filter(Boolean).join(' · '), output,
          ].filter(Boolean).join('\n') }]
        }
        default: return []
      }
    })
    if (turn.status !== 'completed') entries.push({ anchor: turn.id, kind: 'status', ...at, text: `Turn: ${turn.status}` })
    return entries
  })
}

async function metadata(peer: JsonRpcLineTransport, id: string, signal: AbortSignal) {
  const result = await peer.request('thread/read', { threadId: id, includeTurns: false }, signal)
  const { thread } = z.object({ thread: threadSchema }).parse(result)
  if (thread.id !== id) throw new LocalAnalysisError('sessionUnavailable')
  return sessionOf(thread)
}

/**
 * Read Codex history using the installed CLI.
 * @param runtime - Host subprocess owner.
 * @param configured - optional path to the Codex CLI.
 * @param socket - Shared Codex server that owns this profile's workbench catalog, when configured.
 * @returns local history readers.
 */
export function codexSource(runtime: Pick<SubprocessRuntime, 'spawn'>, configured: string | undefined, socket?: string): HistorySource {
  return {
    list: (signal, _pinned, all) => withCodex(runtime, configured, signal, async (peer) => {
      const sessions = new Map<string, AnalysisSession>()
      let hasMore = false
      for (const archived of [false, true]) {
        for await (const page of threadPages(peer, archived, signal)) {
          for (const thread of page.data) sessions.set(thread.id, sessionOf(thread))
          if (!all) {
            hasMore ||= !!page.nextCursor
            break
          }
        }
      }
      return { sessions: [...sessions.values()].sort((left, right) => right.updatedAt - left.updatedAt), hasMore }
    }, socket),
    async session(id, signal) {
      if (!z.uuid().safeParse(id).success) throw new LocalAnalysisError('sessionUnavailable')
      return withCodex(runtime, configured, signal, peer => metadata(peer, id, signal), socket)
    },
    async read(id, signal) {
      if (!z.uuid().safeParse(id).success) throw new LocalAnalysisError('sessionUnavailable')
      return withCodex(runtime, configured, signal, async (peer) => {
        const [session, history] = await Promise.all([
          metadata(peer, id, signal),
          peer.request('thread/turns/list', { threadId: id, limit: TURN_LIMIT, sortDirection: 'desc', itemsView: 'full' }, signal),
        ])
        const { data, nextCursor } = pageSchema(turnSchema).parse(history)
        const first = nextCursor ? pageSchema(turnSchema).parse(await peer.request('thread/turns/list', {
          threadId: id, limit: 2, sortDirection: 'asc', itemsView: 'full',
        }, signal)).data : []
        const newest = [...data].reverse()
        const combined = [...first.filter(turn => !newest.some(found => found.id === turn.id)), ...newest]
        return { session, entries: codexEntries(combined), partial: !!nextCursor }
      }, socket)
    },
  }
}
