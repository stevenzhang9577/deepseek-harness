/** Codex App Server operations on persisted or explicitly shared threads. */
import { once } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { PassThrough, Writable } from 'node:stream'
import type { Logger } from '@deepseek-ai/cordis'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import WebSocket from 'ws'
import { z } from 'zod'
import { findLocalCli, LocalError, type NativeResult, type NativeRun } from './native.ts'

const threadValue = z.object({ id: z.uuid(), cwd: z.string(), name: z.string().nullish(),
  preview: z.string().optional(), updatedAt: z.number(), ephemeral: z.boolean().optional(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }).optional() })
const threadResponse = z.object({ thread: threadValue })
const itemValue = z.object({ id: z.string(), type: z.string(), text: z.string().optional(), status: z.string().optional(),
  command: z.string().nullish(), exitCode: z.number().int().nullish(),
  changes: z.array(z.object({ path: z.string() })).optional() })
const turnValue = z.object({ id: z.string(), status: z.enum(['inProgress', 'completed', 'failed', 'interrupted']),
  items: z.array(itemValue).default([]) })
const MAX_REPLY = 32_000
const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(20_000)])
const waiting = (thread: z.infer<typeof threadValue>) => thread.status?.activeFlags?.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')
const latestTurn = async (peer: JsonRpcLineTransport, threadId: string, signal: AbortSignal) =>
  z.object({ data: z.array(turnValue) }).parse(await peer.request('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
  }, deadline(signal))).data[0]
const matchesCwd = async (reported: string, expected: string) =>
  reported === expected || (await realpath(reported).catch(() => undefined)) === expected

async function useCodexPeer<Value>(peer: JsonRpcLineTransport, signal: AbortSignal, closed: Promise<never>,
  use: (peer: JsonRpcLineTransport) => Promise<Value>): Promise<Value> {
  peer.start()
  try {
    await Promise.race([closed, peer.request('initialize', {
      clientInfo: { name: 'dsh-superagent', title: 'DSH Superagent', version: '1' },
      capabilities: { experimentalApi: true },
    }, deadline(signal))])
    peer.notify('initialized')
    return await Promise.race([closed, use(peer)])
  } finally {
    peer.close()
  }
}

async function withSharedCodex<Value>(socket: string, signal: AbortSignal,
  use: (peer: JsonRpcLineTransport) => Promise<Value>): Promise<Value> {
  if (!(await stat(socket).catch(() => undefined))?.isSocket()) throw new LocalError('sharedUnavailable')
  signal.throwIfAborted()
  const remote = new WebSocket('ws://localhost', {
    createConnection: () => createConnection(socket),
    followRedirects: false, perMessageDeflate: false, maxPayload: 8 * 1024 * 1024,
  })
  const input = new PassThrough()
  const output = new Writable({ write(frame, _encoding, callback) {
    remote.send(String(frame).trimEnd(), callback)
  } })
  const closed = Promise.withResolvers<never>()
  const failed = (error?: Error) => { closed.reject(new LocalError('sharedUnavailable', error)) }
  void closed.promise.catch(() => undefined)
  remote.on('error', failed)
  remote.on('close', () => { failed() })
  output.on('error', failed)
  remote.on('message', (data, binary) => {
    if (binary || !Buffer.isBuffer(data)) {
      failed()
      return
    }
    input.write(data)
    input.write('\n')
  })
  try {
    await Promise.race([closed.promise, once(remote, 'open', { signal: deadline(signal) })])
    return await useCodexPeer(new JsonRpcLineTransport(input, output), signal, closed.promise, use)
  } finally {
    remote.terminate()
    input.destroy()
    output.destroy()
  }
}

/**
 * Open a private stdio App Server or a WebSocket on the configured local daemon's Unix socket.
 * @param runtime - Owner of the subprocess.
 * @param executable - Optional path to the local Codex CLI.
 * @param signal - Lifetime of the connection and its child process.
 * @param use - Protocol operation completed before the connection is torn down.
 * @param socket - Explicit local shared App Server socket.
 * @returns The operation outcome after the private child terminates or the proxy disconnects.
 */
