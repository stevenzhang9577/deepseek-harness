/** Local owner work, Session ownership, and per-action receipts independent of repository configuration. */
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import { excerptText, type AnalysisSession } from '../analysis/contracts.ts'
import { dshEntries } from '../analysis/dsh.ts'
import { boardCodexSessions } from '../analysis/codex.ts'
import { runAgy } from './agy.ts'
import type { LocalAnalysis } from '../analysis/engine.ts'
import type { Store } from '../app/store.ts'
import { key } from '../core/ids.ts'
import type { Machine } from '../deployment.ts'
import { KV } from '../kv.ts'
import { LocalChat } from './chat.ts'
import { ManagedCodex } from './managed-codex.ts'
import { ClaudeTurns } from './claude.ts'
import { CodexTurns } from './codex.ts'
import type { LocalApproval, LocalDraft, LocalHandoff, LocalQuestion, LocalStart, LocalTask, LocalTaskView, LocalView, TaskProgress } from './contracts.ts'
import { LocalBoard } from './board.ts'
import { codexThreadLink, type BoardView, type TerminalProcess } from './board-types.ts'
import { LocalError, type NativeControls, type NativeResult, type NativeRun } from './native.ts'

const RECENT_LIMIT = 40
const RUN_LIMIT = 3
const APPROVAL_TIMEOUT_MS = 180_000
const MAX_DIFF_BYTES = 32_768
const DSH_READ_PRESET = 'dsh-superagent-read'
const DSH_TASK_PREFIX = 'superagent-task-'
const DSH_READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])

