/**
 * Package-private workspace entity: the single {@link Workspace}
 * implementation. Holds a record snapshot that is swapped in place after each
 * durable mutation; every write funnels through the private `mutate` so
 * `updatedAt` stamping and invalid-account pruning happen exactly once.
 * Not re-exported from the package entrypoint — consumers see only the
 * `Workspace` interface.
 * @module @deepseek-ai/dsh-workspace/src/entity
 */

import { stat } from 'node:fs/promises'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { WorkspaceRecord } from './spec.ts'
import type { Workspace, WorkspaceConfiguration, WorkspaceDirectory, WorkspaceId } from './types.ts'
import { realpathNormalize } from './paths.ts'

/** An insertSessionBefore request named a session or anchor not on the account (storage failures stay plain errors). */
export class WorkspaceMoveInvalidError extends Error {
  /**
   * @param message - Which id was unaccounted and where.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceMoveInvalidError'
  }
}

/**
 * The registry-owned machinery an entity mutates through. Entities never see
 * the registry itself — only the open table, the canonical session-path
 * index backing the `sessionIds` projection, its header index, and
 * attach-time header reads.
 */
export interface WorkspaceEntityHost {
  /**
   * Resolve the open `workspaces` table.
   * @returns the table; throws while the registry has not started yet.
   */
  table(): KvTable<WorkspaceId, WorkspaceRecord>

  /**
   * Validate an already-accounted session, preserving ownership when its fully
   * qualified cwd cannot resolve because a path component is missing.
   * @param id - Session already present in this workspace's candidate account.
   * @param record - Workspace's primary directory and directory history.
   * @returns whether the candidate remains a member.
   */
  candidateMatches(id: SessionId, record: WorkspaceRecord): boolean

  /**
   * Read one stored session header for attach validation.
   * @param id - The session whose header to read.
   * @returns the header; rejects when session persistence is absent or holds
   * no session with this id.
   */
  readSessionHeader(id: SessionId): Promise<SessionHeader>

  /**
   * Read the indexed header of a session that {@link candidateMatches} accepted.
   * @param id - Session currently returned by `sessionIds`.
   * @returns the immutable indexed header.
   */
  sessionHeader(id: SessionId): SessionHeader

  /**
   * Publish a successfully validated canonical cwd to the projection index.
   * @param id - Validated session id.
   * @param path - Canonical existing directory from the immutable header cwd.
   */
  rememberSessionPath(id: SessionId, path: string): void
}

/** Chain-slot abort sentinel thrown by the update fn when the record needs no change; only `mutate` observes it. */
const unchangedSentinel = new Error('workspace record unchanged (internal sentinel)')

/** The single {@link Workspace} implementation; constructed only by the registry. */
export class WorkspaceEntity implements Workspace {
  private record: WorkspaceRecord

  /**
   * @param host - Registry-owned table, session-path index, and header reads.
   * @param id - The record's stable id.
   * @param record - The validated record snapshot loaded or just written.
   */
  constructor(
    private readonly host: WorkspaceEntityHost,
    readonly id: WorkspaceId,
    record: WorkspaceRecord,
  ) {
    this.record = record
  }

  get path(): string {
    return this.record.path
  }

  get title(): string {
    return this.record.title
  }

  get directories(): readonly WorkspaceDirectory[] {
    return this.record.directories ?? []
  }

  get configurationRevision(): number {
    return this.record.configurationRevision ?? 0
  }

  get formerPrimaryPaths(): readonly string[] {
    return this.record.formerPrimaryPaths ?? []
  }

  get createdAt(): string {
    return this.record.createdAt
  }

  get updatedAt(): string {
    return this.record.updatedAt
  }

  get sessionIds(): readonly SessionId[] {
    return this.record.sessionIds.filter(id => this.host.candidateMatches(id, this.record))
  }

  /**
   * Test membership without building the ordered projection.
   * @param id - Session to locate.
   * @returns Whether this Workspace accounts for the Session.
   */
  hasSession(id: SessionId): boolean {
    return this.record.sessionIds.includes(id) && this.host.candidateMatches(id, this.record)
  }

  /** Reads the registry's startup and attach-time header index without persistence I/O. */
  getSessionHeaders(): readonly SessionHeader[] {
    return this.sessionIds.map(id => this.host.sessionHeader(id))
  }

  async setTitle(title: string): Promise<void> {
    await this.mutate(record => title === record.title
      ? record
      : { ...record, title, configurationRevision: (record.configurationRevision ?? 0) + 1 })
  }

  /**
   * Replace the validated settings in one durable write.
   * @param configuration - Canonical settings validated by the registry.
   * @param checkRevision - Throws if another editor has already saved.
   * @returns Resolution after durability.
   */
  async configure(configuration: WorkspaceConfiguration, checkRevision: (revision: number) => void): Promise<void> {
    await this.mutate((record) => {
      const revision = record.configurationRevision ?? 0
      checkRevision(revision)
      const directories = record.directories ?? []
      if (configuration.title === record.title && configuration.path === record.path
        && sameDirectories(configuration.directories, directories)) return record
      const formerPrimaryPaths = new Set(record.formerPrimaryPaths)
      if (configuration.path !== record.path) {
        formerPrimaryPaths.add(record.path)
        formerPrimaryPaths.delete(configuration.path)
      }
      return {
        ...record,
        ...configuration,
        directories: [...configuration.directories],
        formerPrimaryPaths: [...formerPrimaryPaths],
        configurationRevision: revision + 1,
      }
    })
  }