export async function withCodex<Value>(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string | undefined, signal: AbortSignal,
  use: (peer: JsonRpcLineTransport) => Promise<Value>, socket?: string): Promise<Value> {
  signal.throwIfAborted()
  if (socket) return withSharedCodex(socket, signal, use)
  const parent = runtime.spawn({
    argv: [findLocalCli('codex', executable), 'app-server', '--listen', 'stdio://'],
    cwd: homedir(), stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, signal, graceMs: 1000,
    env: { CODEX_HOME: process.env.CODEX_HOME },
  })
  const failure = parent.done.then(() => { throw new LocalError('nativeUnavailable') })
  void failure.catch(() => undefined)
  try {
    parent.stderr?.on('error', () => {})
    parent.stderr?.resume()
    if (!parent.stdin || !parent.stdout) throw new LocalError('nativeUnavailable')
    parent.stdin.on('error', () => { parent.terminate() })
    return await useCodexPeer(new JsonRpcLineTransport(parent.stdout, parent.stdin), signal, failure, use)
  } finally {
    parent.terminate()
    await Promise.allSettled([parent.waitForExit(AbortSignal.timeout(3000))])
  }
}

/** Codex thread creation, handoff, and control through the native App Server. */
export class CodexTurns {
  /**
   * @param runtime - Owner of the private CLI subprocess.
   * @param executable - Optional Codex CLI path.
   * @param socket - Optional shared server socket.
   * @param logger - Reports rejected native thread names.
   */
  constructor(private readonly runtime: Pick<SubprocessRuntime, 'spawn'>, private readonly executable: string | undefined,
    private readonly socket: string | undefined, private readonly logger: Pick<Logger, 'warn'>) {}

  /**
   * Read the active turn the owner can join on the configured shared server.
   * @param id - Selected native thread ID.
   * @param signal - Workbench lifetime.
   * @returns The running turn ID or null when the thread is idle or awaiting an owner decision.
   */
  async currentTurn(id: string, signal: AbortSignal): Promise<string | null> {
    if (!this.socket) throw new LocalError('sharedUnavailable')
    return withCodex(this.runtime, this.executable, deadline(signal), async (peer) => {
      const { thread } = threadResponse.parse(await peer.request('thread/read', { threadId: id, includeTurns: false }, deadline(signal)))
      if (thread.id !== id || thread.ephemeral) throw new LocalError('sessionUnavailable')
      if (thread.status?.type !== 'active' || waiting(thread)) return null
      const latest = await latestTurn(peer, id, signal)
      return latest?.status === 'inProgress' ? latest.id : null
    }, this.socket)
  }

