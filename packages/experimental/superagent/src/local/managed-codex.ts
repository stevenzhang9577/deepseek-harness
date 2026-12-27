/** Dispatch, activity checks, and addressed replies for the local owner's managed Codex tasks. */
import { randomUUID } from 'node:crypto'
import { excerptText } from '../analysis/contracts.ts'
import type { Store } from '../app/store.ts'
import { key } from '../core/ids.ts'
import { KV } from '../kv.ts'
import type { CodexTurns } from './codex.ts'
import type { CodexProject } from './codex-projects.ts'
import type { LocalApproval, LocalQuestion, LocalTask, ManagedCodexItem, ManagedCodexReply } from './contracts.ts'
import { LocalError } from './native.ts'

function recipient(task: LocalTask) {
  return { taskId: task.id, status: task.status, ...(task.session && { threadId: task.session.id }) }
}

interface LiveTurn {
  activityAt: number
  canSteer: boolean
  questions: readonly LocalQuestion[]
  approvals: readonly LocalApproval[]
}

function taskStatus(task: LocalTask, project: string, live: LiveTurn | undefined, canNudge: boolean) {
  const latest = task.progress?.at(-1)
  const goal = excerptText(task.prompt, 1600)
  const response = task.response === undefined ? undefined : excerptText(task.response, 2400)
  return { ...recipient(task), ...(task.title && { title: task.title }), goal: goal.text,
    project, cwd: task.cwd, ...(task.failure && { failure: task.failure }),
    activityAt: live?.activityAt ?? task.activityAt ?? task.createdAt,
    ...(latest && { latest }), ...(response && { response: response.text }), ...((goal.clipped || response?.clipped) && { partial: true }),
    questions: live?.questions ?? [], approvals: live?.approvals.map(({ id, action }) => ({ id, action })) ?? [], canNudge }
}

interface Host {
  store: Store
  provider: Pick<CodexTurns, 'projects' | 'resolveProject' | 'verifyManagedIdle'>
  projectRoot(): string
  idleMs(): number
  lifetime: AbortSignal
  task(id: string): LocalTask
  save(task: LocalTask): void
  launch(task: LocalTask): void
  live(id: string): LiveTurn | undefined
  steer(id: string, requestId: string, text: string): Promise<void>
  answer(requestId: string, replies: Record<string, string>): void
  notice(id: string, text: string, signal: AbortSignal): Promise<void>
  report(error: unknown): void
}

const progressRequest = 'Check the progress of the original assignment. Continue within its requested scope, or report the specific blocker or decision needed from the owner. Check existing work before repeating any action.'
const desktopBatchId = (callId: string) => key('desktop-project', callId)

/** The exact saved dispatch a person can resume after trusting its project folder in Codex Desktop. */
export class PendingDesktopBatch extends LocalError {
  constructor(readonly batchId: string, readonly project: ManagedCodexItem['project']) { super('desktopProjectPending') }
}

/** Retains accepted batches, resumes queued work, and supervises only turns owned by this workbench. */
export class ManagedCodex {
  private readonly stopping = new AbortController()
  private readonly signal: AbortSignal
  private timer?: ReturnType<typeof setInterval>
  private delivery: Promise<void> | undefined
  private readonly checking = new Map<string, Promise<void>>()
  private readonly quiet = new Map<string, { since: number; nudged: boolean; escalated: boolean }>()

  constructor(private readonly host: Host) {
    this.signal = AbortSignal.any([host.lifetime, this.stopping.signal])
  }

  /** Whether the owner allows dispatch and automatic follow-ups. */
  get enabled(): boolean { return this.host.store.get(KV.local.managedEnabled) === true }

