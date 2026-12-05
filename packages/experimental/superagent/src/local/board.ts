/** Local filing and the task board's compact index over native sessions and workbench receipts. */
import type { Store } from '../app/store.ts'
import { externalSourceSchema, type ExternalSource } from '../analysis/contracts.ts'
import { requireValue } from '../core/errors.ts'
import { KV } from '../kv.ts'
import type { BoardGroup, BoardPlacement, BoardRow, BoardSession, BoardView } from './board-types.ts'
import { LOCAL_TITLE_LIMIT, type LocalTask } from './contracts.ts'
import { LocalError } from './native.ts'

const dayMs = 86_400_000
const sessionKey = (session: { source: string; id: string }) => `${session.source}:${session.id}`

function receiptRow(task: LocalTask): BoardRow {
  const { session, id, status, cwd } = task
  const native = session && status !== 'draft' && !task.forwardedTo
  const title = task.title && task.title.length <= LOCAL_TITLE_LIMIT ? task.title : undefined
  const text = task.response?.trim().split(/\n\s*\n/u).at(-1)
  const last = task.progress?.at(-1)
  const at = task.activityAt ?? Math.max(task.createdAt, session?.updatedAt ?? 0)
  const replyAt = task.responseAt ?? at
  const latest = text && (!last || replyAt > last.at) ? { at: replyAt, kind: 'message' as const, text: text.slice(-480) } : last
  return { key: native ? sessionKey(session) : `task:${id}`, source: task.target.source, taskId: id, cwd,
    title: title || (native && session.title) || task.prompt.trim().split(/\r?\n/u)[0] || session?.title || id,
    at, status, later: false, group: 'recent',
    ...(session && { session }), ...(latest && { latest }) }
}

/** A profile's native catalog, local placements and bounded summaries of persisted task receipts. */
export class LocalBoard {
  private receipts?: Map<string, BoardRow>
  private placements?: Map<string, BoardPlacement>
  private readonly sessions = new Map<string, BoardSession>()
  private readonly observations = new Map<ExternalSource, { at: number; available: boolean }>()
  private refreshAfter = 0
  private refreshing?: Promise<void> | undefined
  constructor(
    private readonly store: Store,
    private readonly sources: Partial<Record<ExternalSource, (signal: AbortSignal) => Promise<readonly BoardSession[]>>>,
    private readonly lifetime: AbortSignal,
    private readonly shared: boolean,
  ) {}

  /**
   * Update the index after a task write or a live progress notification.
   * @param task - Current receipt.
   */
  track(task: LocalTask): void {
    if (task.status === 'forwarded') this.receipts?.delete(task.id)
    else this.receipts?.set(task.id, receiptRow(task))
    const source = `task:${task.id}`
    if (task.session && task.status !== 'draft' && !task.forwardedTo) {
      const placement = this.placements?.get(source) ?? this.store.get(KV.local.placement(source))
      if (placement) {
        const key = sessionKey(task.session)
        this.store.atomic(() => {
          this.place(key, { ...this.store.get(KV.local.placement(key)), ...placement })
          this.place(source, {})
        })
      }
    }
  }