  /**
   * Name a new persistent thread, resume an existing thread without renaming it, or join a live shared turn.
   * @param run - Verified task, lifetime, and workbench callbacks.
   * @returns Final status from the exact turn.
   */
  async run(run: NativeRun): Promise<NativeResult> {
    const shared = run.handoff === 'shared'
    if (shared && !this.socket) throw new LocalError('sharedUnavailable')
    const closed = new AbortController()
    const signal = AbortSignal.any([run.signal, closed.signal])
    return withCodex(this.runtime, this.executable, signal, async (peer) => {
      const { target, cwd } = run.task
      const connection = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      const permission = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: target.access }
      let threadId: string | undefined
      let currentTurn: string | undefined
      let submitted = false
      const terminal = Promise.withResolvers<NativeResult>()
      const completed = new Map<string, z.infer<typeof turnValue>>()
      const text = new Map<string, string>()
      const reported = new Set<string>()
      const patches = new Map<string, string>()
      let replyLength = 0
      const publish = (id: string, value: string, append = false): void => {
        if (!text.has(id) && text.size >= 40) return
        const current = text.get(id) ?? ''
        const replacement = (append ? current + value : value).slice(0, MAX_REPLY - replyLength + current.length)
        if (current === replacement) return
        replyLength += replacement.length - current.length
        text.set(id, replacement)
        run.update([...text.values()].join('\n\n').slice(0, MAX_REPLY))
      }
      const reportItem = (item: z.infer<typeof itemValue>) => {
        const key = item.type === 'commandExecution' ? `${item.id}:${item.status}` : item.id
        if (reported.has(key)) return
        if (item.type === 'agentMessage' && item.text) {
          publish(item.id, item.text)
          run.progress?.('message', item.text)
        } else if (item.type === 'commandExecution' && item.status) {
          run.progress?.('command', [item.command?.slice(0, 400), item.status, item.exitCode == null ? '' : `exit ${item.exitCode}`].filter(Boolean).join(' · '))
        } else return
        reported.add(key)
      }
      const finish = (turn: z.infer<typeof turnValue>): void => {
        for (const item of turn.items) reportItem(item)
        run.artifacts?.(turn.items.flatMap(item => item.type === 'fileChange' && item.status === 'completed' ? item.changes?.map(change => change.path) ?? [] : []))
        if (turn.status !== 'inProgress') terminal.resolve(turn.status === 'interrupted' ? 'stopped' : turn.status)
      }
      peer.onNotification((method, params) => {
        if (threadId === undefined || params.threadId !== threadId) return
        if (method === 'turn/completed') {
          const received = turnValue.safeParse(params.turn)
          if (received.success) {
            if (currentTurn === received.data.id) finish(received.data)
            else if (currentTurn === undefined && completed.size < 10) completed.set(received.data.id, received.data)
          }
          return
        }
        if (method === 'item/started' || method === 'item/completed') {
          const item = z.object({ type: z.literal('fileChange'), id: z.string(), changes: z.array(z.object({
            path: z.string(), diff: z.string(),
          })) }).safeParse(params.item)
          if (item.success && patches.size < 40)
            patches.set(item.data.id, item.data.changes.slice(0, 8)
              .map(change => `${change.path}\n${change.diff.slice(0, 1200)}`).join('\n'))
        }
        if (currentTurn === undefined || params.turnId !== currentTurn) return
        if (method === 'item/agentMessage/delta' && typeof params.itemId === 'string' && typeof params.delta === 'string')
          publish(params.itemId, params.delta, true)
        if (method === 'item/started') {
          const item = itemValue.safeParse(params.item)
          if (item.success && item.data.type === 'commandExecution') reportItem(item.data)
        }
        if (method === 'item/completed') {
          const item = itemValue.safeParse(params.item)
          if (item.success) reportItem(item.data)
          if (item.success && item.data.type === 'fileChange' && item.data.status === 'completed') run.artifacts?.(item.data.changes?.map(change => change.path) ?? [])
        }
      })
      peer.onRequest(async (method, params) => {
        if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
        if (method === 'item/tool/requestUserInput') {
          if (!run.ask || !submitted || threadId === undefined || params.threadId !== threadId ||
            typeof params.turnId !== 'string' || (currentTurn !== undefined && params.turnId !== currentTurn)) return { answers: {} }
          const parsed = z.array(z.object({
            id: z.string().min(1).max(128),
            question: z.string().min(1).max(4000),
            isSecret: z.boolean().optional(),
            options: z.array(z.object({ label: z.string().max(1000) })).max(40).nullish(),
          })).min(1).max(12).safeParse(params.questions)
          if (!parsed.success || parsed.data.some(question => question.isSecret)) return { answers: {} }
          const replies = await run.ask(parsed.data.map(({ id, question, options }) => ({ id, question,
            ...(options?.length && { options: options.map(option => option.label) }) })), signal)
          return { answers: Object.fromEntries(Object.entries(replies).map(([id, value]) => [id, { answers: [value] }])) }
        }
        const command = method === 'item/commandExecution/requestApproval'
        if (!command && method !== 'item/fileChange/requestApproval') throw new Error('Unsupported Codex request')
        if (!submitted || threadId === undefined || params.threadId !== threadId
          || typeof params.turnId !== 'string' || (currentTurn !== undefined && params.turnId !== currentTurn)
          || (!shared && target.access === 'read-only')) return { decision: 'decline' }
        const details = command
          ? [params.command, params.cwd, params.reason,
            params.networkApprovalContext === undefined ? undefined : JSON.stringify(params.networkApprovalContext)]
          : [typeof params.itemId === 'string' ? patches.get(params.itemId) : undefined, params.grantRoot, params.reason]
        const detail = details.filter((value): value is string => typeof value === 'string' && value.trim() !== '').join('\n')
        if (!detail) return { decision: 'decline' }
        return { decision: await run.approve(command ? 'command' : 'file', detail, signal) ? 'accept' : 'decline' }
      })
      const request = (method: string, params: object) => peer.request(method, params, deadline(signal))
      if (target.kind === 'resume') {
        const known = threadResponse.parse(await peer.request('thread/read', { threadId: target.id, includeTurns: false }, connection)).thread
        if (known.id !== target.id || known.ephemeral || !(await matchesCwd(known.cwd, cwd))) throw new LocalError('sessionUnavailable')
        if (shared ? known.status?.type !== 'active' : known.status?.type === 'active')
          throw new LocalError(shared ? 'sharedUnavailable' : 'handoffRequired')
        if (shared && waiting(known)) throw new LocalError('staleTurn')
        threadId = known.id
      }
      const started = threadResponse.parse(await peer.request(target.kind === 'new' ? 'thread/start' : 'thread/resume',
        target.kind === 'new' ? { cwd, ...permission, ephemeral: false, runtimeWorkspaceRoots: [cwd] }
          : { threadId: target.id, excludeTurns: true, ...(shared ? {} : { cwd, ...permission, runtimeWorkspaceRoots: [cwd] }) },
        connection)).thread
      if (started.ephemeral || (threadId !== undefined && started.id !== threadId) || !(await matchesCwd(started.cwd, cwd)))
        throw new LocalError('sessionUnavailable')
      threadId = started.id
      const id = threadId
      let title = started.name ?? started.preview ?? ''
      try {
        if (target.kind === 'new' && !started.name && started.status?.type !== 'active') {
          const firstLine = /^[^\r\n]{1,72}/u.exec(run.task.prompt)?.[0] ?? ''
          const name = (run.task.title ?? firstLine).trim().replace(/\s+/gu, ' ')
          await request('thread/name/set', { threadId: id, name })
          title = name
        }
      } catch (error) {
        if (!(error instanceof JsonRpcResponseError)) throw error
        this.logger.warn('Codex rejected the name for thread %s (RPC %s); use its ID instead.', id, error.code)
      } finally {
        run.opened({ source: 'codex', id, title, project: cwd, updatedAt: started.updatedAt * 1000 })
      }
      const steer = async (prompt: string, turnId: string, messageId?: string): Promise<void> => {
        try {
          await request('turn/steer', { threadId: id, expectedTurnId: turnId,
            ...(messageId && { clientUserMessageId: messageId }), input: [{ type: 'text', text: prompt, textElements: [] }] })
        } catch (error) {
          throw new LocalError(error instanceof JsonRpcResponseError ? 'staleTurn' : 'sendUnknown', error)
        }
      }
      if (shared) {
        const latest = await latestTurn(peer, id, signal)
        if (waiting(started) || latest?.status !== 'inProgress' || (run.task.expectedTurnId !== undefined && latest.id !== run.task.expectedTurnId))
          throw new LocalError('staleTurn')
        currentTurn = latest.id
        for (const item of latest.items) if (item.type === 'agentMessage' && item.text) publish(item.id, item.text)
        run.submitted()
        submitted = true
        await steer(run.task.prompt, currentTurn, run.task.id)
      } else {
        if (started.status?.type === 'active') throw new LocalError('handoffRequired')
        run.submitted()
        submitted = true
        const { turn } = z.object({ turn: turnValue }).parse(await request('turn/start', {
          threadId: id, cwd, runtimeWorkspaceRoots: [cwd], clientUserMessageId: run.task.id,
          input: [{ type: 'text', text: run.task.prompt, textElements: [] }],
          sandboxPolicy: target.access === 'read-only'
            ? { type: 'readOnly', networkAccess: false }
            : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        }))
        currentTurn = turn.id
        finish(turn)
      }
      const turnId = currentTurn
      const early = completed.get(turnId)
      if (early) finish(early)
      run.controls({ shared, steer: (prompt, messageId) => steer(prompt, turnId, messageId), async interrupt() {
        await request('turn/interrupt', { threadId: id, turnId })
      } })
      signal.throwIfAborted()
      return Promise.race([terminal.promise, new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => {
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new LocalError('sendUnknown', reason))
        }, { once: true })
      })])
    }, shared ? this.socket : undefined).finally(() => { closed.abort() })
  }
}