  /** Recover unstarted work and report interrupted delivery without replaying a submitted turn. */
  start(): void {
    const { store } = this.host
    store.atomic(() => {
      for (const batchId of store.get(KV.local.managedPendingBatches) ?? []) {
        const batchKey = KV.local.managedDesktopBatch(batchId)
        const batch = store.get(batchKey)
        if (batch?.items && batch.projectRoot === undefined) {
          store.set(batchKey, { ...batch, projectRoot: this.host.projectRoot() })
        }
      }
      for (const id of store.get(KV.local.managedRunning) ?? []) {
        const task = store.get(KV.local.task(id))
        if (task?.status !== 'running') continue
        if (store.get(KV.local.managedPreparing(id))) {
          store.delete(KV.local.managedPreparing(id))
          this.host.save({ ...task, status: 'failed', failure: 'notSubmitted' })
          this.record(`finished:${id}`, 'The host restarted before submission. Tell the owner the task was not sent and ask before retrying.')
          continue
        }
        this.host.save({ ...task, status: 'unknown', failure: 'sendUnknown' })
        this.hold(task)
        this.record(`finished:${id}`, 'The host restarted during this turn. Check the original thread with the owner before continuing.')
      }
      store.delete(KV.local.managedRunning)
    })
    this.schedule()
  }

  /**
   * Pause or resume dispatch and supervision without interrupting active turns.
   * @param enabled - Whether the owner authorizes dispatch and follow-ups.
   */
  setEnabled(enabled: boolean): void {
    this.signal.throwIfAborted()
    this.host.store.set(KV.local.managedEnabled, enabled)
    this.schedule()
  }

  private requireEnabled(): void {
    this.signal.throwIfAborted()
    if (!this.enabled) throw new LocalError('managedDisabled')
  }

  /**
   * List projects available for managed dispatch.
   * @param signal - Caller lifetime.
   * @returns Native project names, IDs and roots.
   */
  projects(signal: AbortSignal): Promise<CodexProject[]> {
    this.requireEnabled()
    return this.host.provider.projects(AbortSignal.any([this.signal, signal]))
  }

  private previous(callId: string, hash: string): LocalTask[] | undefined {
    const { store } = this.host
    const receipt = store.get(KV.local.managedCall(callId))
    if (!receipt) return undefined
    if (receipt.hash !== hash) throw new LocalError('requestConflict')
    if (receipt.steering && !store.get(KV.local.steer(callId))?.accepted) throw new LocalError('sendUnknown')
    return receipt.ids.map(id => this.host.task(id))
  }

  /**
   * Resolve a dispatch or a confirmed batch retry to its receipts.
   * @param callId - Tool call that dispatched or resumed the batch.
   * @returns Task IDs in dispatch order.
   */
  ids(callId: string): readonly string[] {
    const { store } = this.host
    const original = store.get(KV.local.managedResume(callId))
    return store.get(KV.local.managedCall(original ?? callId))?.ids ?? []
  }

  /**
   * List batches waiting for Desktop folder registration.
   * @returns Batch identifiers, timestamps and selected projects with task titles.
   */
  pendingBatches(): { batchId: string; createdAt: number; items: Pick<ManagedCodexItem, 'title' | 'project'>[] }[] {
    this.requireEnabled()
    const { store } = this.host
    return (store.get(KV.local.managedPendingBatches) ?? []).flatMap((batchId) => {
      const batch = store.get(KV.local.managedDesktopBatch(batchId))
      if (!batch?.items) return []
      return [{ batchId, createdAt: batch.createdAt, items: batch.items.map(({ title, project }) => ({ title, project })) }]
    })
  }

  /**
   * Recheck project registration using the saved tasks and permissions.
   * @param callId - Confirmation tool call.
   * @param batchId - Pending Desktop registration.
   * @param signal - Caller lifetime.
   * @returns Original receipts for a retry or newly admitted tasks.
   */
  async resumeBatch(callId: string, batchId: string, signal: AbortSignal): Promise<readonly LocalTask[]> {
    this.requireEnabled()
    signal.throwIfAborted()
    const { store } = this.host
    const batch = store.get(KV.local.managedDesktopBatch(batchId))
    if (!batch) throw new LocalError('notFound')
    const original = store.get(KV.local.managedResume(callId))
    if ((original && original !== batch.callId) || store.get(KV.local.managedCall(callId))
      || store.get(KV.local.managedDesktopBatch(desktopBatchId(callId)))) throw new LocalError('requestConflict')
    if (!original) store.set(KV.local.managedResume(callId), batch.callId)
    const receipts = this.previous(batch.callId, batch.hash)
    if (receipts) return receipts
    if (!batch.items) throw new LocalError('notFound')
    return this.dispatch(batch.callId, batch.items, signal)
  }