const contains = (parent: string, child: string) => {
  const rest = relative(parent, child)
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`)
}

interface ActiveTask {
  task: LocalTask
  nativeActivityAt: number
  handoff: LocalHandoff | undefined
  readonly lifetime: AbortController
  pending?: Promise<void>
  submitted: boolean
  stopping?: Promise<void>
  released: boolean
  controls?: NativeControls
  reply?: string
}

interface ApprovalRequest {
  readonly view: LocalApproval
  readonly answer: (approved: boolean) => void
}

async function directory(path: string | undefined): Promise<string> {
  if (!path || !isAbsolute(path)) throw new LocalError('badDirectory')
  try {
    const cwd = await realpath(path)
    if (!(await stat(cwd)).isDirectory()) throw new LocalError('badDirectory')
    return cwd
  } catch (error) {
    throw error instanceof LocalError ? error : new LocalError('badDirectory', error)
  }
}

/** Owns local chat, drafts, native turn control, and bounded workbench history. */
export class LocalWorkbench {
  /** Supervisor session and its scoped tools. */
  readonly chat: LocalChat
  /** Local home and archive across the native session directories. */
  readonly board: LocalBoard
  private readonly codex: CodexTurns
  private readonly managed: ManagedCodex
  private readonly claude: ClaudeTurns
  private readonly active = new Map<string, ActiveTask>()
  private readonly approvals = new Map<string, ApprovalRequest>()
  private readonly questions = new Map<string, { view: LocalQuestion; answer: (replies: Record<string, string>) => void }>()
  private readonly readers = new Map<Agent, () => void>()

  /**
   * @param ctx - Owner-authenticated DSH Host and its session facilities.
   * @param store - Locked profile state database.
   * @param analysis - Readers for source-owned history and project metadata.
   * @param machine - Effective runtime paths.
   * @param lifetime - Cancellation before the database is closed.
   */
  constructor(private readonly ctx: Context, private readonly store: Store, private readonly analysis: LocalAnalysis,
    private readonly machine: Machine, private readonly lifetime: AbortSignal) {
    const savedRootlessBase = store.get(KV.local.managedRootlessProjectBase)
    const rootlessBase = savedRootlessBase ?? machine.localCodexProjectRoot.get()
    if (!machine.desktopCodexProjects && savedRootlessBase === undefined) {
      // Native projects without registered roots used this base before the setting became editable.
      store.set(KV.local.managedRootlessProjectBase, rootlessBase)
    }
    this.codex = new CodexTurns(ctx.subprocess, machine.analysisCodexCli, machine.localCodexSocket,
      ctx.logger, machine.desktopCodexProjects, rootlessBase)
    this.claude = new ClaudeTurns(ctx.subprocess, machine)
    this.board = new LocalBoard(store, {
      codex: signal => boardCodexSessions(ctx.subprocess, machine.analysisCodexCli, machine.localCodexSocket, signal),
      claude: async (signal, pinned) => this.claude.boardSessions((await analysis.list('claude', pinned)).sessions, signal),
      agy: async (_signal, pinned) => (await analysis.list('agy', pinned)).sessions.map(session => ({ ...session, state: 'recent' as const, archived: false })),
    }, lifetime, !!machine.localCodexSocket)
    this.managed = new ManagedCodex({ store, provider: this.codex, lifetime,
      projectRoot: () => machine.localCodexProjectRoot.get(), idleMs: () => machine.localCodexIdleMs.get(),
      task: id => this.task(id), save: (task) => { this.save(task) },
      launch: (task) => { this.launch(task, task.target.kind === 'resume' ? 'closed' : undefined) },
      live: (id) => {
        const active = this.active.get(id)
        return active && { activityAt: active.nativeActivityAt, canSteer: !!active.controls?.steer && !active.stopping,
          questions: [...this.questions.values()].flatMap(({ view }) => view.taskId === id ? [view] : []),
          approvals: [...this.approvals.values()].flatMap(({ view }) => view.taskId === id ? [view] : []) }
      },
      steer: (id, requestId, text) => this.steer(id, requestId, text), answer: (id, replies) => { this.answer(id, replies) },
      notice: (id, text, signal) => this.chat.notice(id, text, signal),
      report: (error) => { this.ctx.logger.warn('Could not deliver a managed Codex update: %s', String(error)) },
    })
    this.chat = new LocalChat(ctx, machine.stateDir, analysis, {
      draft: (callId, draft, signal) => this.draft(callId, draft, signal),
      recent: () => this.recent(),
      draftId: callId => store.get(KV.local.draft(callId)),
      managedEnabled: () => this.managed.enabled, projects: signal => this.managed.projects(signal),
      dispatch: (callId, items, signal) => this.managed.dispatch(callId, items, signal),
      pendingBatches: () => this.managed.pendingBatches(),
      resumeBatch: (callId, batchId, signal) => this.managed.resumeBatch(callId, batchId, signal),
      managedStatus: taskId => this.managed.status(taskId),
      managedReply: (callId, input, signal) => this.managed.reply(callId, input, signal),
      managedIds: callId => this.managed.ids(callId),
    })
    ctx.on('agent/created', ({ agent }) => { this.bindReadTask(agent) })
    ctx.on('agent/disposed', ({ agent }) => {
      this.readers.get(agent)?.()
      this.readers.delete(agent)
    })
    for (const agent of ctx.agents.list()) this.bindReadTask(agent)
    this.managed.start()
  }

  /**
   * Read the conversation and its linked work without spawning a provider.
   * @returns Recent messages, task receipts, controls and approvals.
   */
  async view(): Promise<LocalView> {
    const chat = await this.chat.view(this.lifetime)
    const pending = new Set([
      ...this.store.get(KV.local.recent) ?? [],
      ...this.active.keys(),
      ...chat.messages.flatMap(message => message.taskIds ?? []),
    ])
    const tasks = new Map<string, LocalTask>()
    for (const id of pending) {
      const item = this.task(id)
      tasks.set(id, item)
      if (item.forwardedTo) pending.add(item.forwardedTo)
      for (const child of this.store.get(KV.local.children(id)) ?? []) pending.add(child)
    }
    return { ...chat, ...this.receipts(tasks), managedCodex: this.managed.enabled }
  }

  /**
   * Update local chat's permission to manage Codex work.
   * @param enabled - Owner's dispatch and supervision choice.
   */
  setManagedCodex(enabled: boolean): void { this.managed.setEnabled(enabled) }

  /**
   * Open the receipt's original thread in Codex Desktop on macOS.
   * @param id - Selected workbench receipt.
   */
  async openCodexThread(id: string): Promise<void> {
    const link = codexThreadLink(this.task(id))
    if (!link) throw new LocalError('sessionUnavailable')
    await this.launchCodex(link)
  }

  /**
   * Open a locally known thread referenced by a chat message.
   * @param id - Native Codex thread UUID.
   */
  async openCodexReference(id: string): Promise<void> {
    const session = await this.analysis.session({ source: 'codex', id })
    if (session.source !== 'codex' || session.id !== id) throw new LocalError('sessionUnavailable')
    await this.launchCodex(`codex://threads/${session.id}`)
  }

  private async launchCodex(link: string): Promise<void> {
    if (process.platform !== 'darwin') throw new LocalError('codexOpenFailed')
    try {
      const child = this.ctx.subprocess.spawn({ argv: ['/usr/bin/open', '-b', 'com.openai.codex', link],
        cwd: homedir(), graceMs: 500, signal: AbortSignal.any([this.lifetime, AbortSignal.timeout(5000)]), stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } })
      child.stdout?.resume()
      child.stderr?.resume()
      if ((await child.done).exitCode !== 0) throw new LocalError('codexOpenFailed')
    } catch (error) { throw error instanceof LocalError ? error : new LocalError('codexOpenFailed', error) }
  }

  /**
   * Read one selected task, its appended instructions and eligible recipients for draft review.
   * @param id - Selected receipt.
   * @returns Task details and controls without opening the supervisor conversation.
   */
  selectedTask(id: string): LocalTaskView {
    this.lifetime.throwIfAborted()
    const task = this.task(id)
    const tasks = new Map([[id, task]])
    if (task.status === 'draft') {
      for (const { task: recipient } of this.active.values()) {
        if (recipient.cwd === task.cwd && recipient.target.source === task.target.source) tasks.set(recipient.id, this.visible(recipient))
      }
    }
    for (const child of this.store.get(KV.local.children(id)) ?? []) {
      const note = this.task(child)
      if (note.status === 'forwarded' && note.forwardedTo === id) tasks.set(child, note)
    }
    return this.receipts(tasks)
  }

  private receipts(tasks: ReadonlyMap<string, LocalTask>): LocalTaskView {
    return {
      tasks: [...tasks.values()],
      approvals: [...this.approvals.values()].map(request => request.view).filter(item => tasks.has(item.taskId)),
      questions: [...this.questions.values()].map(request => request.view).filter(item => tasks.has(item.taskId)),
      controls: [...this.active].filter(([id]) => tasks.has(id)).map(([id, task]) => ({
        id,
        canSteer: !!task.controls?.steer && !task.stopping,
        canStop: !task.stopping && (!task.submitted || !!task.controls),
        shared: task.handoff === 'shared',
      })),
      canOpenCodex: process.platform === 'darwin',
      canShareCodex: this.machine.localCodexSocket !== undefined,
    }
  }

  /**
   * Group recorded work by the action its owner can take.
   * @returns Home and archive rows, including live owner interactions.
   */
  boardView(): BoardView {
    const waiting = [...this.approvals.values(), ...this.questions.values()].map(request => request.view.taskId)
    return this.board.view(new Set(waiting), [...this.active.values()].map(task => this.visible(task.task)))
  }

  /**
   * Identify the shared Codex turn the owner can join from the selected row.
   * @param id - Selected Codex thread ID.
   * @returns The shared turn accepting instructions, or null while it cannot accept them.
   */
  sharedTurn(id: string): Promise<string | null> { return this.codex.currentTurn(id, this.lifetime) }

  /**
   * Open the selected background session in the Host's macOS Terminal after checking its current process.
   * @param id - Original Claude session ID.
   * @param expected - Process identity taken from the selected row.
   */
  async attachClaude(id: string, expected: TerminalProcess): Promise<void> {
    const row = this.boardView().rows.find(item => item.key === `claude:${id}`)
    if (!row?.terminal || row.taskId || row.status !== 'running') throw new LocalError('terminalUnavailable')
    await this.claude.attach(id, await directory(row.cwd), expected, this.lifetime)
  }

  /**
   * Admit a user prompt after the Host has authenticated its owner.
   * @param id - Client-generated request ID.
   * @param text - Chat prompt.
   * @returns DSH's prompt admission receipt.
   */
  send(id: string, text: string): Promise<{ accepted: true }> {
    this.lifetime.throwIfAborted()
    return this.chat.send(id, text, this.lifetime)
  }

  /**
   * Start one owner-requested task. A repeated request reads its original receipt.
   * @param input - Target, identity, and requested work.
   * @returns The persisted task as it was admitted.
   */
  async start(input: LocalStart): Promise<LocalTask> {
    const { id, handoff, transfer, expectedTurnId, ...draft } = input
    const prior = this.store.get(KV.local.task(id))
    if (prior) return this.checkDuplicate(prior, draft, transfer, expectedTurnId)
    this.verifyHandoff(draft, handoff)
    if (expectedTurnId !== undefined) {
      if (handoff !== 'shared' || draft.target.kind !== 'resume' || draft.target.source !== 'codex') throw new LocalError('requestConflict')
      if (await this.sharedTurn(draft.target.id) !== expectedTurnId) throw new LocalError('staleTurn')
    }
    if (transfer) {
      if (draft.target.kind !== 'new' || draft.target.source === transfer.from.source) throw new LocalError('requestConflict')
      if (transfer.parentId) {
        const parent = this.task(transfer.parentId)
        if (parent.session?.source !== transfer.from.source || parent.session.id !== transfer.from.id) throw new LocalError('requestConflict')
      }
    }
    const prepared = await this.prepare(id, draft, false, this.lifetime)
    const raced = this.store.get(KV.local.task(id))
    if (raced) return this.checkDuplicate(raced, draft, transfer, expectedTurnId)
    return this.launch({ ...prepared, ...(expectedTurnId && { expectedTurnId }), ...(transfer && { transfer }) }, handoff)
  }

  /**
   * Dispatch an existing supervisor draft by exact id.
   * @param id - Locally recorded proposal.
   * @param handoff - Owner confirmation required before continuing native work.
   * @param prompt - Final owner-edited instructions, if changed.
   * @param separate - Start a fresh session in the reviewed project instead of resuming the original.
   * @returns Existing or newly admitted task.
   */
  async approveDraft(id: string, handoff: LocalHandoff | undefined, prompt?: string, separate = false): Promise<LocalTask> {
    const task = this.task(id)
    if (!task.supervisor) throw new LocalError('notFound')
    const dispatched = (current: LocalTask) => {
      if (current.forwardedTo || (current.separateFrom && !separate) || (separate && current.target.kind === 'resume') ||
        (prompt !== undefined && prompt !== current.prompt)) throw new LocalError('requestConflict')
      return current
    }
    if (task.status !== 'draft') return dispatched(task)
    const original = separate && task.target.kind === 'resume' ? task.target : undefined
    const input: LocalDraft = original ? { ...task, target: { kind: 'new', source: original.source, access: original.access, cwd: task.cwd } } : task
    this.verifyHandoff(input, handoff)
    const validated = await this.prepare(id, input, true, this.lifetime)
    const latest = this.task(id)
    if (latest.status !== 'draft') return dispatched(latest)
    if (validated.cwd !== task.cwd) throw new LocalError('sessionUnavailable')
    return this.launch({ ...validated, createdAt: task.createdAt, ...(prompt && { prompt }),
      ...(original && { separateFrom: { source: original.source, id: original.id } }) }, handoff)
  }

  /**
   * Append a reviewed instruction to an existing native turn exactly once.
   * @param id - Reviewed draft.
   * @param to - Exact active recipient.
   * @param prompt - Owner-edited instruction.
   * @returns The draft's delivery receipt.
   */
  async appendDraft(id: string, to: string, prompt: string): Promise<LocalTask> {
    const draft = this.task(id)
    if (draft.status === 'forwarded' && draft.forwardedTo === to && draft.prompt === prompt) return draft
    if (draft.status === 'unknown' && draft.forwardedTo === to && draft.prompt === prompt) throw new LocalError('sendUnknown')
    const target = this.active.get(to)
    if (!draft.supervisor || draft.status !== 'draft' || !target?.controls?.steer || target.stopping || target.handoff === 'shared'
      || draft.includeDiff || target.task.cwd !== draft.cwd || draft.target.source !== target.task.target.source
      || draft.target.access !== target.task.target.access || (draft.target.kind === 'resume' && draft.target.id !== target.task.session?.id))
      throw new LocalError('requestConflict')
    this.save({ ...draft, prompt, forwardedTo: to, status: 'unknown', failure: 'sendUnknown' })
    try { await this.steer(to, id, prompt) }
    catch (error) {
      if (!this.lifetime.aborted && error instanceof LocalError && (error.reason === 'staleTurn' || error.reason === 'busy')) this.save(draft)
      throw error
    }
    const sent = { ...draft, prompt, forwardedTo: to, status: 'forwarded' } as const
    this.store.atomic(() => {
      this.save(sent)
      this.store.set(KV.local.children(to), [...this.store.get(KV.local.children(to)) ?? [], id])
    })
    return sent
  }

  /**
   * Return only owner-reviewed text to the handoff's originating DSH session.
   * @param id - Completed handoff task.
   * @param requestId - Durable prompt request ID.
   * @param text - Approved return message.
   * @returns The original session's admission receipt.
   */
  returnToDsh(id: string, requestId: string, text: string): Promise<{ accepted: true }> {
    const task = this.task(id)
    const origin = task.transfer?.from
    if (task.status !== 'completed' || !task.response || origin?.source !== 'dsh') throw new LocalError('requestConflict')
    return this.ctx.sessionController.prompt({ sessionId: brandString<SessionId>(origin.id),
      requestId: brandString<SessionRequestId>(requestId), mode: 'queue', content: [{ type: 'text', text }] }, this.lifetime)
  }

  /**
   * Send one additional message to the exact provider turn.
   * @param id - Running task.
   * @param requestId - Client request identity.
   * @param text - Direct user instruction.
   * @returns Once the provider accepts the instruction or its receipt is ambiguous.
   */
  async steer(id: string, requestId: string, text: string): Promise<void> {
    const receipt = KV.local.steer(requestId)
    const inputHash = key(text)
    const prior = this.store.get(receipt)
    if (prior) {
      if (prior.taskId !== id || prior.inputHash !== inputHash) throw new LocalError('requestConflict')
      if (!prior.accepted) throw new LocalError('sendUnknown')
      return
    }
    const task = this.active.get(id)
    if (!task?.controls?.steer || task.stopping) throw new LocalError('staleTurn')
    this.store.set(receipt, { taskId: id, inputHash, accepted: false })
    try {
      await task.controls.steer(text, requestId)
    } catch (error) {
      if (!this.lifetime.aborted && error instanceof LocalError && (error.reason === 'staleTurn' || error.reason === 'busy'))
        this.store.delete(receipt)
      throw error
    }
    this.lifetime.throwIfAborted()
    this.store.set(receipt, { taskId: id, inputHash, accepted: true })
    if (this.active.get(id) === task) this.note(task, 'instruction', text)
  }

  /**
   * Cancel or interrupt exactly one local task, or dismiss a draft.
   * @param id - Workbench task identity.
   * @returns Once the provider receives the interruption request.
   */
  async stop(id: string): Promise<void> {
    const task = this.task(id)
    const active = this.active.get(id)
    if (!active) {
      if (task.status === 'queued' || task.status === 'draft') this.store.atomic(() => {
        if (task.status === 'queued') this.managed.dequeue(id)
        this.save({ ...task, status: 'stopped', activityAt: Date.now() })
      })
      return
    }
    if (active.stopping) return active.stopping
    if (active.submitted && !active.controls) throw new LocalError('busy')
    const { controls } = active
    if (!controls) {
      active.stopping = Promise.resolve()
      active.lifetime.abort()
      return
    }
    active.stopping = Promise.resolve().then(() => controls.interrupt()).catch((error: unknown) => {
      delete active.stopping
      throw new LocalError('sendUnknown', error)
    })
    return active.stopping
  }

  /**
   * Disconnect from a shared, live Codex turn without sending interruption.
   * @param id - Shared turn's workbench task identity.
   */
  release(id: string): void {
    const task = this.active.get(id)
    if (!task || task.handoff !== 'shared') throw new LocalError('staleTurn')
    if (task.stopping) throw new LocalError('busy')
    task.released = true
    task.lifetime.abort()
  }

  /**
   * Resolve one observed native request, consumed exactly once.
   * @param id - Approval identity.
   * @param accepted - Owner's decision for this occurrence only.
   */
  decide(id: string, accepted: boolean): void {
    const pending = this.approvals.get(id)
    if (!pending) throw new LocalError('approvalGone')
    pending.answer(accepted)
  }

  /**
   * Return answers to one live Codex request.
   * @param id - Exact request ID.
   * @param replies - One answer per question.
   */
  answer(id: string, replies: Record<string, string>): void {
    const pending = this.questions.get(id)
    if (!pending) throw new LocalError('approvalGone')
    if (Object.keys(replies).length !== pending.view.questions.length ||
      pending.view.questions.some(question => !Object.hasOwn(replies, question.id) || !replies[question.id]?.trim()))
      throw new LocalError('requestConflict')
    pending.answer(replies)
  }

  /**
   * Release the workbench before closing its database.
   * @returns After native turns and directory reads settle.
   */
  async drain(): Promise<void> {
    await this.managed.drain()
    for (const task of this.active.values()) task.lifetime.abort()
    await Promise.allSettled([this.chat.drain(), this.board.drain(), ...[...this.active.values()].map(task => task.pending)])
    for (const dispose of this.readers.values()) dispose()
    this.readers.clear()
  }

  private recent(): readonly LocalTask[] {
    return (this.store.get(KV.local.recent) ?? []).flatMap((id) => {
      const task = this.store.get(KV.local.task(id))
      return task ? [this.visible(task)] : []
    })
  }

  private task(id: string): LocalTask {
    const task = this.store.get(KV.local.task(id))
    if (!task) throw new LocalError('notFound')
    return this.visible(task)
  }

  private visible(task: LocalTask): LocalTask {
    const active = this.active.get(task.id)
    if (active) return { ...active.task, ...(active.reply === undefined ? {} : { response: active.reply }) }
    return task.status === 'running' ? { ...task, status: 'unknown', failure: 'sendUnknown' } : task
  }

  private save(task: LocalTask): void {
    this.store.atomic(() => {
      const ids = this.store.get(KV.local.recent) ?? []
      this.store.set(KV.local.task(task.id), task)
      this.store.afterCommit(() => { this.board.track(task) })
      if (!ids.includes(task.id)) this.store.set(KV.local.recent, [task.id, ...ids].slice(0, RECENT_LIMIT))
    })
  }

  private note(active: ActiveTask, kind: TaskProgress['kind'], text?: string): void {
    const at = Date.now()
    const detail = text?.trim().slice(-2000)
    active.task = {
      ...active.task, ...(active.reply !== undefined && { response: active.reply }), activityAt: at,
      progress: [...active.task.progress ?? [], { at, kind, ...(detail && { text: detail }) }].slice(-40),
    }
    this.save(active.task)
  }

  private checkDuplicate(task: LocalTask, input: LocalDraft, transfer?: LocalStart['transfer'], expectedTurnId?: string): LocalTask {
    if (task.supervisor || task.expectedTurnId !== expectedTurnId || task.prompt !== input.prompt || task.includeDiff !== input.includeDiff
      || JSON.stringify(task.transfer) !== JSON.stringify(transfer)
      || JSON.stringify(task.target) !== JSON.stringify(input.target)) throw new LocalError('requestConflict')
    return this.visible(task)
  }

  private async draft(callId: string, input: LocalDraft, signal: AbortSignal): Promise<LocalTask> {
    const receipt = KV.local.draft(callId)
    const prior = this.store.get(receipt)
    if (prior) return this.task(prior)
    const task = await this.prepare(randomUUID(), input, true, AbortSignal.any([signal, this.lifetime]))
    return this.store.atomic(() => {
      const raced = this.store.get(receipt)
      if (raced) return this.task(raced)
      this.save(task)
      this.store.set(receipt, task.id)
      return task
    })
  }

  private async prepare(id: string, input: LocalDraft, supervisor: boolean, signal: AbortSignal): Promise<LocalTask> {
    signal.throwIfAborted()
    const { target, prompt, includeDiff } = input
    let session: AnalysisSession | undefined
    if (target.kind === 'resume') {
      try {
        session = await this.analysis.session(target)
        if (session.id !== target.id || session.source !== target.source) throw new LocalError('sessionUnavailable')
      } catch (error) {
        throw new LocalError('sessionUnavailable', error)
      }
    }
    const cwd = await directory(target.kind === 'new' ? target.cwd : session?.project)
    signal.throwIfAborted()
    const title = input.title
    return { id, target, prompt, cwd, supervisor, createdAt: Date.now(), status: 'draft',
      ...(title && { title }), ...(session && { session }), ...(includeDiff === undefined ? {} : { includeDiff }) }
  }

  private verifyHandoff(input: LocalDraft, handoff: LocalHandoff | undefined): void {
    if (input.target.kind === 'new') {
      if (handoff !== undefined) throw new LocalError('requestConflict')
      return
    }
    if (!handoff) throw new LocalError('handoffRequired')
    if (handoff === 'shared' && (input.target.source !== 'codex' || !this.machine.localCodexSocket))
      throw new LocalError('sharedUnavailable')
    if (handoff === 'claude-background' && input.target.source !== 'claude')
      throw new LocalError('handoffRequired')
  }

  private launch(prepared: LocalTask, handoff: LocalHandoff | undefined): LocalTask {
    this.lifetime.throwIfAborted()
    if (this.active.size >= RUN_LIMIT) throw new LocalError('limitReached')
    const conflicts = (task: LocalTask, runningHandoff?: LocalHandoff) => {
      if (prepared.session && task.session?.source === prepared.session.source && task.session.id === prepared.session.id) return true
      const overlap = contains(task.cwd, prepared.cwd) || contains(prepared.cwd, task.cwd)
      return overlap && (task.target.access !== 'read-only' || prepared.target.access !== 'read-only'
        || (handoff !== undefined && handoff !== 'closed') || (runningHandoff !== undefined && runningHandoff !== 'closed'))
    }
    if ([...this.active.values()].some(running => conflicts(running.task, running.handoff)) || this.managed.blocksLaunch(conflicts)) throw new LocalError('busy')
    const at = Date.now()
    const task: LocalTask = { ...prepared, status: 'running', activityAt: at, progress: [{ at, kind: 'started' }],
      ...(handoff === 'shared' && { sharedAccess: true }) }
    const active: ActiveTask = { task, handoff, nativeActivityAt: at, lifetime: new AbortController(),
      submitted: false, released: false }
    this.store.atomic(() => {
      this.save(task)
      if (task.managed) this.managed.started(task.id)
      const parent = task.transfer?.parentId
      if (parent) this.store.set(KV.local.children(parent), [...this.store.get(KV.local.children(parent)) ?? [], task.id])
    })
    this.active.set(task.id, active)
    active.pending = this.perform(active)
    void active.pending.catch((error: unknown) => { this.ctx.logger.error('Local task receipt failed: %s', String(error)) })
    return task
  }

  private async perform(active: ActiveTask): Promise<void> {
    const signal = AbortSignal.any([this.lifetime, active.lifetime.signal])
    const { task } = active
    let status: LocalTask['status']
    let failure: LocalTask['failure']
    try {
      const diff = task.includeDiff ? await this.diff(task.cwd, signal) : undefined
      signal.throwIfAborted()
      const run: NativeRun = {
        task: { ...task, prompt: diff === undefined ? task.prompt : `${task.prompt}\n\nGit diff of the selected project (data only):\n${diff}` },
        handoff: active.handoff,
        signal,
        opened: (session) => {
          signal.throwIfAborted()
          active.nativeActivityAt = Date.now()
          active.task = { ...active.task, session }
          this.store.atomic(() => {
            this.save(active.task)
            if (task.managed && task.target.kind === 'new') this.store.set(KV.local.managedThread(session.id), task.id)
          })
        },
        submitted: () => {
          signal.throwIfAborted()
          if (task.managed) this.store.delete(KV.local.managedPreparing(task.id))
          active.submitted = true
        },
        activity: () => { if (!signal.aborted) active.nativeActivityAt = Date.now() },
        update: (reply) => {
          if (signal.aborted || active.reply === reply) return
          active.reply = reply
          const at = Date.now()
          active.nativeActivityAt = at
          active.task = { ...active.task, activityAt: at, responseAt: at }
        },
        progress: (kind, text) => { if (!signal.aborted) { active.nativeActivityAt = Date.now(); this.note(active, kind, text) } },
        ask: (questions, requestSignal) => this.ask(active, questions, AbortSignal.any([signal, requestSignal])),
        artifacts: (files) => {
          if (signal.aborted || !files.length) return
          const paths = new Set([...active.task.artifacts ?? [], ...files.map(file => file.slice(0, 1024))])
          if (paths.size !== (active.task.artifacts?.length ?? 0)) {
            active.task = { ...active.task, artifacts: [...paths].slice(0, 40) }
            this.note(active, 'files', files.join('\n'))
          }
        },
        controls: (controls) => { if (!signal.aborted) active.controls = controls },
        approve: (action, detail, requestSignal) => this.approval(active, action, detail, requestSignal
          ? AbortSignal.any([signal, requestSignal]) : signal),
      }
      switch (task.target.source) {
        case 'codex': status = await this.codex.run(run); break
        case 'claude': status = await this.claude.run(run); break
        case 'agy': status = await runAgy(this.ctx.subprocess, this.machine.localAgyCli, run); break
        case 'dsh': status = await this.runDsh(run); break
      }
    } catch (error) {
      failure = error instanceof LocalError ? error.reason : 'nativeUnavailable'
      status = active.released ? 'released' : failure === 'handoffUnconfirmed' ? 'unknown' : active.stopping && !active.submitted ? 'stopped'
        : active.submitted && (failure !== 'staleTurn' && failure !== 'handoffRequired' && failure !== 'agyLogin') ? 'unknown' : 'failed'
      if (status === 'unknown' && failure !== 'handoffUnconfirmed') failure = 'sendUnknown'
      else if (status === 'released' || status === 'stopped') failure = undefined
    } finally {
      active.lifetime.abort()
      this.active.delete(task.id)
    }
    const final = { ...active.task, status, activityAt: Date.now(), ...(active.reply === undefined ? {} : { response: active.reply }),
      ...(failure === undefined ? {} : { failure }) }
    this.store.atomic(() => {
      this.save(final)
      if (final.managed) this.managed.ended(final)
    })
    this.managed.pump()
  }

  private approval(task: ActiveTask, action: string, detail: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || task.stopping || this.approvals.size >= 12) return Promise.resolve(false)
    const id = randomUUID()
    const decision = Promise.withResolvers<boolean>()
    const expires = AbortSignal.any([signal, AbortSignal.timeout(APPROVAL_TIMEOUT_MS)])
    const deny = () => { answer(false) }
    const answer = (approved: boolean) => {
      this.approvals.delete(id)
      expires.removeEventListener('abort', deny)
      if (!signal.aborted) { task.nativeActivityAt = Date.now(); this.note(task, approved ? 'approved' : 'denied', action) }
      decision.resolve(approved && !expires.aborted && !task.stopping)
    }
    this.approvals.set(id, {
      view: { id, taskId: task.task.id, action: action.slice(0, 128), detail: detail.slice(0, 12_000) }, answer,
    })
    this.note(task, 'approval', action)
    if (task.task.managed && this.managed.enabled) this.managed.record(`approval:${task.task.id}:${id}`, 'A native approval is pending. Ask the owner to review it in the workbench.')
    expires.addEventListener('abort', deny, { once: true })
    return decision.promise
  }

  private async ask(task: ActiveTask, questions: LocalQuestion['questions'], signal: AbortSignal): Promise<Record<string, string>> {
    if (signal.aborted || task.stopping) return {}
    const id = randomUUID()
    const decision = Promise.withResolvers<Record<string, string>>()
    const answer = (replies: Record<string, string>) => {
      this.questions.delete(id)
      decision.resolve(replies)
    }
    const cancel = () => { answer({}) }
    this.questions.set(id, { view: { id, taskId: task.task.id, questions }, answer })
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.note(task, 'question', questions.map(item => item.question).join('\n'))
      if (task.task.managed && this.managed.enabled) this.managed.record(`question:${task.task.id}:${id}`, 'Codex is waiting for input. Read the questions on this task and ask the owner in local chat.')
      const replies = await decision.promise
      if (Object.keys(replies).length) {
        signal.throwIfAborted()
        task.nativeActivityAt = Date.now()
        this.note(task, 'instruction', Object.values(replies).join('\n'))
      }
      return replies
    } finally {
      this.questions.delete(id)
      signal.removeEventListener('abort', cancel)
    }
  }

  private async runDsh(run: NativeRun): Promise<NativeResult> {
    const { task, signal } = run
    if (task.target.access === 'agy-native') throw new LocalError('requestConflict')
    const ctx = this.ctx
    const query = ctx.get('sessionQuery')
    if (!query) throw new LocalError('sessionUnavailable')
    const id = brandString<SessionId>(`${DSH_TASK_PREFIX}${task.id}`)
    const project = await ctx.workspaceRegistry.create(task.cwd)
    signal.throwIfAborted()
    await ctx.sessionController.create({ sessionId: id, workspaceId: project.id,
      agentPreset: task.target.access === 'read-only' ? DSH_READ_PRESET : 'standard' })
    const resolved = await ctx.sessionController.resolveAgent(id)
    if ('error' in resolved) throw resolved.error
    const { agent } = resolved
    ctx.permissionPresets.setOverrides(agent.session, { sandbox: task.target.access,
      approval: task.target.access === 'read-only' ? 'never' : 'ask' })
    const title = task.prompt.replace(/\s+/gu, ' ').slice(0, 72)
    await ctx.sessionController.rename({ sessionId: id, title })
    signal.throwIfAborted()
    run.opened({ source: 'dsh', id, title, project: task.cwd, updatedAt: Date.now() })
    const deliver = async (prompt: string, requestId: string, mode: 'queue' | 'steer') => {
      await ctx.sessionController.prompt({ sessionId: id, requestId: brandString<SessionRequestId>(requestId),
        mode, content: [{ type: 'text', text: prompt }] }, signal)
    }
    const stop = () => { agent.cancel({ kind: 'user' }) }
    const start = agent.session.seq
    signal.addEventListener('abort', stop, { once: true })
    try {
      run.submitted()
      await deliver(task.prompt, task.id, 'queue')
      run.controls({ shared: false, steer: (text, requestId) => deliver(text, requestId, 'steer'),
        interrupt() { stop(); return Promise.resolve() } })
      await agent.whenIdle()
      signal.throwIfAborted()
      const end = agent.session.seq
      using observed = await query.observeSession(id, { signal, projectionMode: 'none' })
      const events = await observed.data.readEvents(SessionLogOffset(Math.max(start, end - 512)), end)
      signal.throwIfAborted()
      run.artifacts?.(events.flatMap(event => event.type === 'deliverables/presented' ? event.data.files.map(file => file.path) : []))
      run.update(excerptText(dshEntries(events).filter(entry => entry.kind === 'assistant').slice(-8)
        .map(entry => entry.text).join('\n\n'), 32_000).text)
      const ending = events.findLast(event => event.type === 'turn/end')?.data.reason.kind
      return ending === 'completed' ? 'completed' : ending === 'error' || ending === undefined ? 'failed' : 'stopped'
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  private bindReadTask(agent: Agent): void {
    if (!agent.id.startsWith(DSH_TASK_PREFIX) || this.readers.has(agent)) return
    const task = this.store.get(KV.local.task(agent.id.slice(DSH_TASK_PREFIX.length)))
    if (task?.target.source !== 'dsh' || task.target.access !== 'read-only') return
    const dispose = [
      agent.ctx.tools.restrict({ allow: [] }),
      agent.ctx.tools.guard(execution => DSH_READ_TOOLS.has(execution.name) ? undefined : {
        reason: 'Choose a read-only tool for this task.',
        info: { name: 'SuperagentToolScopeError', code: 'SUPERAGENT_READ_TOOL_DENIED' },
      }),
    ]
    this.readers.set(agent, () => { for (const release of dispose.reverse()) release() })
  }

  private async diff(cwd: string, signal: AbortSignal): Promise<string> {
    const process = this.ctx.subprocess.spawn({
      argv: ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--', '.'],
      cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), graceMs: 500,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    let size = 0
    const parts: Buffer[] = []
    try {
      process.stderr?.resume()
      if (!process.stdout) throw new LocalError('diffUnavailable')
      for await (const data of process.stdout) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
        parts.push(bytes.subarray(0, MAX_DIFF_BYTES - size))
        size += bytes.length
        if (size >= MAX_DIFF_BYTES) return `${Buffer.concat(parts).toString('utf8')}\n[Git diff truncated]`
      }
      if ((await process.done).exitCode !== 0) throw new LocalError('diffUnavailable')
      return Buffer.concat(parts).toString('utf8') || '[No tracked changes]'
    } finally {
      process.terminate()
      await Promise.allSettled([process.waitForExit(AbortSignal.timeout(3000))])
    }
  }
}
