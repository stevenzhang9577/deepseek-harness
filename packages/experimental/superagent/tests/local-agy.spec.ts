/** Native ACP terminal responses, including Antigravity account verification. */
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { expect, it, onTestFinished, vi } from 'vitest'
import { agySource, runAgy } from '../src/local/agy.ts'

function provider() {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const peer = new JsonRpcLineTransport(stdin, stdout)
  const result = Promise.withResolvers<{ exitCode: number; signal: null }>()
  const runtime: Pick<SubprocessRuntime, 'spawn'> = { spawn: () => ({ stdin, stdout, stderr: undefined, control: undefined,
    collected: {}, done: result.promise,
    terminate() { result.resolve({ exitCode: 0, signal: null }) },
    async waitForExit() { await result.promise; return true },
  }) }
  onTestFinished(() => {
    peer.close()
    stdin.destroy()
    stdout.destroy()
  })
  return { peer, runtime }
}

it.each(['list', 'session'] as const)('finds an older Antigravity session with %s without replaying messages', async (method) => {
  const { peer, runtime } = provider()
  const cwd = process.cwd()
  const saved = { sessionId: randomUUID(), cwd }
  const requests: string[] = []
  peer.onRequest(async (name, params) => {
    requests.push(name)
    if (name === 'initialize') return { protocolVersion: 1 }
    if (name === 'session/list' && !params.cursor)
      return { sessions: Array.from({ length: 250 }, () => ({ sessionId: randomUUID(), cwd })), nextCursor: 'older' }
    if (name === 'session/list' && params.cursor === 'older') return { sessions: [saved], nextCursor: 'unused' }
    throw new Error(`Unexpected request ${name}`)
  })
  peer.start()
  const source = agySource(runtime, process.execPath)
  const signal = AbortSignal.timeout(5000)
  const session = method === 'session' ? await source.session(saved.sessionId, signal)
    : (await source.list(signal, [saved.sessionId])).sessions.at(250)
  expect(session).toMatchObject({ id: saved.sessionId, project: cwd })
  expect(requests).toEqual(['initialize', 'session/list', 'session/list'])
})

it.each([
  { chunks: ['\n⚠ Verification', ' Required\n'], status: 'failed' },
  { chunks: ['The text ', '⚠ Verification Required', ' is an example.'], status: 'completed' },
])('reports $status when the ACP prompt ends with $chunks', async ({ chunks, status }) => {
  const sessionId = '3fbf05aa-fd10-40af-87ac-e0cccfbfa45a'
  const cwd = process.cwd()
  const { peer, runtime } = provider()
  peer.onRequest(async (method) => {
    switch (method) {
      case 'initialize': return { protocolVersion: 1 }
      case 'session/new': return { sessionId }
      case 'session/prompt': {
        for (const text of chunks) peer.notify('session/update', { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
        return { stopReason: 'end_turn' }
      }
      default: throw new Error(`Unexpected request ${method}`)
    }
  })
  peer.start()
  const update = vi.fn()
  await expect(runAgy(runtime, process.execPath, {
    task: { id: sessionId, cwd, status: 'running', target: { kind: 'new', source: 'agy', cwd, access: 'agy-native' },
      supervisor: false, createdAt: 0, prompt: 'Respond only to the owner.' },
    handoff: undefined, signal: AbortSignal.timeout(1000), approve: async () => false,
    opened: vi.fn(), submitted: vi.fn(), controls: vi.fn(), update,
  })).resolves.toBe(status)
  expect(update).toHaveBeenLastCalledWith(chunks.join(''))
})