  /**
   * Resolve all assignments before admitting a batch.
   * @param callId - Stable tool call ID for retries.
   * @param items - Assignments and selected projects.
   * @param signal - Caller lifetime.
   * @returns The admitted receipts, including tasks waiting for a slot or writer.
   */
  async dispatch(callId: string, items: readonly ManagedCodexItem[], signal: AbortSignal): Promise<readonly LocalTask[]> {
    this.requireEnabled()
    signal.throwIfAborted()
    if (!items.length || items.length > 12) throw new LocalError('limitReached')
    const { store } = this.host
    const hash = key('dispatch', JSON.stringify(items))
    const batchId = desktopBatchId(callId)
    const batchKey = KV.local.managedDesktopBatch(batchId)
    const saved = store.get(batchKey)
    if ((saved && saved.hash !== hash) || store.get(KV.local.managedResume(callId))) throw new LocalError('requestConflict')
    const prior = this.previous(callId, hash)
    if (prior) return prior
    const tasks: LocalTask[] = []
    const operation = AbortSignal.any([signal, this.signal])
    const projectRoot = saved?.projectRoot ?? this.host.projectRoot()
    const saveBeforeDesktopOpen = () => {
      operation.throwIfAborted()
      this.requireEnabled()
      store.atomic(() => {
        const waiting = store.get(batchKey)
        if ((waiting && waiting.hash !== hash) || store.get(KV.local.managedResume(callId))) throw new LocalError('requestConflict')
        if (waiting || this.previous(callId, hash)) return
        store.set(batchKey, { callId, hash, createdAt: Date.now(), items, projectRoot })
        store.set(KV.local.managedPendingBatches, [...store.get(KV.local.managedPendingBatches) ?? [], batchId])
      })
    }
    for (const item of items) {
      this.requireEnabled()
      let project: Awaited<ReturnType<CodexTurns['resolveProject']>>
      try { project = await this.host.provider.resolveProject(item.project, projectRoot, operation, saveBeforeDesktopOpen) }
      catch (error) {
        if (!(error instanceof LocalError) || error.reason !== 'desktopProjectPending') throw error
        saveBeforeDesktopOpen()
        const admitted = this.previous(callId, hash)
        if (admitted) return admitted
        throw new PendingDesktopBatch(batchId, item.project)
      }
      tasks.push({ id: randomUUID(), supervisor: true, status: 'queued', createdAt: Date.now(), title: item.title, prompt: item.prompt,
        cwd: project.cwd, target: { kind: 'new', source: 'codex', cwd: project.cwd, access: item.access },
        managed: { projectId: project.id, projectName: project.name } })
    }
    operation.throwIfAborted()
    this.requireEnabled()
    return this.previous(callId, hash) ?? this.enqueue(callId, hash, tasks, batchId)
  }

  private enqueue(callId: string, hash: string, tasks: LocalTask[], batchId?: string): LocalTask[] {
    const { store } = this.host
    const ids = tasks.map(task => task.id)
    store.atomic(() => {
      if (batchId) {
        const batchKey = KV.local.managedDesktopBatch(batchId)
        const saved = store.get(batchKey)
        if (saved) {
          if (saved.hash !== hash) throw new LocalError('requestConflict')
          store.set(batchKey, { callId, hash, createdAt: saved.createdAt })
          store.set(KV.local.managedPendingBatches, (store.get(KV.local.managedPendingBatches) ?? []).filter(id => id !== batchId))
        }
      }
      for (const task of tasks) {
        this.host.save(task)
        if (task.session) store.set(KV.local.managedThread(task.session.id), task.id)
        const parent = task.managed?.parentId
        if (parent) store.set(KV.local.children(parent), [...store.get(KV.local.children(parent)) ?? [], task.id])
      }
      store.set(KV.local.managedQueue, [...store.get(KV.local.managedQueue) ?? [], ...ids])
      store.set(KV.local.managedCall(callId), { hash, ids })
    })
    this.pump()
    return ids.map(id => this.host.task(id))
  }

