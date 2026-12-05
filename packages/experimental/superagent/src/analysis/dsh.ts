/** Reads DSH transcripts through the live-preferred session query service. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { AnalysisSession, TranscriptEntry } from './contracts.ts'
import type { HistoryReader } from './sources.ts'

const titleOf = (events: readonly SessionEvent[]) => events.findLast(event => event.type === 'session/title')?.data.title
const inputText = (content: readonly ContentBlock[]) =>
  content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')

/**
 * Normalize the finished events that can substantiate a finding.
 * @param events - one logical log.
 * @returns chronological evidence.
 */
export function dshEntries(events: readonly SessionEvent[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  const calls = new Map<string, string>()
  let turn: number | undefined
  for (const event of events) {
    const location = { anchor: String(event.seq), at: event.time, ...(turn === undefined ? {} : { turn }) }
    switch (event.type) {
      case 'turn/start':
        turn = event.data.turn
        break
      case 'turn/end':
        if (event.data.reason.kind !== 'completed') {
          const reason = event.data.reason
          const text = reason.kind === 'error' ? `Turn failed: ${reason.error.code}\n${reason.error.message}` : `Turn ended: ${reason.kind}`
          entries.push({ ...location, kind: 'status', text })
        }
        turn = undefined
        break
      case 'user/message':
        if (event.surfaceOp === 'append' && event.data.source.kind === 'user')
          entries.push({ ...location, kind: 'user', text: inputText(event.data.content) })
        break
      case 'assistant/message':
        if (event.surfaceOp === 'append')
          entries.push({ ...location, kind: 'assistant', text: inputText(event.data.message.content) })
        break
      case 'tool/call':
        calls.set(event.data.callId, event.data.name)
        entries.push({ ...location, kind: 'tool', text: `Called ${event.data.name}` })
        break
      case 'tool/result':
        if (event.surfaceOp === 'append') {
          const { message, error } = event.data
          const status = message.isError ? `Failed${error ? ` (${error.code})` : ''}` : 'Returned'
          const output = inputText(message.content)
          const name = calls.get(message.toolCallId) ?? 'tool'
          entries.push({ ...location, kind: 'tool', text: [ `${name}: ${status}`, error?.reason, output ].filter(Boolean).join('\n') })
        }
        break
      default:
        break
    }
  }
  return entries.filter(entry => entry.text.trim() !== '')
}

/**
 * Adapt the current DSH Host's session query service.
 * @param query - session query service in the current Host.
 * @returns a reader for visible committed entries.
 */
export function dshSource(query: SessionQueryEngine): HistoryReader {
  return {
    async read(id, signal) {
      const { session, events } = await query.readSession(brandString<SessionId>(id))
      signal.throwIfAborted()
      const metadata: AnalysisSession = {
        source: 'dsh', id: session.id, title: titleOf(events) ?? '',
        ...(session.cwd ? { project: session.cwd } : {}), updatedAt: events.at(-1)?.time ?? session.createdAt,
      }
      return { session: metadata, entries: dshEntries(events), partial: false }
    },
  }
}
