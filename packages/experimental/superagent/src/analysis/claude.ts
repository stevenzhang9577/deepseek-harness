/** Claude Code history through the Agent SDK's disk-only session readers. */
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { AnalysisSession, TranscriptEntry } from './contracts.ts'
import { LocalAnalysisError } from './errors.ts'
import { externalText, object, type HistorySource } from './sources.ts'

const CATALOG_LIMIT = 250
const MESSAGE_LIMIT = 1400
const sdk = () => import('@anthropic-ai/claude-agent-sdk')

function sessionOf(info: SDKSessionInfo): AnalysisSession {
  return {
    source: 'claude', id: info.sessionId, title: info.customTitle ?? info.summary,
    updatedAt: info.lastModified, ...(info.cwd ? { project: info.cwd } : {}),
  }
}

async function lookup(id: string, signal: AbortSignal) {
  if (!z.uuid().safeParse(id).success) throw new LocalAnalysisError('sessionUnavailable')
  const info = await (await sdk()).getSessionInfo(id)
  signal.throwIfAborted()
  return info && sessionOf(info)
}

async function session(id: string, signal: AbortSignal) {
  const selected = await lookup(id, signal)
  if (!selected) throw new LocalAnalysisError('sessionUnavailable')
  return selected
}

/**
 * Map historical messages to visible text and tool facts.
 * @param messages - chronological SDK transcript.
 * @returns entries with original message positions.
 */
export function claudeEntries(messages: readonly SessionMessage[]): TranscriptEntry[] {
  const toolNames = new Map<string, string>()
  return messages.flatMap(({ uuid, type, message }) => {
    if (type === 'system') return []
    const { content } = object(message)
    if (typeof content === 'string') return [{ anchor: uuid, kind: type, text: content }]
    if (!Array.isArray(content)) return []
    return content.flatMap((block: unknown, index): TranscriptEntry[] => {
      const value = object(block)
      const anchor = `${uuid}:${index}`
      if (value.type === 'text' && typeof value.text === 'string')
        return [{ anchor, kind: type, text: value.text }]
      if (value.type === 'tool_use' && typeof value.name === 'string') {
        if (typeof value.id === 'string') toolNames.set(value.id, value.name)
        return [{ anchor, kind: 'tool', text: `Called ${value.name}` }]
      }
      if (value.type === 'tool_result') {
        const name = typeof value.tool_use_id === 'string' ? toolNames.get(value.tool_use_id) : undefined
        const status = `${name ?? 'Tool'} ${value.is_error === true ? 'failed' : 'returned'}`
        return [{ anchor, kind: 'tool', text: [status, externalText(value.content)].filter(Boolean).join('\n') }]
      }
      return []
    })
  })
}

/**
 * Access Claude Code's local session history.
 * @returns SDK readers which start no Claude turn.
 */
export function claudeSource(): HistorySource {
  return {
    async list(signal, pinned = [], all = false) {
      const recent = await (await sdk()).listSessions(all ? {} : { limit: CATALOG_LIMIT + 1 })
      signal.throwIfAborted()
      if (all) return { sessions: recent.map(sessionOf), hasMore: false }
      const sessions = recent.slice(0, CATALOG_LIMIT).map(sessionOf)
      const hasMore = recent.length > CATALOG_LIMIT
      if (hasMore && pinned.length) {
        const missing = new Set(pinned)
        for (const item of sessions) missing.delete(item.id)
        for (const id of missing) {
          const saved = await lookup(id, signal)
          if (saved) sessions.push(saved)
        }
      }
      return { sessions, hasMore }
    },
    session,
    async read(id, signal) {
      const selected = await session(id, signal)
      const messages = await (await sdk()).getSessionMessages(id)
      signal.throwIfAborted()
      const partial = messages.length > MESSAGE_LIMIT
      const included = partial ? [...messages.slice(0, 5), ...messages.slice(-(MESSAGE_LIMIT - 5))] : messages
      return { session: selected, entries: claudeEntries(included), partial }
    },
  }
}