  /** Run independent waiting tasks as soon as any provider releases a slot. */
  pump(): void {
    if (this.signal.aborted || !this.enabled) return
    for (const id of this.host.store.get(KV.local.managedQueue) ?? []) {
      const task = this.host.task(id)
      if (task.status !== 'queued') continue
      try { this.host.launch(task) }
      catch (error) {
        if (error instanceof LocalError && error.reason === 'limitReached') break
        if (error instanceof LocalError && error.reason === 'busy') continue
        throw error
      }
    }
  }

  /**
   * Reserve a live slot and record that Codex has yet to receive the prompt.
   * @param id - Queued task entering preparation.
   */
  started(id: string): void {
    const { store } = this.host
    this.dequeue(id)
    store.set(KV.local.managedPreparing(id), true)
    store.set(KV.local.managedRunning, [...store.get(KV.local.managedRunning) ?? [], id])
  }

  /**
   * Remove a receipt from the pending dispatch list.
   * @param id - Queued receipt that started or was cancelled.
   */
  dequeue(id: string): void {
    const { store } = this.host
    store.set(KV.local.managedQueue, (store.get(KV.local.managedQueue) ?? []).filter(old => old !== id))
  }

  private hold(task: LocalTask): void {
    if (!task.session) return
    const { store } = this.host
    store.set(KV.local.managedUncertain, [...new Set([...(store.get(KV.local.managedUncertain) ?? []), task.id])])
  }

  private releaseHold(id: string): void {
    const { store } = this.host
    store.set(KV.local.managedUncertain, (store.get(KV.local.managedUncertain) ?? []).filter(old => old !== id))
  }

  /**
   * Keep the thread and writer reservation until Codex confirms a terminal turn.
   * @param conflicts - Whether the proposed task overlaps a reserved thread or project.
   * @returns Whether the proposed task must wait.
   */
  blocksLaunch(conflicts: (task: LocalTask) => boolean): boolean {
    const blocked = (this.host.store.get(KV.local.managedUncertain) ?? []).map(id => this.host.task(id)).filter(conflicts)
    for (const task of blocked) {
      if (this.checking.has(task.id)) continue
      const check = this.host.provider.verifyManagedIdle(task, this.signal).then(() => {
        if (this.signal.aborted) return
        this.releaseHold(task.id)
        this.pump()
      }).catch((error: unknown) => {
        if (!this.signal.aborted && !(error instanceof LocalError)) this.host.report(error)
      }).finally(() => { this.checking.delete(task.id) })
      this.checking.set(task.id, check)
    }
    return blocked.length > 0
  }

  /**
   * Commit a terminal notice together with the exact native task outcome.
   * @param task - Final receipt for a managed turn.
   */
  ended(task: LocalTask): void {
    const { store } = this.host
    store.delete(KV.local.managedPreparing(task.id))
    store.set(KV.local.managedRunning, (store.get(KV.local.managedRunning) ?? []).filter(id => id !== task.id))
    this.quiet.delete(task.id)
    if (task.status === 'unknown') this.hold(task)
    if (this.enabled) this.record(`finished:${task.id}`, `The managed turn is ${task.status}. Read its receipt, report its result or raise its question with the owner.`)
  }

