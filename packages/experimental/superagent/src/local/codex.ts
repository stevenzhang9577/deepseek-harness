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
import { bindDesktopProject, existingCodexDirectory, listCodexProjects, resolveCodexProject } from './codex-projects.ts'
import type { LocalTask, ManagedProjectChoice } from './contracts.ts'
import { DesktopCodexProjects } from './desktop-projects.ts'
import { findLocalCli, LocalError, type NativeResult, type NativeRun } from './native.ts'

const threadValue = z.object({ id: z.uuid(), cwd: z.string(), name: z.string().nullish(),
  preview: z.string().optional(), updatedAt: z.number(), ephemeral: z.boolean().optional(), projectId: z.string().nullish(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }).optional() })
const threadResponse = z.object({ thread: threadValue })
const itemValue = z.object({ id: z.string(), type: z.string(), text: z.string().optional(), status: z.string().optional(),
  command: z.string().nullish(), exitCode: z.number().int().nullish(),
  changes: z.array(z.object({ path: z.string() })).optional() })
const turnValue = z.object({ id: z.string(), status: z.enum(['inProgress', 'completed', 'failed', 'interrupted']),
  items: z.array(itemValue).default([]) })
const MAX_REPLY = 32_000
const activityEvents = new Set(['item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta',
  'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta',
  'item/commandExecution/outputDelta', 'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated', 'item/mcpToolCall/progress', 'turn/diff/updated', 'turn/plan/updated'])
const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(20_000)])
const waiting = (thread: z.infer<typeof threadValue>) => thread.status?.activeFlags?.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')
const readThread = async (peer: JsonRpcLineTransport, threadId: string, signal: AbortSignal) =>
  threadResponse.parse(await peer.request('thread/read', { threadId, includeTurns: false }, signal)).thread
const latestTurn = async (peer: JsonRpcLineTransport, threadId: string, signal: AbortSignal, itemsView: 'full' | 'notLoaded' = 'full') =>
  z.object({ data: z.array(turnValue) }).parse(await peer.request('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView,
  }, deadline(signal))).data[0]
const matchesCwd = async (reported: string, expected: string) =>
  reported === expected || (await realpath(reported).catch(() => undefined)) === expected

async function verifyThread(thread: z.infer<typeof threadValue>, id: string | undefined,
  cwd: string, projectId: string | undefined): Promise<void> {
  if ((id !== undefined && thread.id !== id) || thread.ephemeral || (projectId !== undefined && thread.ephemeral !== false)
    || !(await matchesCwd(thread.cwd, cwd))) throw new LocalError('sessionUnavailable')
  if (projectId !== undefined && thread.projectId !== projectId) throw new LocalError('projectUnavailable')
}

