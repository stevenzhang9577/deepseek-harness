import { requireValue } from '../core/errors.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'

type WaitingState = 'awaiting_review' | 'awaiting_checks'
export type GovernedMergeState = WaitingState | 'in_flight' | 'merged' | 'unknown' | 'rejected'

export interface GovernedMergeRecord {
  id: string
  ticketId: string
  repository: string
  pullNumber: number
  head: string
  state: GovernedMergeState
  requestedAt: string
  reviewer?: string
  reviewId?: number
  approvedAt?: string
  startedAt?: string
  finishedAt?: string
  attempts?: number
  detail?: string
  mergeSha?: string
}

export interface GovernedPull {
  state: 'open' | 'closed'
  draft: boolean
  merged: boolean
  head: string
  authorLogin: string
  mergeable: boolean | null
  mergeability: string
  mergeSha?: string
}

export interface GovernedReview {
  id: number
  state: string
  commit: string | null
  submittedAt: string | null
  user: { login: string; type: string } | null
}

export interface GovernedMergeTransport {
  readonly repository: string
  readonly actorLogin: string
  pull(number: number, signal?: AbortSignal): Promise<GovernedPull>
  reviews(number: number, signal?: AbortSignal): Promise<GovernedReview[]>
  merge(number: number, head: string, signal?: AbortSignal): Promise<MergeResult>
}

interface MergeResult {
  merged: boolean
  sha?: string
  retry?: 'not_ready'
}

interface Options {
  transport: GovernedMergeTransport
  reviewers: readonly string[]
  authorize(ticketId: string, pullNumber: number): void
  canDispatch?: () => boolean
  now?: () => Date
}

type MergeStore = Pick<Store, 'db' | 'atomic'>
type Approval = Required<Pick<GovernedMergeRecord, 'reviewer' | 'reviewId' | 'approvedAt'>>

const SHA = /^[a-f\d]{40}$/i
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i
const WAITING = 'Waiting for an approval on this exact commit from a configured reviewer.'
const WAITING_CHECKS = 'The commit has an approval. Waiting for GitHub to report it ready to merge.'
const RETRY_CHECKS = 'GitHub refused to merge. Waiting for merge readiness before checking again.'
const UNCERTAIN = 'The merge request may have taken effect. It will not be submitted again.'
const HEAD_CHANGED = 'The pull request head changed. Request approval for the new commit.'
const CLOSED_OR_DRAFT = 'The pull request is closed or in draft.'
const REPO_CHANGED = 'The configured repository changed.'
const POLICY_CHANGED = 'This ticket can no longer merge the pull request.'

function repositoryName(name: string): string {
  return name.toLowerCase()
}

function awaiting(state: GovernedMergeState): state is WaitingState {
  return state === 'awaiting_review' || state === 'awaiting_checks'
}

function ready(pull: GovernedPull): boolean {
  return pull.mergeable === true && (pull.mergeability === 'clean' || pull.mergeability === 'has_hooks')
}

function approvalFor(
  reviews: readonly GovernedReview[],
  allow: ReadonlySet<string>,
  pull: GovernedPull,
  actor: string,
): Approval | undefined {
  const decisive = reviews
    .flatMap((review) => {
      if (!review.user || review.user.type !== 'User' || !review.submittedAt) return []
      const login = review.user.login.toLowerCase()
      if (!allow.has(login) || login === pull.authorLogin.toLowerCase() || login === actor.toLowerCase()) return []
      const state = review.state.toUpperCase()
      if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') return []
      const time = Date.parse(review.submittedAt)
      return Number.isFinite(time)
        ? [{ review, login, reviewer: review.user.login, submittedAt: review.submittedAt, state, time }]
        : []
    })
    .sort((a, b) => b.time - a.time || b.review.id - a.review.id)
  const seen = new Set<string>()
  let approval: Approval | undefined
  for (const entry of decisive) {
    if (seen.has(entry.login)) continue
    seen.add(entry.login)
    if (entry.review.commit?.toLowerCase() !== pull.head.toLowerCase()) continue
    if (entry.state === 'CHANGES_REQUESTED') return undefined
    if (entry.state === 'APPROVED')
      approval ??= { reviewer: entry.reviewer, reviewId: entry.review.id, approvedAt: entry.submittedAt }
  }
  return approval
}

function parseRow(row: Record<string, unknown> | undefined): GovernedMergeRecord | undefined {
  return row ? (JSON.parse(String(row.value)) as GovernedMergeRecord) : undefined
}

/** Persists the merge intent before dispatch. Only a read can resolve a lost outcome. */
export class GovernedMerge {
  readonly reviewers: readonly string[]
  private readonly allow: ReadonlySet<string>
  private readonly clock: () => Date
  private readonly active = new Set<string>()