  /**
   * Summarize managed work and the actions available to the supervisor.
   * @param taskId - Restrict results to this managed task when provided.
   * @returns The selected task, or recent receipts plus all running and queued tasks.
   */
  status(taskId?: string): ReturnType<typeof taskStatus>[] {
    const { store } = this.host
    const ids = taskId ? [taskId] : [...new Set([...(store.get(KV.local.managedRunning) ?? []),
      ...(store.get(KV.local.managedQueue) ?? []), ...(store.get(KV.local.recent) ?? [])])]
    return ids.flatMap((id) => {
      const task = this.host.task(id)
      if (!task.managed) {
        if (taskId) throw new LocalError('notFound')
        return []
      }
      const live = this.host.live(id)
      return [taskStatus(task, task.managed.projectName, live, this.canNudge(task, live))]
    })
  }

  private canNudge(task: LocalTask, live?: LiveTurn): boolean {
    if (!this.enabled || !task.managed || !task.session) return false
    if (this.host.store.get(KV.local.managedThread(task.session.id)) !== task.id) return false
    if (!live) return task.status === 'completed' && !task.managed.automatic
    const episode = this.quiet.get(task.id)
    return !!episode && !episode.nudged && !live.questions.length && !live.approvals.length && live.canSteer &&
      episode.since === live.activityAt && Date.now() - live.activityAt >= this.host.idleMs()
  }

  /**
   * Answer a specific question or send an instruction after earlier work on the same thread.
   * @param callId - Stable tool call ID for retries.
   * @param input - Addressed answer, instruction or progress request.
   * @param signal - Caller lifetime.
   * @returns The receiving task, status and available thread ID.
   */
  async reply(callId: string, input: ManagedCodexReply, signal: AbortSignal): Promise<ReturnType<typeof recipient>> {
    this.requireEnabled()
    signal.throwIfAborted()
    const { store } = this.host
    if (store.get(KV.local.managedResume(callId)) || store.get(KV.local.managedDesktopBatch(desktopBatchId(callId))))
      throw new LocalError('requestConflict')
    const hash = key('reply', JSON.stringify(input))
    const prior = this.previous(callId, hash)
    if (prior) {
      const [task] = prior
      if (!task) throw new LocalError('notFound')
      return recipient(task)
    }
    let task = this.host.task(input.taskId)
    if (!task.managed || task.target.source !== 'codex') throw new LocalError('notFound')
    if (input.kind === 'message' && task.session) task = this.host.task(store.get(KV.local.managedThread(task.session.id)) ?? task.id)
    const live = this.host.live(task.id)
    if (input.kind === 'answer') {
      if (!live?.questions.some(question => question.id === input.requestId)) throw new LocalError('approvalGone')
      this.host.answer(input.requestId, input.replies)
    } else {
      if (input.kind === 'nudge' && !this.canNudge(task, live)) throw new LocalError('staleTurn')
      if (live?.questions.length || live?.approvals.length) throw new LocalError('requestConflict')
      if (!task.session || !task.managed) throw new LocalError('sessionUnavailable')
      const text = input.kind === 'nudge' ? progressRequest : input.text
      if (live?.canSteer) {
        const episode = input.kind === 'nudge' ? this.quiet.get(task.id) : undefined
        if (episode) episode.nudged = true
        store.set(KV.local.managedCall(callId), { hash, ids: [task.id], steering: true })
        try { await this.host.steer(task.id, callId, text) }
        catch (error) {
          if (error instanceof LocalError && (error.reason === 'staleTurn' || error.reason === 'busy')) {
            store.delete(KV.local.managedCall(callId))
            if (episode) episode.nudged = false
          }
          throw error
        }
      } else {
        if (live || task.status === 'released' || task.status === 'forwarded') throw new LocalError('busy')
        if (task.status === 'unknown') {
          await this.host.provider.verifyManagedIdle(task, AbortSignal.any([this.signal, signal]))
          signal.throwIfAborted()
          this.requireEnabled()
          const replay = this.previous(callId, hash)?.[0]
          if (replay) return recipient(replay)
          if (store.get(KV.local.managedThread(task.session.id)) !== task.id) throw new LocalError('staleTurn')
          this.releaseHold(task.id)
        }
        const child: LocalTask = { id: randomUUID(), createdAt: Date.now(), status: 'queued', supervisor: true,
          prompt: text, ...(task.title && { title: task.title }), cwd: task.cwd, session: task.session,
          target: { kind: 'resume', source: 'codex', id: task.session.id, access: task.target.access },
          managed: { projectId: task.managed.projectId, projectName: task.managed.projectName, parentId: task.id,
            ...(input.kind === 'nudge' && { automatic: true as const }) } }
        this.enqueue(callId, hash, [child])
        return recipient(this.host.task(child.id))
      }
    }
    store.set(KV.local.managedCall(callId), { hash, ids: [task.id] })
    return recipient(this.host.task(task.id))
  }

