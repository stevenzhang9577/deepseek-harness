/** Tool-free research inference with durable request and result records in the chosen Session. */

import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, type GenerateOptions, type RequestUserInput, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { deepEqualJson, deepFreeze } from '@deepseek-ai/dsh-util-values'
import { ResearchError } from './error.ts'
import type { CompleteResearch, ResearchModelRequest } from './generate.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'research-workspace': true
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Complete immutable input recorded before an auxiliary research dispatch. */
    'plugin:research-workspace/request': Omit<GenerateOptions, 'signal' | 'purpose'> & { readonly purpose: 'research-workspace' }
    /** Raw textual response, before the caller checks its structure and citations. */
    'plugin:research-workspace/result': { readonly requestSeq: SessionSeq; readonly text: string }
  }
}

type RecordType = 'plugin:research-workspace/request' | 'plugin:research-workspace/result'
type RecordData = import('@deepseek-ai/dsh-session/types').PluginRecordMap

/** Deployment limits applied to each auxiliary research request. */
export interface ResearchModelLimits {
  /** Maximum combined UTF-8 bytes in the system and input text. */
  readonly maxInputBytes: number
  /** Provider generation token cap. */
  readonly maxOutputTokens: number
  /** Maximum retained stream bytes, including reasoning blocks. */
  readonly maxResponseBytes: number
  /** Time to prepare, audit, and settle one model request, in milliseconds. */
  readonly timeoutMs: number
}

const timeoutCode = 'RESEARCH_MODEL_TIMEOUT'

function unavailable(cause?: unknown): ResearchError {
  return new ResearchError('RESEARCH_SESSION_UNAVAILABLE', 'Research generation requires an active, writable DSH Session.', { cause })
}

function failure(message: string, cause?: unknown): ResearchError {
  return new ResearchError('RESEARCH_GENERATION_FAILED', message, { cause })
}

function isToolChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
    || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
}

function chunkBytes(chunk: StreamChunk, deltas: Map<number, number>): number {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    const size = Buffer.byteLength(chunk.text, 'utf8')
    deltas.set(chunk.index, (deltas.get(chunk.index) ?? 0) + size)
    return size
  }
  if (chunk.type === 'block-end' && (chunk.block.type === 'text' || chunk.block.type === 'reasoning')) {
    return Math.max(0, Buffer.byteLength(chunk.block.text, 'utf8') - (deltas.get(chunk.index) ?? 0))
  }
  return Buffer.byteLength(JSON.stringify(chunk), 'utf8')
}

/**
 * Bind research generation to the selected live Session and its current model choice.
 * @param ctx - plugin context with the LLM, Agent registry, and durable Session services.
 * @param agent - caller-authorized live Agent that owns the audit records.
 * @param limits - end-to-end call deadline and independent model input and output limits.
 * @returns a tool-free completion function that flushes its request before provider dispatch and its result before return.
 */
export function createResearchCompleter(ctx: Context, agent: Agent, limits: ResearchModelLimits): CompleteResearch {
  const session = agent.session
  const route = agent.model.current()
  const persistence = ctx.sessionPersistence
  const sessions = ctx.sessions
  const llm = ctx.llm

  return Object.assign(async (request: ResearchModelRequest, signal: AbortSignal): Promise<string> => {
    if (Buffer.byteLength(request.system, 'utf8') + Buffer.byteLength(request.input, 'utf8') > limits.maxInputBytes) {
      throw new ResearchError('RESEARCH_SOURCE_LIMIT', 'Research input exceeds the configured model input limit.')
    }
    if (route === undefined) throw unavailable()
    const retired = new AbortController()
    const unwatch = ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) retired.abort(unavailable())
    }, { global: true })
    using timeout = deadline(AbortSignal.any([signal, retired.signal]), limits.timeoutMs, timeoutCode)

    function checkLive(): void {
      timeout.signal.throwIfAborted()
      if (ctx.agents.get(agent.id) !== agent || ctx.sessions.get(session.id) !== session
        || ctx.sessionPersistence.identity !== persistence.identity) throw unavailable()
    }

    async function record<K extends RecordType>(type: K, data: RecordData[K]): Promise<SessionSeq> {
      try {
        checkLive()
        const seq = appendPluginRecord(session, type, data)
        if (!(await sessions.flush(session))) throw unavailable()
        checkLive()
        await using reader = await persistence.open(session.id, 'read', { signal: timeout.signal })
        const persisted = (await reader.read(seq, 1, { signal: timeout.signal })).events[0]
        checkLive()
        const entry = persisted === undefined ? undefined : pluginRecordOf(persisted)
        if (entry?.type !== type || !deepEqualJson(entry.data, data)) throw unavailable()
        return seq
      } catch (cause) {
        timeout.signal.throwIfAborted()
        if (cause instanceof ResearchError) throw cause
        throw unavailable(cause)
      }
    }

    try {
      checkLive()
      const prepared = await llm.prepareCall({ ...route, maxTokens: limits.maxOutputTokens }, timeout.signal)
      checkLive()
      const messages: RequestUserInput[] = [{ role: 'user', content: [{ type: 'text', text: request.input }] }]
      const modelInput = deepFreeze({
        ...prepared.config, system: request.system, messages, sessionId: session.id, purpose: 'research-workspace' as const,
      })
      const seq = await record('plugin:research-workspace/request', modelInput)
      checkLive()
      const assembler = new BlockAssembler()
      const deltas = new Map<number, number>()
      let bytes = 0
      let finished = false
      for await (const chunk of prepared.stream(deepFreeze({ ...modelInput, signal: timeout.signal }))) {
        checkLive()
        if (finished) throw failure('The research model returned data after the end of its response.')
        if (isToolChunk(chunk)) throw failure('The research model returned a tool call instead of text.')
        bytes += chunkBytes(chunk, deltas)
        if (bytes > limits.maxResponseBytes) throw failure('The research model exceeded the response size limit.')
        assembler.push(chunk)
        finished = chunk.type === 'finish'
      }
      checkLive()
      if (!finished || assembler.finish.kind !== 'stop') throw failure('The research model did not finish the response.')
      const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
      if (text.trim() === '') throw failure('The research model returned an empty response.')
      await record('plugin:research-workspace/result', { requestSeq: seq, text })
      checkLive()
      return text
    } catch (cause) {
      if (timeoutOf(timeout.signal, timeoutCode) !== undefined && timeout.signal.reason !== signal.reason) {
        throw failure('The research model reached its time limit.', cause)
      }
      timeout.signal.throwIfAborted()
      if (cause instanceof ResearchError) throw cause
      throw failure('The research model could not complete the request.', cause)
    } finally {
      unwatch()
    }
  }, { maxInputBytes: limits.maxInputBytes })
}
