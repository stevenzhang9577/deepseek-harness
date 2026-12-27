/** Local filing and the task board's compact index over native sessions and workbench receipts. */
import type { Store } from '../app/store.ts'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { externalSourceSchema, type ExternalSource } from '../analysis/contracts.ts'
import { requireValue } from '../core/errors.ts'
import { key as digest } from '../core/ids.ts'
import { KV } from '../kv.ts'
import { boardGroupSize, type BoardGroup, type BoardPlacement, type BoardQuery, type BoardRow, type BoardSession, type BoardUpdate, type BoardView } from './board-types.ts'
import { LOCAL_TITLE_LIMIT, type LocalTask } from './contracts.ts'
import { LocalError } from './native.ts'

const dayMs = 86_400_000
const sessionKey = (session: { source: string; id: string }) => `${session.source}:${session.id}`
type ListSessions = (signal: AbortSignal, pinned: readonly string[]) => Promise<readonly BoardSession[]>

const filedSession = (task: LocalTask) => task.status === 'draft' || task.status === 'queued' || task.forwardedTo ? undefined : task.session

function receiptRow(task: LocalTask): BoardRow {
  const { session, id, status, cwd } = task
  const native = filedSession(task)
  const title = task.title && task.title.length <= LOCAL_TITLE_LIMIT ? task.title : undefined
  const text = task.response?.trim().split(/\n\s*\n/u).at(-1)
  const last = task.progress?.at(-1)
  const at = task.activityAt ?? Math.max(task.createdAt, session?.updatedAt ?? 0)
  const replyAt = task.responseAt ?? at
  const latest = text && (!last || replyAt > last.at) ? { at: replyAt, kind: 'message' as const, text: text.slice(-480) } : last
  return { key: native ? sessionKey(native) : `task:${id}`, source: task.target.source, taskId: id, cwd,
    ...(task.managed && { projectName: task.managed.projectName }),
    title: title || native?.title || task.prompt.trim().split(/\r?\n/u)[0] || session?.title || id,
    at, status, later: false, group: 'recent',
    ...(session && { session }), ...(latest && { latest }), ...(task.failure && { failure: task.failure }) }
}

/** Retains only recent page fingerprints so eviction or a Host restart yields a complete visible page. */
export class BoardPages {
  private readonly revisions = new Map<string, Map<string, number>>()

  /**
   * Filter and rank the catalog before limiting each group.
   * @param view - Current catalog with native state and local placement already applied.
   * @param request - Filters, expanded group sizes and the client's last revision.
   * @returns Changed rows and references to reusable rows, or an unchanged marker.
   */
  read(view: BoardView, request: BoardQuery): BoardUpdate {
    const { rows, ...state } = view
    const projects = new Set<string>()
    const counts = { attention: 0, working: 0, later: 0, recent: 0, archive: 0 }
    const candidates = rows.filter((row) => {
      if ((row.group === 'archive') !== request.archive) return false
      if (row.cwd && (request.includeProjects || projects.size < 48)) projects.add(row.cwd)
      return (!request.source || row.source === request.source) && (!request.project || row.cwd === request.project)
    })
    const labels = request.labels
    const ranked = request.query.trim() ? new TextSearchIndex(candidates, row => ({
      fuzzy: [row.title, row.projectName, row.source, labels?.[row.source], labels?.[row.status], labels?.[row.group]],
      substring: [row.key, row.cwd, row.taskId, row.session?.id, row.latest?.text, row.latest && labels?.[row.latest.kind]],
    })).search(request.query) : candidates
    const selected = request.selected
    const visible = ranked.filter(row => ++counts[row.group] <= (request.limits[row.group] ?? boardGroupSize)
      || row.key === selected?.key || (!!selected?.taskId && row.taskId === selected.taskId))
    const metadata = { ...state, counts, projects: [...projects].sort() }
    const hashes = visible.map(row => digest(JSON.stringify(row)))
    const revision = digest(JSON.stringify(metadata), JSON.stringify(hashes))
    if (revision === request.revision) return { unchanged: true }
    const previous = request.revision && this.revisions.get(request.revision)
    this.revisions.set(revision, new Map(hashes.map((hash, index) => [hash, index])))
    if (this.revisions.size > 12) this.revisions.delete(requireValue(this.revisions.keys().next().value))
    return { ...metadata, revision, rows: visible.map((row, index) => previous ? previous.get(requireValue(hashes[index])) ?? row : row) }
  }
}

/** A profile's native catalog, local placements and bounded summaries of persisted task receipts. */
export class LocalBoard {
  private receipts?: Map<string, BoardRow>
  private placements?: Map<string, BoardPlacement>
  private readonly sessions = new Map<string, BoardSession>()
  private readonly observations = new Map<ExternalSource, { at: number; available: boolean }>()
  private refreshAfter = 0
  private refreshing?: Promise<void> | undefined
  private idleView: BoardView | undefined
  constructor(
    private readonly store: Store,
    private readonly sources: Partial<Record<ExternalSource, ListSessions>>,
    private readonly lifetime: AbortSignal,
    private readonly shared: boolean,
  ) {}

  /**
   * Update the index after a task write or a live progress notification.
   * @param task - Current receipt.
   */
  track(task: LocalTask): void {
    this.idleView = undefined
    if (task.status === 'forwarded') this.receipts?.delete(task.id)
    else this.receipts?.set(task.id, receiptRow(task))
    const source = `task:${task.id}`
    const native = filedSession(task)
    if (native) {
      const placement = this.placements?.get(source) ?? this.store.get(KV.local.placement(source))
      if (placement) {
        const key = sessionKey(native)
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
      this.refreshing = this.refresh(placements).finally(() => {
        this.refreshAfter = Date.now() + 15_000
        this.refreshing = undefined
        this.idleView = undefined
      })
    }
    const days = this.store.get(KV.local.idleDays) ?? null
    const idle = !active.length && !waiting.size && !this.refreshing && days === null
    if (idle && this.idleView) return this.idleView
    this.idleView = undefined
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
      const nativeRow: BoardRow = { key, source: session.source, session, status: nativeState, cwd: session.project ?? local?.cwd ?? '',
        title: session.title || session.id, at: session.updatedAt, group: 'recent', later: false,
        ...(local?.projectName && { projectName: local.projectName }),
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
      let group: BoardGroup = attention ? 'attention' : status === 'running' || status === 'queued' ? 'working' : choice?.later ? 'later' : 'recent'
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
    const view: BoardView = { catalog, unavailableSources, days,
      rows: rows.sort((left, right) => right.at - left.at || left.key.localeCompare(right.key)),
      canShareCodex: this.shared }
    if (idle) this.idleView = view
    return view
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

  private async refresh(placements: ReadonlyMap<string, BoardPlacement>): Promise<void> {
    const observedAt = Date.now()
    const signal = AbortSignal.any([this.lifetime, AbortSignal.timeout(30_000)])
    await Promise.all(externalSourceSchema.options.map(async (source) => {
      const list = this.sources[source]
      if (!list) return
      try {
        const prefix = `${source}:`
        const pinned = [...placements].flatMap(([key, choice]) => choice.later && key.startsWith(prefix) ? [key.slice(prefix.length)] : [])
        const rows = await list(signal, pinned)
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
    this.idleView = undefined
    if (choice.later || choice.archivedThrough !== undefined) {
      this.store.set(KV.local.placement(key), choice)
      this.store.afterCommit(() => this.placements?.set(key, choice))
    } else {
      this.store.delete(KV.local.placement(key))
      this.store.afterCommit(() => this.placements?.delete(key))
    }
  }
}