  /**
   * Queue a supervisor notice for delivery after the receipt commits.
   * @param id - Stable identifier for this observation.
   * @param text - Notice to deliver to the supervisor.
   */
  record(id: string, text: string): void {
    const { store } = this.host
    store.set(KV.local.managedNotice(id), text)
    store.afterCommit(() => { this.deliver() })
  }

  private schedule(): void {
    clearInterval(this.timer)
    if (!this.enabled || this.signal.aborted) return
    this.tick()
    this.timer = setInterval(() => { this.tick() }, Math.min(this.host.idleMs(), 30_000))
    this.timer.unref()
  }

  private tick(): void {
    if (this.signal.aborted || !this.enabled) return
    this.pump()
    const now = Date.now()
    const idleMs = this.host.idleMs()
    for (const id of this.host.store.get(KV.local.managedRunning) ?? []) {
      const live = this.host.live(id)
      if (!live || live.questions.length || live.approvals.length || now - live.activityAt < idleMs) continue
      const previous = this.quiet.get(id)
      if (!previous || previous.since !== live.activityAt) {
        this.quiet.set(id, { since: live.activityAt, nudged: previous?.nudged ?? false, escalated: false })
        this.record(`idle:${id}:${live.activityAt}`, 'No new native activity was observed during the configured interval. Review the latest evidence before deciding to wait, request progress or ask the owner.')
      } else if (!previous.escalated && now - live.activityAt >= idleMs * 2) {
        previous.escalated = true
        this.record(`quiet:${id}:${live.activityAt}`, 'The turn is still quiet after two review intervals. Tell the owner the last observed activity and ask whether to keep waiting or intervene.')
      }
    }
    this.deliver()
  }

  private deliver(): void {
    if (this.signal.aborted || !this.enabled || this.delivery) return
    const { store } = this.host
    const next = store.keys(KV.local.managedNotice)[0]
    if (!next) return
    const id = next.slice(KV.local.managedNotice.prefix.length)
    const [, taskId, detail] = id.split(':')
    const drain = async () => {
      const live = taskId ? this.host.live(taskId) : undefined
      const inactive = !live || String(live.activityAt) !== detail || !!(live.questions.length || live.approvals.length)
      const stale = ((id.startsWith('idle:') || id.startsWith('quiet:')) && inactive)
        || (id.startsWith('question:') && !live?.questions.some(q => q.id === detail))
        || (id.startsWith('approval:') && !live?.approvals.some(a => a.id === detail))
      if (!stale) await this.host.notice(id, `Managed Codex task ${taskId}. ${store.get(next)}`, this.signal)
      this.signal.throwIfAborted()
      store.delete(next)
    }
    this.delivery = drain().then(() => { this.delivery = undefined; this.deliver() }, (error: unknown) => {
      this.delivery = undefined
      if (!this.signal.aborted) this.host.report(error)
    })
  }

  /** Stop dispatch and wait until notification delivery has released the local database. */
  async drain(): Promise<void> {
    this.stopping.abort()
    clearInterval(this.timer)
    await Promise.all([this.delivery, ...this.checking.values()])
  }
}
