/** Compact session metadata for the owner’s task board. */
import { z } from 'zod'
import type { AnalysisSession, ExternalSource } from '../analysis/contracts.ts'
import type { LocalTask, TaskProgress } from './contracts.ts'

/** Validates the number of idle days, or disables future automatic archiving. */
export const idleDaysSchema = z.number().int().min(1).max(3650).nullable()
/** Identifies either an exact native session or a task that has no native session yet. */
export const boardKeySchema = z.string().max(140).regex(/^(codex|claude|agy|dsh|task):[\w.:-]+$/u)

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
  readonly at: number
  readonly group: BoardGroup
  readonly status: LocalTask['status'] | BoardSession['state']
  readonly later: boolean
  readonly taskId?: string
  readonly session?: AnalysisSession
  readonly terminal?: TerminalProcess
  readonly latest?: TaskProgress
  readonly nativeArchived?: true
}

/** Profile-local filing policy and current compact directory. */
export interface BoardView {
  readonly days: number | null
  readonly catalog: 'loading' | 'ready' | 'unavailable'
  readonly unavailableSources: readonly ExternalSource[]
  readonly rows: readonly BoardRow[]
  readonly canShareCodex: boolean
}