async function requireIdleTurn(peer: JsonRpcLineTransport, thread: z.infer<typeof threadValue>, signal: AbortSignal): Promise<void> {
  if (thread.status?.type !== 'notLoaded' && thread.status?.type !== 'idle') throw new LocalError('sendUnknown')
  const latest = await latestTurn(peer, thread.id, signal, 'notLoaded').catch((error: unknown) => {
    signal.throwIfAborted()
    throw new LocalError('sendUnknown', error)
  })
  if (!latest || latest.status === 'inProgress') throw new LocalError('sendUnknown')
}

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
  private readonly desktop: DesktopCodexProjects | undefined
  /**
   * @param runtime - Owner of the private CLI subprocess.
   * @param executable - Optional Codex CLI path.
   * @param socket - Optional shared server socket.
   * @param logger - Reports rejected native thread names.
   * @param desktopProjects - Require local Codex Desktop registration before using a managed project.
   * @param rootlessBase - Stable base for existing projects whose native records have no registered folders.
   */
  constructor(private readonly runtime: Pick<SubprocessRuntime, 'spawn'>, private readonly executable: string | undefined,
    private readonly socket: string | undefined, private readonly logger: Pick<Logger, 'warn'>, desktopProjects = false,
    private readonly rootlessBase?: string) {
    if (desktopProjects) this.desktop = new DesktopCodexProjects(runtime, {
      list: signal => this.withProjects(signal, listCodexProjects),
      bind: (row, signal) => this.withProjects(signal, (peer, lifetime) => bindDesktopProject(peer, row, lifetime)),
    })
  }

  private async withProjects<Value>(signal: AbortSignal,
    use: (peer: JsonRpcLineTransport, lifetime: AbortSignal) => Promise<Value>): Promise<Value> {
    const lifetime = deadline(signal)
    try {
      return await withCodex(this.runtime, this.executable, lifetime, peer => use(peer, lifetime), this.socket)
    } catch (error) {
      signal.throwIfAborted()
      throw error instanceof LocalError ? error : new LocalError('projectUnavailable', error)
    }
  }

  /**
   * List native projects on the server used for managed threads.
   * @param signal - Caller lifetime.
   * @returns Every listed project in native order, including empty projects.
   */
  projects(signal: AbortSignal): Promise<{ id: string; name: string; roots: string[] }[]> {
    return this.desktop ? this.desktop.projects(signal) : this.withProjects(signal, listCodexProjects)
  }

  /**
   * Select an existing project or create a persistent native project by name.
   * @param choice - Project identity or requested name and optional working directory.
   * @param base - Parent for managed directories.
   * @param signal - Caller lifetime.
   * @param beforeDesktopOpen - Persist the original assignments before handing a new directory to the desktop app.
   * @returns Confirmed native project and local working directory.
   */
  resolveProject(choice: ManagedProjectChoice, base: string, signal: AbortSignal,
    beforeDesktopOpen?: () => void): Promise<{ id: string; name: string; cwd: string }> {
    if (this.desktop) return this.desktop.resolve(choice, base, signal, beforeDesktopOpen)
    return this.withProjects(signal, (peer, lifetime) => resolveCodexProject(peer, choice, base, lifetime, this.rootlessBase))
  }

  /**
   * Verify the original managed thread has a terminal latest turn before recovering an uncertain receipt.
   * @param task - Recorded native project, thread and working directory.
   * @param signal - Caller lifetime.
   * @returns After both native thread state and persisted turn history confirm idle work.
   */
  async verifyManagedIdle(task: LocalTask, signal: AbortSignal): Promise<void> {
    const id = task.target.kind === 'resume' ? task.target.id : task.session?.id
    if (!id || !task.managed || task.target.source !== 'codex' || (task.session && (task.session.source !== 'codex' || task.session.id !== id)))
      throw new LocalError('sessionUnavailable')
    const projectId = task.managed.projectId
    const lifetime = deadline(signal)
    try {
      await withCodex(this.runtime, this.executable, lifetime, async (peer) => {
        const thread = await readThread(peer, id, lifetime)
        await verifyThread(thread, id, task.cwd, projectId)
        await requireIdleTurn(peer, thread, lifetime)
      }, this.socket)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof LocalError && ['sessionUnavailable', 'projectUnavailable', 'sendUnknown'].includes(error.reason)) throw error
      throw new LocalError('sendUnknown', error)
    }
  }

  /**
   * Read the active turn the owner can join on the configured shared server.
   * @param id - Selected native thread ID.
   * @param signal - Workbench lifetime.
   * @returns The running turn ID or null when the thread is idle or awaiting an owner decision.
   */
  async currentTurn(id: string, signal: AbortSignal): Promise<string | null> {
    if (!this.socket) throw new LocalError('sharedUnavailable')
    return withCodex(this.runtime, this.executable, deadline(signal), async (peer) => {
      const thread = await readThread(peer, id, deadline(signal))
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
    const projectId = run.task.managed?.projectId
    if (projectId !== undefined && run.task.session !== undefined) {
      if (run.task.target.kind === 'new') throw new LocalError('sendUnknown')
      if (run.task.session.source !== 'codex' || run.task.session.id !== run.task.target.id) throw new LocalError('sessionUnavailable')
    }
    if (projectId !== undefined && await existingCodexDirectory(run.task.cwd) !== run.task.cwd) throw new LocalError('badDirectory')
    if (projectId !== undefined && this.desktop) await this.desktop.verify(projectId, run.task.cwd, run.signal)
    if (shared && !this.socket) throw new LocalError('sharedUnavailable')
    const closed = new AbortController()
    const signal = AbortSignal.any([run.signal, closed.signal])
    const dispatch = { submitted: false, observedOtherTurn: false }
    return withCodex(this.runtime, this.executable, signal, async (peer) => {
      const { target, cwd } = run.task
      const connection = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      const permission = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: target.access }
      let threadId = projectId !== undefined && target.kind === 'resume' ? target.id : undefined
      let currentTurn: string | undefined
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
        if (!dispatch.submitted && projectId !== undefined && method === 'turn/started') dispatch.observedOtherTurn = true
        if (method === 'turn/completed') {
          const received = turnValue.safeParse(params.turn)
          if (received.success) {
            if (currentTurn === received.data.id) finish(received.data)
            else if (currentTurn === undefined && completed.size < 10) completed.set(received.data.id, received.data)
          }
          return
        }
        if (typeof params.turnId === 'string' && (currentTurn === undefined || params.turnId === currentTurn)
          && (method === 'item/started' || method === 'item/completed')) {
          const item = z.object({ type: z.literal('fileChange'), id: z.string(), changes: z.array(z.object({
            path: z.string(), diff: z.string(),
          })) }).safeParse(params.item)
          if (item.success && patches.size < 40)
            patches.set(JSON.stringify([params.turnId, item.data.id]), item.data.changes.slice(0, 8)
              .map(change => `${change.path}\n${change.diff.slice(0, 1200)}`).join('\n'))
        }
        if (currentTurn === undefined || params.turnId !== currentTurn) return
        if (activityEvents.has(method)) run.activity?.()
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
          if (!run.ask || !dispatch.submitted || threadId === undefined || params.threadId !== threadId ||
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
        if (!dispatch.submitted || threadId === undefined || params.threadId !== threadId
          || typeof params.turnId !== 'string' || (currentTurn !== undefined && params.turnId !== currentTurn)
          || (!shared && target.access === 'read-only')) return { decision: 'decline' }
        const details = command
          ? [params.command, params.cwd, params.reason,
            params.networkApprovalContext === undefined ? undefined : JSON.stringify(params.networkApprovalContext)]
          : [typeof params.itemId === 'string' ? patches.get(JSON.stringify([params.turnId, params.itemId])) : undefined, params.grantRoot, params.reason]
        const detail = details.filter((value): value is string => typeof value === 'string' && value.trim() !== '').join('\n')
        if (!detail) return { decision: 'decline' }
        return { decision: await run.approve(command ? 'command' : 'file', detail, signal) ? 'accept' : 'decline' }
      })
      const request = (method: string, params: object) => peer.request(method, params, deadline(signal))
      if (target.kind === 'resume') {
        const known = await readThread(peer, target.id, connection)
        await verifyThread(known, target.id, cwd, projectId)
        if (projectId !== undefined) await requireIdleTurn(peer, known, connection)
        if (shared ? known.status?.type !== 'active' : known.status?.type === 'active')
          throw new LocalError(shared ? 'sharedUnavailable' : 'handoffRequired')
        if (shared && waiting(known)) throw new LocalError('staleTurn')
        threadId = known.id
      }
      const started = threadResponse.parse(await peer.request(target.kind === 'new' ? 'thread/start' : 'thread/resume',
        target.kind === 'new' ? { cwd, ...permission, ephemeral: false, runtimeWorkspaceRoots: [cwd], ...(projectId !== undefined && { projectId }) }
          : { threadId: target.id, excludeTurns: true, ...(shared ? {} : { cwd, ...permission, runtimeWorkspaceRoots: [cwd] }) },
        connection)).thread
      await verifyThread(started, threadId, cwd, projectId)
      threadId = started.id
      const id = threadId
      let title = started.name ?? started.preview ?? ''
      let savedTitle: string | undefined
      const saveThread = () => {
        if (savedTitle === title) return
        run.opened({ source: 'codex', id, title, project: cwd, updatedAt: started.updatedAt * 1000 })
        savedTitle = title
      }
      if (projectId !== undefined) saveThread()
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
        saveThread()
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
        dispatch.submitted = true
        await steer(run.task.prompt, currentTurn, run.task.id)
      } else {
        if (projectId !== undefined && target.kind === 'resume') await requireIdleTurn(peer, started, connection)
        if (dispatch.observedOtherTurn) throw new LocalError('sendUnknown')
        if (started.status?.type === 'active') throw new LocalError('handoffRequired')
        run.submitted()
        dispatch.submitted = true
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
    }, shared || projectId !== undefined ? this.socket : undefined).catch((error: unknown) => {
      if (projectId === undefined || error instanceof LocalError) throw error
      run.signal.throwIfAborted()
      throw new LocalError(dispatch.submitted ? 'sendUnknown' : 'nativeUnavailable', error)
    }).finally(() => { closed.abort() })
  }
}
