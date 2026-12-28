/** A detached agent whose inbox records messages without running a model. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStatus, InboxTarget } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { vi } from 'vitest'

export async function testSession(ctx: Context, id: SessionId) {
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id })
}

export async function testAgent(rawId: string, ctx = new Context()) {
  const id = SessionId(rawId)
  const nextTurn: UserMessage[] = []
  const nextStep: UserMessage[] = []
  const queues = { 'next-turn': nextTurn, 'next-step': nextStep }
  let status: AgentStatus = 'idle'
  const locate = (messageId: UserMessage['id']) => {
    for (const queue of Object.values(queues)) {
      const index = queue.findIndex(message => message.id === messageId)
      if (index >= 0) return { queue, index }
    }
    return undefined
  }
  const agent = {
    id,
    ctx,
    session: await testSession(ctx, id),
    options: {},
    get status() {
      return status
    },
    set status(next: AgentStatus) {
      status = next
    },
    model: { current: () => undefined, select: () => {} },
    inbox: {
      nextTurn,
      nextStep,
      clear: () => {
        nextTurn.length = 0
        nextStep.length = 0
      },
      append: (target, message) => { queues[target].push(message) },
      prepend: (target, message) => { queues[target].unshift(message) },
      replace: (messageId, replacement) => {
        const found = locate(messageId)
        if (!found) return false
        found.queue.splice(found.index, 1, replacement)
        return true
      },
      remove: (messageId) => {
        const found = locate(messageId)
        return found ? found.queue.splice(found.index, 1).length > 0 : false
      },
      splice: (target, start, count, inserted) => queues[target].splice(start, count, ...inserted),
    },
    send: (message: UserMessage, target: InboxTarget) => { queues[target].push(message) },
    followup: vi.fn((message: UserMessage) => { nextTurn.push(message) }),
    steer: vi.fn((message: UserMessage) => { nextStep.push(message) }),
    inject: vi.fn<Agent['inject']>(),
    wake: vi.fn<Agent['wake']>(),
    cancel: vi.fn<Agent['cancel']>(),
    whenIdle: () => Promise.resolve(),
    runMaintenance: task => task(new AbortController().signal),
  } satisfies Agent
  return agent
}
