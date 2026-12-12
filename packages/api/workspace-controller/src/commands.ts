/** Workspace command implementation and stable Remote failure mapping. */

import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  WorkspaceActiveSessionError,
  WorkspaceActiveSessionsError,
  WorkspaceArchivedSessionPinError,
  WorkspaceDirectoryError,
  WorkspaceMoveInvalidError,
  WorkspaceOrderInvalidError,
  WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { workspaceView } from './feed.ts'
import type {
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceArchiveAllSessionsRequest,
  WorkspaceArchiveAllSessionsValue,
  WorkspaceConfigureRequest,
  WorkspaceCreateRequest,
  WorkspaceCreateValue,
  WorkspaceDeleteRequest,
  WorkspaceDeleteValue,
  WorkspaceInsertBeforeRequest,
  WorkspaceInsertSessionBeforeRequest,
  WorkspaceOrderValue,
  WorkspacePinSessionRequest,
  WorkspacePinValue,
  WorkspaceRenameRequest,
  WorkspaceUnarchiveSessionRequest,
  WorkspaceUnpinSessionRequest,
  WorkspaceValue,
} from './types.ts'

/** Implements Workspace mutations against the authoritative registry. */
export class WorkspaceCommands {
  private operationTail = Promise.resolve()

  /**
   * @param ctx - Host context containing the Workspace registry.
   * @param projectsDirectory - resolves the parent folder for name-only creation.
   */
  constructor(
    private readonly ctx: Context,
    private readonly projectsDirectory: () => Promise<string>,
  ) {}

  /**
   * Register a selected or newly created directory.
   * @param request - folder and optional settings, or the name of a new folder.
   * @returns the Workspace and whether this call created it.
   */
  create(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    return this.enqueue(async () => {
      let title = request.title
      let folder: { path: string; created: boolean }
      if (request.path === undefined) {
        title = folderTitle(title)
        folder = await this.prepareFolder(title)
      } else {
        title = title === undefined ? undefined : nonBlankTitle(title)
        folder = { path: request.path, created: false }
      }
      try {
        const { workspace, created } = await this.ctx.workspaceRegistry.register(folder.path, title, request.directories)
        return { workspace: workspaceView(workspace), created }
      } catch (error) {
        // The registry reports an unconfirmed rollback as AggregateError.
        if (folder.created && !(error instanceof AggregateError)) {
          try {
            await rmdir(folder.path)
          } catch (cleanupError) {
            this.ctx.logger.warn('Could not remove unsaved Workspace folder %s: %o', folder.path, cleanupError)
          }
        }
        throw directoryFailure(error)
      }
    })
  }

