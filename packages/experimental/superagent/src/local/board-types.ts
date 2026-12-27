/** Compact session metadata for the owner’s task board. */
import { z } from 'zod'
import { analysisSources, type AnalysisSession, type ExternalSource } from '../analysis/contracts.ts'
import type { LocalTask, TaskProgress } from './contracts.ts'

/** Validates the number of idle days, or disables future automatic archiving. */
export const idleDaysSchema = z.number().int().min(1).max(3650).nullable()
/** Identifies either an exact native session or a task that has no native session yet. */
export const boardKeySchema = z.string().max(140).regex(/^(codex|claude|agy|dsh|task):[\w.:-]+$/u)

const threadId = z.uuid()

/**
 * Build the Codex Desktop link for the native thread recorded on a dispatched task.
 * @param task - The receipt selected by the owner.
 * @returns The exact thread link once the receipt names a Codex session.
 */
export function codexThreadLink(task: LocalTask): string | undefined {
  const session = task.session
  if (task.target.source !== 'codex' || task.status === 'draft' || task.status === 'forwarded' || task.forwardedTo ||
    session?.source !== 'codex' || !threadId.safeParse(session.id).success) return undefined
  if (task.status === 'queued' && (task.target.kind !== 'resume' || task.target.id !== session.id)) return undefined
  return `codex://threads/${session.id}`
}

/** Identifies one observed Claude background process across a terminal launch. */
export const terminalProcessSchema = z.object({
  shortId: z.string().regex(/^[a-z\d][a-z\d-]{5,63}$/iu),
  pid: z.number().int().positive(),
  startedAt: z.number().int().positive(),
}).strict()
/** Native identity checked again when the owner opens Terminal. */
export type TerminalProcess = z.infer<typeof terminalProcessSchema>

/** Native directory observation. Idle and unloaded sessions have no verified live progress. */
export interface BoardSession extends AnalysisSession {
  readonly state: 'recent' | 'running' | 'waiting'
  readonly archived: boolean
  readonly terminal?: TerminalProcess
}

/** Home and archive groups are mutually exclusive. */
export type BoardGroup = 'attention' | 'working' | 'later' | 'recent' | 'archive'

/** Saved local filing choices follow the native identity across turns. */
export interface BoardPlacement {
  readonly later?: true
  readonly archivedThrough?: number
}

/** One selectable row per session, with open drafts kept independently actionable. */
export interface BoardRow {
  readonly key: string
  readonly source: AnalysisSession['source']
  readonly title: string
  readonly cwd: string
  /** Native project name recorded when Superagent dispatched the task. */
  readonly projectName?: string
  readonly at: number
  readonly group: BoardGroup
  readonly status: LocalTask['status'] | BoardSession['state']
  readonly later: boolean
  readonly taskId?: string
  readonly session?: AnalysisSession
  readonly terminal?: TerminalProcess
  readonly latest?: TaskProgress
  readonly failure?: LocalTask['failure']
  readonly nativeArchived?: true
}

/** Size of one user-requested increment in a task group. */
export const boardGroupSize = 8

/** A filtered page and the previously received revision, scoped to the requesting panel. */
export const boardQuerySchema = z.strictObject({
  archive: z.boolean(), query: z.string().max(500), project: z.string().max(8192), source: z.enum(analysisSources).or(z.literal('')),
  limits: z.partialRecord(z.enum(['attention', 'working', 'later', 'recent', 'archive']), z.int().min(1).max(100_000)),
  labels: z.record(z.string().max(64), z.string().max(256)).optional(),
  includeProjects: z.boolean().optional(),
  selected: z.object({ key: boardKeySchema, taskId: z.string().max(128).optional() }).optional(),
  revision: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
})

/** Host-side search and page selection. */
export type BoardQuery = z.infer<typeof boardQuerySchema>

/** A number refers to a row in the exact previous revision supplied by the caller. */
export type BoardUpdate = { unchanged: true } | (Omit<BoardView, 'rows'> & {
  revision: string
  projects: string[]
  counts: Record<BoardGroup, number>
  rows: (BoardRow | number)[]
})

/** Profile-local filing policy and current compact directory. */
export interface BoardView {
  readonly days: number | null
  readonly catalog: 'loading' | 'ready' | 'unavailable'
  readonly unavailableSources: readonly ExternalSource[]
  readonly rows: readonly BoardRow[]
  readonly canShareCodex: boolean
}