  constructor(
    private readonly store: MergeStore,
    private readonly options: Options,
  ) {
    this.reviewers = Object.freeze([
      ...new Set(options.reviewers.map(login => login.trim().toLowerCase()).filter(login => LOGIN.test(login))),
    ])
    this.allow = new Set(this.reviewers)
    this.clock = options.now ?? (() => new Date())
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS governed_merge (
        id TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        ticket_id TEXT GENERATED ALWAYS AS (json_extract(value, '$.ticketId')) VIRTUAL,
        repository TEXT GENERATED ALWAYS AS (json_extract(value, '$.repository')) VIRTUAL,
        pull_number INTEGER GENERATED ALWAYS AS (json_extract(value, '$.pullNumber')) VIRTUAL,
        head TEXT GENERATED ALWAYS AS (json_extract(value, '$.head')) VIRTUAL,
        state TEXT GENERATED ALWAYS AS (json_extract(value, '$.state')) VIRTUAL,
        UNIQUE (repository, pull_number, head)
      );
      CREATE INDEX IF NOT EXISTS governed_merge_ticket ON governed_merge(ticket_id);
      CREATE INDEX IF NOT EXISTS governed_merge_pending ON governed_merge(state);
    `)
  }

  get enabled(): boolean {
    return this.reviewers.length > 0
  }

  forTicket(ticketId: string): GovernedMergeRecord[] {
    return this.query('SELECT value FROM governed_merge WHERE ticket_id = ? ORDER BY rowid DESC', ticketId)
  }

  pending(): GovernedMergeRecord[] {
    return this.query(
      "SELECT value FROM governed_merge WHERE state IN ('awaiting_review', 'awaiting_checks', 'in_flight') ORDER BY rowid",
    )
  }

  /** Creates a proposal after a read. The caller schedules advance separately. */
  async request(ticketId: string, pullNumber: number, signal?: AbortSignal): Promise<GovernedMergeRecord> {
    if (!this.enabled) throw new Error('Governed merging requires configured GitHub reviewers.')
    if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error('Invalid pull request number.')
    const { transport } = this.options
    this.options.authorize(ticketId, pullNumber)
    const repository = repositoryName(transport.repository)
    const pull = await transport.pull(pullNumber, signal)
    signal?.throwIfAborted()
    if (repository !== repositoryName(transport.repository)) throw new Error(REPO_CHANGED)
    if (!SHA.test(pull.head)) throw new Error('GitHub did not return a valid pull request commit.')
    const head = pull.head.toLowerCase()
    return this.store.atomic(() => {
      this.options.authorize(ticketId, pullNumber)
      const existing = this.query(
        'SELECT value FROM governed_merge WHERE repository = ? AND pull_number = ? ORDER BY rowid DESC',
        repository,
        pullNumber,
      )
      const obstruction = existing.find(
        row => row.head === head || row.state === 'in_flight' || row.state === 'unknown' || row.state === 'merged',
      )
      if (obstruction) {
        if (obstruction.ticketId !== ticketId)
          throw new Error('A merge request for this pull request belongs to another ticket.')
        return obstruction
      }
      if (pull.merged) throw new Error('The pull request is already merged.')
      if (pull.state !== 'open' || pull.draft) throw new Error(CLOSED_OR_DRAFT)
      for (const old of existing) if (awaiting(old.state)) this.finish(old, 'rejected', HEAD_CHANGED)
      const record: GovernedMergeRecord = {
        id: randomUUID(),
        ticketId,
        repository,
        pullNumber,
        head,
        state: 'awaiting_review',
        requestedAt: this.clock().toISOString(),
        detail: WAITING,
      }
      this.store.db
        .prepare('INSERT INTO governed_merge (id, value) VALUES (?, ?)')
        .run(record.id, JSON.stringify(record))
      return record
    })
  }

  /** Re-checks the proposal, records ownership, and dispatches the SHA-guarded merge once. */
  async advance(id: string, signal?: AbortSignal): Promise<GovernedMergeRecord> {
    const record = this.get(id)
    if (!record) throw new Error('Unknown merge request.')
    if (record.state === 'in_flight' && !this.active.has(id))
      return this.probe(this.finish(record, 'unknown', UNCERTAIN), signal)
    if (!awaiting(record.state) || !this.canDispatch()) return record
    const { transport } = this.options
    if (record.repository !== repositoryName(transport.repository))
      return this.finish(record, 'rejected', REPO_CHANGED)
    if (!this.enabled || !this.authorized(record)) return this.finish(record, 'rejected', POLICY_CHANGED)
    const start = await transport.pull(record.pullNumber, signal)
    signal?.throwIfAborted()
    if (record.repository !== repositoryName(transport.repository))
      return this.finish(record, 'rejected', REPO_CHANGED)
    if (start.head.toLowerCase() !== record.head) return this.finish(record, 'rejected', HEAD_CHANGED)
    if (start.merged)
      return this.finish(
        record,
        'merged',
        'GitHub reports that the pull request is already merged.',
        start.mergeSha,
      )
    if (start.state !== 'open' || start.draft) return this.finish(record, 'rejected', CLOSED_OR_DRAFT)
    const reviews = await transport.reviews(record.pullNumber, signal)
    if (!approvalFor(reviews, this.allow, start, transport.actorLogin))
      return this.wait(record, 'awaiting_review', WAITING)

    const current = await transport.pull(record.pullNumber, signal)
    signal?.throwIfAborted()
    if (record.repository !== repositoryName(transport.repository))
      return this.finish(record, 'rejected', REPO_CHANGED)
    if (current.head.toLowerCase() !== record.head) return this.finish(record, 'rejected', HEAD_CHANGED)
    if (current.merged)
      return this.finish(
        record,
        'merged',
        'GitHub reports that the pull request is already merged.',
        current.mergeSha,
      )
    if (current.state !== 'open' || current.draft) return this.finish(record, 'rejected', CLOSED_OR_DRAFT)
    const approval = approvalFor(reviews, this.allow, current, transport.actorLogin)
    if (!approval) return this.wait(record, 'awaiting_review', WAITING)
    if (!ready(current)) return this.wait(record, 'awaiting_checks', WAITING_CHECKS, approval)
    const owned = this.store.atomic(() => {
      const fresh = this.get(id)
      if (!fresh || !awaiting(fresh.state) || !this.canDispatch()) return undefined
      if (!this.authorized(fresh)) {
        this.finish(fresh, 'rejected', POLICY_CHANGED)
        return undefined
      }
      const claim: GovernedMergeRecord = {
        ...fresh,
        ...approval,
        state: 'in_flight',
        startedAt: this.clock().toISOString(),
        attempts: (fresh.attempts ?? 0) + 1,
        detail: 'The merge request was prepared for dispatch to GitHub.',
      }
      return this.save(claim, fresh.state) ? claim : undefined
    })
    if (!owned) return this.get(id) ?? record

    this.active.add(id)
    let result: MergeResult
    try {
      result = await transport.merge(owned.pullNumber, owned.head, signal)
    } catch {
      return this.finish(owned, 'unknown', UNCERTAIN)
    } finally {
      this.active.delete(id)
    }
    if (result.retry === 'not_ready') return this.wait(owned, 'awaiting_checks', RETRY_CHECKS, approval)
    return result.merged
      ? this.finish(owned, 'merged', 'GitHub confirmed the merge.', result.sha)
      : this.finish(owned, 'rejected', 'GitHub returned a definitive refusal to merge.')
  }

  /** Marks previous process intents uncertain, then probes the remote state without dispatching. */
  async recover(signal?: AbortSignal): Promise<void> {
    const lost = this.store.atomic(() => {
      for (const record of this.pending())
        if (record.state === 'in_flight' && !this.active.has(record.id)) this.finish(record, 'unknown', UNCERTAIN)
      return this.query("SELECT value FROM governed_merge WHERE state = 'unknown' ORDER BY rowid")
    })
    await Promise.allSettled(lost.map(record => this.probe(record, signal)))
  }

  /** Reads GitHub only when the named operation belongs to the ticket and its outcome is unknown. */
  async reconcileOperation(
    ticketId: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<GovernedMergeRecord | undefined> {
    const record = this.get(id)
    if (!record || record.ticketId !== ticketId) return undefined
    return record.state === 'unknown' ? this.probe(record, signal) : record
  }

  private async probe(record: GovernedMergeRecord, signal?: AbortSignal): Promise<GovernedMergeRecord> {
    const { transport } = this.options
    signal?.throwIfAborted()
    if (record.repository !== repositoryName(transport.repository)) return record
    const pull = await transport.pull(record.pullNumber, signal)
    signal?.throwIfAborted()
    if (
      record.repository !== repositoryName(transport.repository) ||
      !pull.merged ||
      pull.head.toLowerCase() !== record.head
    ) {
      return this.get(record.id) ?? record
    }
    return this.finish(
      record,
      'merged',
      'GitHub reports that the approved commit was merged. The original request outcome was unavailable.',
      pull.mergeSha,
    )
  }

  private canDispatch(): boolean {
    return this.options.canDispatch?.() ?? true
  }

  private authorized(record: GovernedMergeRecord): boolean {
    try {
      this.options.authorize(record.ticketId, record.pullNumber)
      return true
    } catch {
      return false
    }
  }

  private get(id: string): GovernedMergeRecord | undefined {
    return parseRow(this.store.db.prepare('SELECT value FROM governed_merge WHERE id = ?').get(id))
  }

  private query(sql: string, ...args: (string | number)[]): GovernedMergeRecord[] {
    return this.store.db
      .prepare(sql)
      .all(...args)
      .map(row => requireValue(parseRow(row)))
  }

  private save(record: GovernedMergeRecord, previous: GovernedMergeState): boolean {
    return (
      this.store.db
        .prepare('UPDATE governed_merge SET value = ? WHERE id = ? AND state = ?')
        .run(JSON.stringify(record), record.id, previous).changes === 1
    )
  }

  private finish(
    record: GovernedMergeRecord,
    state: GovernedMergeState,
    detail: string,
    mergeSha?: string,
  ): GovernedMergeRecord {
    const next = {
      ...record,
      state,
      detail,
      finishedAt: this.clock().toISOString(),
      ...(mergeSha && SHA.test(mergeSha) ? { mergeSha: mergeSha.toLowerCase() } : {}),
    }
    return this.save(next, record.state) ? next : (this.get(record.id) ?? record)
  }

  private wait(
    record: GovernedMergeRecord,
    state: WaitingState,
    detail: string,
    approval?: Approval,
  ): GovernedMergeRecord {
    if (record.state === state && record.detail === detail && record.reviewId === approval?.reviewId)
      return this.get(record.id) ?? record
    const next = { ...record, ...approval, state, detail }
    if (!approval) {
      delete next.reviewer
      delete next.reviewId
      delete next.approvedAt
    }
    return this.save(next, record.state) ? next : (this.get(record.id) ?? record)
  }
}

const sha = z.string().regex(SHA)
const githubPull = z.object({
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  merged: z.boolean(),
  head: z.object({ sha }),
  user: z.object({ login: z.string() }),
  mergeable: z.boolean().nullable().default(null),
  mergeable_state: z.string().default('unknown'),
  merge_commit_sha: sha.nullish(),
})
const githubReview = z.object({
  id: z.number().int(),
  state: z.string(),
  commit_id: sha.nullish(),
  submitted_at: z.string().nullish(),
  user: z.object({ login: z.string(), type: z.string() }).nullable(),
})
const githubReviewPages = z.array(z.array(githubReview))
const githubResult = z.object({ merged: z.boolean(), sha: sha.nullish() })

/** Repository-scoped GitHub API transport using the existing configured account. */
export class GitHubGovernedMergeTransport implements GovernedMergeTransport {
  constructor(private readonly commands: Pick<Commands, 'repository' | 'deployment' | 'withSignal'>) {}

  get repository(): string {
    return this.commands.repository
  }
  get actorLogin(): string {
    return this.commands.deployment.github.login
  }

  async pull(number: number, signal?: AbortSignal): Promise<GovernedPull> {
    const pull = await this.commands.withSignal(signal).api(githubPull, `pulls/${number}`)
    const { state, draft, merged } = pull
    return {
      state,
      draft,
      merged,
      head: pull.head.sha,
      authorLogin: pull.user.login,
      mergeable: pull.mergeable,
      mergeability: pull.mergeable_state,
      ...(merged && pull.merge_commit_sha ? { mergeSha: pull.merge_commit_sha } : {}),
    }
  }

  async reviews(number: number, signal?: AbortSignal): Promise<GovernedReview[]> {
    const pages = await this.commands
      .withSignal(signal)
      .api(githubReviewPages, `pulls/${number}/reviews`, '--paginate', '--slurp')
    return pages.flat().map(review => ({
      id: review.id,
      state: review.state,
      commit: review.commit_id ?? null,
      submittedAt: review.submitted_at ?? null,
      user: review.user,
    }))
  }

  async merge(number: number, head: string, signal?: AbortSignal): Promise<MergeResult> {
    try {
      const result = await this.commands
        .withSignal(signal)
        .api(githubResult, `pulls/${number}/merge`, '--method', 'PUT', '-f', `sha=${head}`)
      return { merged: result.merged, ...(result.sha ? { sha: result.sha } : {}) }
    } catch (error) {
      if (error instanceof CliError && error.code === 409) return { merged: false }
      if (error instanceof CliError && error.code === 405) return { merged: false, retry: 'not_ready' }
      throw error
    }
  }
}