  /**
   * Read saved choices and classify sessions using observed activity and live control state.
   * @param waiting - Exact local tasks waiting on an owner interaction.
   * @param active - Tasks controlled by this host, including streaming updates.
   * @returns One row per session and each unsent draft.
   */
  view(waiting: ReadonlySet<string>, active: readonly LocalTask[]): BoardView {
    this.lifetime.throwIfAborted()
    if (!this.receipts) {
      this.receipts = new Map()
      for (const key of this.store.keys(KV.local.task)) {
        const task = this.store.get(key)
        if (task && task.status !== 'forwarded') this.receipts.set(task.id, receiptRow(task))
      }
    }
    const placements = (this.placements ??= new Map(this.store.keys(KV.local.placement).map(key =>
      [key.slice(KV.local.placement.prefix.length), requireValue(this.store.get(key))])))
    const now = Date.now()
    if (!this.refreshing && now >= this.refreshAfter) {
      this.refreshing = this.refresh().finally(() => { this.refreshAfter = Date.now() + 15_000; this.refreshing = undefined })
    }
    const days = this.store.get(KV.local.idleDays) ?? null
    const live = new Set(active.map(task => task.id))
    const isLive = (row: BoardRow) => row.taskId !== undefined && live.has(row.taskId)
    const entries = new Map<string, BoardRow>()
    for (const row of [...this.receipts.values(), ...active.map(receiptRow)]) {
      const previous = entries.get(row.key)
      if (!previous || isLive(row) || (!isLive(previous) && row.at >= previous.at)) entries.set(row.key, row)
    }
    for (const [key, session] of this.sessions) {
      const local = entries.get(key)
      const nativeState = session.state
      const nativeRow: BoardRow = { key, source: session.source, session, status: nativeState, cwd: session.project ?? '',
        title: session.title || session.id, at: session.updatedAt, group: 'recent', later: false,
        ...(session.terminal && { terminal: session.terminal }) }
      const observedAt = this.observations.get(session.source as ExternalSource)?.at ?? 0
      if (!local || (!isLive(local) && ((nativeState !== 'recent' && observedAt >= local.at)
        || (session.updatedAt > local.at && !['running', 'unknown', 'failed'].includes(local.status)))))
        entries.set(key, nativeRow)
    }
    const rows = [...entries.values()].map((row) => {
      const choice = placements.get(row.key)
      const native = this.sessions.get(row.key)
      const controlled = isLive(row)
      const status = row.taskId && row.status === 'running' && !controlled ? 'unknown' : row.status
      const attention = (row.taskId && waiting.has(row.taskId)) || ['draft', 'failed', 'unknown', 'waiting'].includes(status)
      let group: BoardGroup = attention ? 'attention' : status === 'running' ? 'working' : choice?.later ? 'later' : 'recent'
      if (group === 'recent') {
        const wasArchived = choice?.archivedThrough !== undefined && choice.archivedThrough >= row.at
        if (native?.archived || wasArchived) group = 'archive'
        else if (days !== null && row.at > 0 && now - row.at >= days * dayMs &&
          (row.source === 'dsh' || (this.observations.get(row.source)?.available && !this.refreshing)) &&
          !(row.source === 'codex' && row.session && this.store.get(KV.legacyKeep(row.session.id))?.keep)) {
          this.place(row.key, { archivedThrough: row.at })
          group = 'archive'
        }
      }
      return { ...row, status, group, later: !!choice?.later, ...(native?.archived && { nativeArchived: true as const }) }
    })
    const unavailableSources = [...this.observations].flatMap(([source, value]) => value.available ? [] : [source])
    const catalog = [...this.observations.values()].some(value => value.available) ? 'ready'
      : unavailableSources.length === Object.keys(this.sources).length ? 'unavailable' : 'loading'
    return { catalog, unavailableSources, rows: rows.sort((left, right) => right.at - left.at || left.key.localeCompare(right.key)), days,
      canShareCodex: this.shared }
  }

  /**
   * Pin, restore or unpin a known task or session.
   * @param key - Identity from the current directory.
   * @param later - Keep it on the board for later continuation.
   */
  setLater(key: string, later: boolean): void {
    if (!this.sessions.has(key) && ![...this.receipts?.values() ?? []].some(row => row.key === key))
      throw new LocalError('notFound')
    this.place(key, later ? { later: true } : {})
  }

  /**
   * Set automatic workbench archiving for eligible sessions.
   * @param days - Positive idle days, or null to turn the rule off.
   */
  setDays(days: number | null): void { this.store.set(KV.local.idleDays, days) }

  /**
   * Wait for the current native directory refresh before disposing the database.
   * @returns After the latest catalog read settles.
   */
  async drain(): Promise<void> { await this.refreshing }

  private async refresh(): Promise<void> {
    const observedAt = Date.now()
    const signal = AbortSignal.any([this.lifetime, AbortSignal.timeout(30_000)])
    await Promise.all(externalSourceSchema.options.map(async (source) => {
      const list = this.sources[source]
      if (!list) return
      try {
        const rows = await list(signal)
        signal.throwIfAborted()
        for (const [key, row] of this.sessions) if (row.source === source) this.sessions.delete(key)
        for (const row of rows) this.sessions.set(sessionKey(row), row)
        this.observations.set(source, { at: observedAt, available: true })
      } catch {
        this.observations.set(source, { at: this.observations.get(source)?.at ?? 0, available: false })
      }
    }))
  }

  private place(key: string, choice: BoardPlacement): void {
    if (choice.later || choice.archivedThrough !== undefined) {
      this.store.set(KV.local.placement(key), choice)
      this.store.afterCommit(() => this.placements?.set(key, choice))
    } else {
      this.store.delete(KV.local.placement(key))
      this.store.afterCommit(() => this.placements?.delete(key))
    }
  }
}