  private async prepareFolder(title: string): Promise<{ path: string; created: boolean }> {
    let parent: string | undefined
    try {
      parent = await this.projectsDirectory()
      await mkdir(parent, { recursive: true })
      parent = await realpath(parent)
    } catch (cause) {
      throw new RemoteError('workspace/folder-create-failed', 'Could not prepare the managed Workspace directory',
        parent === undefined ? {} : { path: parent }, { cause })
    }

    const path = join(parent, title)
    try {
      await mkdir(path)
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'EEXIST')) {
        throw new RemoteError('workspace/folder-create-failed', 'Could not create the Workspace folder', { path }, { cause })
      }
      // Only a registration for a real directory at this location can be retried.
      if ((await lstat(path)).isDirectory() && await this.ctx.workspaceRegistry.resolveByPath(path) !== undefined) {
        return { path, created: false }
      }
      throw new RemoteError('workspace/folder-exists', 'A filesystem entry already occupies the Workspace folder', { path }, { cause })
    }
    return { path, created: true }
  }

  /**
   * Save one Workspace's title and directories in the same registry write.
   * @param request - Workspace identity, editor revision and replacement settings.
   * @returns The saved Workspace projection.
   */
  configure(request: WorkspaceConfigureRequest): Promise<WorkspaceValue> {
    return this.enqueue(async () => {
      const title = nonBlankTitle(request.title)
      const checkRevision = (revision: number): void => {
        if (revision !== request.expectedRevision) {
          throw new RemoteError('workspace/configuration-conflict', 'Workspace settings changed', {
            workspaceId: request.workspaceId,
          })
        }
      }
      const current = this.requireWorkspace(request.workspaceId)
      checkRevision(current.configurationRevision)
      this.checkTitle(current, title)
      try {
        const workspace = await this.ctx.workspaceRegistry.configure(request.workspaceId, {
          title, path: request.path, directories: request.directories,
        }, checkRevision)
        if (workspace === undefined) throw workspaceNotFound(request.workspaceId)
        return { workspace: workspaceView(workspace) }
      } catch (error) {
        throw directoryFailure(error)
      }
    })
  }

  /**
   * Rename one Workspace after serializing title ownership checks.
   * @param request - Workspace identity and proposed title.
   * @returns the updated Workspace projection.
   */
  rename(request: WorkspaceRenameRequest): Promise<WorkspaceValue> {
    return this.enqueue(async () => {
      const title = nonBlankTitle(request.title)
      const workspace = this.requireWorkspace(request.workspaceId)
      if (title !== workspace.title) {
        this.checkTitle(workspace, title)
        await workspace.setTitle(title)
      }
      return { workspace: workspaceView(workspace) }
    })
  }

  /**
   * Delete one Workspace registration without deleting its directory or Sessions.
   * @param request - Workspace identity to remove.
   * @returns deletion confirmation.
   */
  delete(request: WorkspaceDeleteRequest): Promise<WorkspaceDeleteValue> {
    return this.enqueue(async () => {
      if (!await this.ctx.workspaceRegistry.delete(brandString<WorkspaceId>(request.workspaceId))) {
        throw workspaceNotFound(request.workspaceId)
      }
      return { deleted: true }
    })
  }

  /**
   * Move one Workspace within the durable registry order.
   * @param request - moved Workspace and optional anchor.
   * @returns the complete resulting Workspace order.
   */
  async insertBefore(request: WorkspaceInsertBeforeRequest): Promise<WorkspaceOrderValue> {
    try {
      const workspaceIds = await this.ctx.workspaceRegistry.insertBefore(
        brandString<WorkspaceId>(request.workspaceId),
        request.beforeWorkspaceId === undefined
          ? undefined
          : brandString<WorkspaceId>(request.beforeWorkspaceId),
      )
      return { workspaceIds: [...workspaceIds] }
    } catch (error) {
      if (!(error instanceof WorkspaceOrderInvalidError)) throw error
      throw workspaceNotFound(error.workspaceId)
    }
  }

  /**
   * Move one accounted Session within a Workspace's manual order.
   * @param request - Workspace, Session, and optional anchor identities.
   * @returns the updated Workspace projection.
   */
  async insertSessionBefore(request: WorkspaceInsertSessionBeforeRequest): Promise<WorkspaceValue> {
    const workspace = this.requireWorkspace(request.workspaceId)
    try {
      await workspace.insertSessionBefore(request.sessionId, request.beforeSessionId)
    } catch (error) {
      if (!(error instanceof WorkspaceMoveInvalidError)) throw error
      throw new RemoteError(
        'workspace/move-invalid',
        error.message,
        {
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          ...request.beforeSessionId === undefined
            ? {}
            : { beforeSessionId: request.beforeSessionId },
        },
        { cause: error },
      )
    }
    return { workspace: workspaceView(workspace) }
  }

  /**
   * Add one known Session to the registry-global archive set. Without
   * `stopActivity` a Session with running work is refused as
   * `workspace/session-active` with the activity the registry's providers
   * reported; with it, the providers stop that work first.
   * @param request - Session identity to archive and whether to stop its work.
   * @returns the complete resulting archive set.
   */
  async archiveSession(request: WorkspaceArchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    try {
      await this.ctx.workspaceRegistry.archiveSession(
        request.sessionId,
        request.stopActivity === true ? { stopActivity: true } : {},
      )
    } catch (error) {
      if (error instanceof WorkspaceUnknownSessionError) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId }, { cause: error })
      }
      if (error instanceof WorkspaceActiveSessionError) {
        throw new RemoteError(
          'workspace/session-active',
          error.message,
          { sessionId: request.sessionId, activity: error.activity },
          { cause: error },
        )
      }
      throw error
    }
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /**
   * Archive every unarchived Session one Workspace accounts. When any of them
   * has running work the call is refused as `workspace/sessions-active`
   * without a write, naming every active Session.
   * @param request - Workspace identity.
   * @returns the complete resulting archive set and the Sessions this call archived.
   */
  async archiveAllSessions(
    request: WorkspaceArchiveAllSessionsRequest,
  ): Promise<WorkspaceArchiveAllSessionsValue> {
    let archived: readonly SessionId[] | undefined
    try {
      archived = await this.ctx.workspaceRegistry.archiveAllSessions(
        brandString<WorkspaceId>(request.workspaceId),
      )
    } catch (error) {
      if (!(error instanceof WorkspaceActiveSessionsError)) throw error
      throw new RemoteError(
        'workspace/sessions-active',
        error.message,
        { workspaceId: request.workspaceId, sessions: error.sessions },
        { cause: error },
      )
    }
    if (archived === undefined) throw workspaceNotFound(request.workspaceId)
    return {
      archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds],
      newlyArchivedSessionIds: [...archived],
    }
  }

  /**
   * Drop one Session from the registry-global archive set. An id that is not
   * archived is not an error: the call is idempotent, so a lost race with
   * another surface resolves as a no-op.
   * @param request - Session identity to unarchive.
   * @returns the complete resulting archive set.
   */
  async unarchiveSession(request: WorkspaceUnarchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    await this.ctx.workspaceRegistry.unarchiveSession(request.sessionId)
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /**
   * Add one known unarchived Session to the registry-global pin set.
   * @param request - Session identity to pin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  async pinSession(request: WorkspacePinSessionRequest): Promise<WorkspacePinValue> {
    try {
      await this.ctx.workspaceRegistry.pinSession(request.sessionId)
    } catch (error) {
      if (error instanceof WorkspaceUnknownSessionError) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId }, { cause: error })
      }
      if (error instanceof WorkspaceArchivedSessionPinError) {
        throw new RemoteError('gateway/bad-request', error.message, {}, { cause: error })
      }
      throw error
    }
    return { pinnedSessionIds: [...this.ctx.workspaceRegistry.pinnedSessionIds] }
  }

  /**
   * Drop one Session from the registry-global pin set. An id that is not
   * pinned is not an error: the call is idempotent, so a lost race with
   * another surface resolves as a no-op.
   * @param request - Session identity to unpin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  async unpinSession(request: WorkspaceUnpinSessionRequest): Promise<WorkspacePinValue> {
    await this.ctx.workspaceRegistry.unpinSession(request.sessionId)
    return { pinnedSessionIds: [...this.ctx.workspaceRegistry.pinnedSessionIds] }
  }

  private requireWorkspace(workspaceId: WorkspaceId): Workspace {
    const workspace = this.ctx.workspaceRegistry.get(brandString<WorkspaceId>(workspaceId))
    if (workspace === undefined) throw workspaceNotFound(workspaceId)
    return workspace
  }

  private checkTitle(workspace: Workspace, title: string): void {
    if (title !== workspace.title && this.ctx.workspaceRegistry.list().some(candidate =>
      candidate.id !== workspace.id && candidate.title === title)) {
      throw new RemoteError('workspace/name-conflict', `Workspace name '${title}' is already in use`, { name: title })
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation)
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}

function workspaceNotFound(workspaceId: WorkspaceId): RemoteError<'workspace/not-found'> {
  return new RemoteError(
    'workspace/not-found',
    `Workspace "${workspaceId}" not found`,
    { workspaceId },
  )
}

function nonBlankTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') throw new RemoteError('gateway/bad-request', 'Workspace title must be non-blank', {})
  return trimmed
}

function folderTitle(title: string | undefined): string {
  const name = title?.trim() ?? ''
  if (name === '' || name === '.' || name === '..' || /[/\\]/u.test(name) || name.includes('\0')
    || (process.platform === 'win32' && (/[<>:"|?*]/u.test(name) || name.endsWith('.')))) {
    throw new RemoteError('workspace/folder-name-invalid', 'Workspace name must be one valid folder name', { name })
  }
  return name
}

function directoryFailure(error: unknown): unknown {
  return error instanceof WorkspaceDirectoryError
    ? new RemoteError(error.code, error.message, { path: error.path }, { cause: error })
    : error
}