  async attachSession(sessionId: SessionId): Promise<void> {
    let cwd: string | undefined
    const previouslyAccounted = this.record.sessionIds.includes(sessionId)
      && this.host.candidateMatches(sessionId, this.record)
    if (!previouslyAccounted) {
      const header = await this.host.readSessionHeader(sessionId)
      if (header.cwd === undefined) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + 'its stored header carries no cwd to validate against',
        )
      }
      try {
        cwd = await realpathNormalize(header.cwd)
      } catch (error) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + `its cwd '${header.cwd}' does not resolve, so it cannot be validated`,
          { cause: error },
        )
      }
      if (!(await stat(cwd)).isDirectory()) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + `its cwd '${header.cwd}' is not a directory`,
        )
      }
    }
    await this.mutate((record) => {
      if (record.sessionIds.includes(sessionId)) return record
      if (!previouslyAccounted && (cwd === undefined || !matchesPrimaryPath(record, cwd))) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${record.path}': `
          + `its cwd resolves to '${cwd}'`,
        )
      }
      for (const [id, other] of this.host.table().entries()) {
        if (id !== this.id && other.sessionIds.includes(sessionId)) {
          throw new Error(`cannot attach session '${sessionId}': workspace '${id}' already accounts for it`)
        }
      }
      if (cwd !== undefined) this.host.rememberSessionPath(sessionId, cwd)
      return { ...record, sessionIds: [sessionId, ...record.sessionIds] }
    })
  }

  async insertSessionBefore(sessionId: SessionId, beforeSessionId?: SessionId): Promise<void> {
    await this.mutate((record) => {
      if (!record.sessionIds.includes(sessionId)) {
        throw new WorkspaceMoveInvalidError(
          `cannot move session '${sessionId}' in workspace '${record.path}': the session is not accounted`,
        )
      }
      if (beforeSessionId !== undefined && !record.sessionIds.includes(beforeSessionId)) {
        throw new WorkspaceMoveInvalidError(
          `cannot move session '${sessionId}' before '${beforeSessionId}' in workspace '${record.path}': `
          + 'the anchor session is not accounted',
        )
      }
      if (beforeSessionId === sessionId) return record
      const without = record.sessionIds.filter(id => id !== sessionId)
      const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
      const sessionIds = [...without.slice(0, at), sessionId, ...without.slice(at)]
      return sessionIds.every((id, index) => id === record.sessionIds[index])
        ? record
        : { ...record, sessionIds }
    })
  }

  async detachSession(sessionId: SessionId): Promise<void> {
    await this.mutate(record => record.sessionIds.includes(sessionId)
      ? { ...record, sessionIds: record.sessionIds.filter(id => id !== sessionId) }
      : record)
  }

  async status(): Promise<'ok' | 'missing-dir'> {
    try {
      return (await stat(this.record.path)).isDirectory() ? 'ok' : 'missing-dir'
    } catch {
      // Any stat failure (ENOENT, dangling parent, permission loss) means the
      // directory is not usable right now; the record itself never mutates.
      return 'missing-dir'
    }
  }

  /**
   * The single write path: run `fn` on the domain write chain via
   * `table.update`, stamping `updatedAt` and pruning candidates that no
   * longer pass the candidate membership check, then swap the
   * snapshot.
   *
   * `fn` sees the value current at its chain slot, so membership decisions
   * (attach/detach idempotence) are race-free against queued writes; a fn
   * signalling no change by returning `current` verbatim aborts the slot
   * through the sentinel when pruning also finds nothing, so a no-op neither
   * rewrites the medium nor emits a change event.
   */
  private async mutate(fn: (record: WorkspaceRecord) => WorkspaceRecord): Promise<void> {
    let next: WorkspaceRecord
    try {
      next = await this.host.table().update(this.id, (current) => {
        const changed = fn(current)
        const sessionIds = changed.sessionIds.filter(
          id => this.host.candidateMatches(id, changed),
        )
        if (changed === current && sessionIds.length === current.sessionIds.length) {
          throw unchangedSentinel
        }
        return { ...changed, sessionIds, updatedAt: new Date().toISOString() }
      })
    } catch (error) {
      if (error === unchangedSentinel) return
      throw error
    }
    this.record = next
  }
}

/**
 * Compare a canonical Session cwd with the Workspace's primary directory history.
 * @param record - Stored Workspace record.
 * @param path - Canonical Session cwd.
 * @returns Whether the path may account for a Session.
 */
export function matchesPrimaryPath(record: WorkspaceRecord, path: string): boolean {
  return path === record.path || record.formerPrimaryPaths?.includes(path) === true
}

/**
 * Compare attached directories in display order.
 * @param left - Requested directories.
 * @param right - Saved directories.
 * @returns Whether paths and access settings match.
 */
export function sameDirectories(left: readonly WorkspaceDirectory[], right: readonly WorkspaceDirectory[]): boolean {
  return left.length === right.length && left.every((directory, index) => {
    const other = right.at(index)
    return other !== undefined && directory.path === other.path && directory.access === other.access
  })
}
