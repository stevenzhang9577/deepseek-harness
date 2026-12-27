/** Open a DSH Session in the workspace after ensuring the session catalog is loaded. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

interface SessionNavigationCatalog {
  readonly list: { getSnapshot(): { phase: string; byId: Readonly<Partial<Record<SessionId, unknown>>> } }
  refresh(): Promise<void>
}

/**
 * Thrown by `openKnownSession` when the host Session catalog is not ready or does not list the target Session.
 * The management panel catches it to display a localized error message.
 */
export class SessionNavigationError extends Error {
  constructor(readonly code: 'not-ready' | 'not-listed') { super(code) }
}

/** Select `id` in the workspace once the catalog lists it, unless aborted first. */
export async function openKnownSession(
  sessions: SessionNavigationCatalog, id: SessionId, open: (id: SessionId) => void, signal: AbortSignal,
): Promise<boolean> {
  const cancelled = () => signal.aborted
  if (cancelled()) return false
  if (sessions.list.getSnapshot().phase !== 'ready' || !sessions.list.getSnapshot().byId[id]) await sessions.refresh()
  if (cancelled()) return false
  const list = sessions.list.getSnapshot()
  if (list.phase !== 'ready') throw new SessionNavigationError('not-ready')
  if (!list.byId[id]) throw new SessionNavigationError('not-listed')
  open(id)
  return true
}
