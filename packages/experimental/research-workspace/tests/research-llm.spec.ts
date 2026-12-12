/** Research inference respects model selection and audits the exact request before dispatch. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type PluginRecord } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { describe, expect, it, vi } from 'vitest'
import { createResearchCompleter } from '../src/research-llm.ts'

class FixtureModel extends LlmAdapter {
  recorded: PluginRecord | undefined
  dispatched: GenerateOptions | undefined
  emitToolCall = false

  constructor(private readonly ctx: Context) { super() }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (request.sessionId === undefined) throw new Error('Missing fixture Session id')
    this.dispatched = request
    await using reader = await this.ctx.sessionPersistence.open(request.sessionId, 'read')
    const events = (await reader.read()).events
    this.recorded = events.map(pluginRecordOf).find(event => event?.type === 'plugin:research-workspace/request')
    if (this.emitToolCall) {
      yield { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: ToolCallId('fixture-tool'), name: 'unexpected', arguments: '{}',
      } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"tldr":"fixture result"}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-research-model-test-'))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Jsonl, { root: dir, compression: 'none' })
    const adapter = new FixtureModel(ctx)
    ctx.llm.registerAdapter(['fixture-research'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('research-test'), {
      provider: 'fixture-research', model: 'original-choice',
    }, { cwd: dir })
    agent.model.select({ provider: 'fixture-research', model: 'selected-choice' })
    const complete = createResearchCompleter(ctx, agent, {
      maxInputBytes: 4096, maxResponseBytes: 4096, maxOutputTokens: 256, timeoutMs: 10_000,
    })
    return {
      ctx, agent, adapter, complete,
      async [Symbol.asyncDispose](): Promise<void> {
        try {
          await ctx.fiber.dispose()
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

const prompt = { system: 'Read literal paper data.', input: 'Maximum of five examples.' }

describe('research model Session audit', () => {
  it('uses the chosen model and records the unchanged request before the adapter runs', async () => {
    await using f = await setup()
    const text = await f.complete(prompt, new AbortController().signal)
    expect(text).toBe('{"tldr":"fixture result"}')
    const record = f.adapter.recorded
    expect(record?.data).toEqual({
      provider: 'fixture-research', model: 'selected-choice', system: prompt.system,
      sessionId: f.agent.id, purpose: 'research-workspace', maxTokens: 256,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.input }] }],
    })
    const { signal: _signal, ...providerInput } = f.adapter.dispatched ?? {}
    expect(providerInput).toEqual(record?.data)
    await using reader = await f.ctx.sessionPersistence.open(f.agent.id, 'read')
    const events = (await reader.read()).events
    const result = events.map(pluginRecordOf).find(event => event?.type === 'plugin:research-workspace/result')
    expect(result?.data).toEqual({ requestSeq: record?.seq, text })
    expect(events.some(event => event.type === 'user/message' || event.type === 'assistant/message')).toBe(false)
  })

  it('refuses provider dispatch when the Session has no durability barrier', async () => {
    await using f = await setup()
    const flush = vi.spyOn(f.ctx.sessions, 'flush').mockResolvedValue(false)
    try {
      await expect(f.complete(prompt, new AbortController().signal)).rejects.toMatchObject({ code: 'RESEARCH_SESSION_UNAVAILABLE' })
      expect(f.adapter.dispatched).toBeUndefined()
    } finally {
      flush.mockRestore()
    }
  })

  it('keeps the request for diagnosis when a provider returns a tool call', async () => {
    await using f = await setup()
    f.adapter.emitToolCall = true
    await expect(f.complete(prompt, new AbortController().signal)).rejects.toMatchObject({ code: 'RESEARCH_GENERATION_FAILED' })
    expect(f.adapter.recorded?.type).toBe('plugin:research-workspace/request')
    expect(f.agent.session.snapshotEvents().map(pluginRecordOf).some(event => event?.type === 'plugin:research-workspace/result')).toBe(false)
  })
})
