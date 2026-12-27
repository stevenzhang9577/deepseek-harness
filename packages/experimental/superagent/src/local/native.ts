/** Local CLI discovery and provider callbacks for owner-controlled native turns. */
import { accessSync, constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { AnalysisSession } from '../analysis/contracts.ts'
import type { LocalFailure, LocalHandoff, LocalQuestion, LocalTask, TaskProgress } from './contracts.ts'

/** A typed failure safe to report in the workbench. */
export class LocalError extends HarnessError {
  /** @param reason - Workbench failure code. @param cause - Private dependency error. */
  constructor(readonly reason: LocalFailure, cause?: unknown) {
    super(reason, `SUPERAGENT_LOCAL_${reason.replace(/[A-Z]/gu, letter => `_${letter}`).toUpperCase()}`, { cause })
  }
}

/**
 * Locate an installed native CLI without shell interpolation.
 * @param name - Native client executable name.
 * @param configured - Deployment-selected exact path, when set.
 * @returns Executable path, or a typed failure if it cannot be found.
 */
export function findLocalCli(name: 'codex' | 'claude' | 'agy', configured?: string): string {
  const directories = (process.env.PATH ?? '').split(delimiter).filter(directory => isAbsolute(directory))
  for (const path of configured ? [configured] : [...directories, join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'].map(dir => join(dir, name))) {
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'ENOTDIR') throw error
    }
  }
  throw new LocalError('nativeUnavailable')
}

/** Commands valid only for the provider turn that installed them. */
export interface NativeControls {
  /** @param text - Additional direct user input. @param id - Correlation id. @returns When the provider accepts the input. */
  steer?(text: string, id: string): Promise<void>
  /** @returns When the provider accepts the interruption request. */
  interrupt(): Promise<void>
  readonly shared: boolean
}

/** Hooks a provider uses to publish observed state and block for one owner decision. */
export interface NativeRun {
  readonly task: LocalTask
  readonly handoff: LocalHandoff | undefined
  readonly signal: AbortSignal
  /** @param session - Provider-confirmed native session, refreshed when its native title changes. */
  opened(session: AnalysisSession): void
  /** Register the dispatch intent before sending a turn or joining a running one. */
  submitted(): void
  /** @param text - Currently visible response text. */
  update(text: string): void
  /** Refresh the current turn's observed activity time without storing its event payload. */
  activity?(): void
  /** @param kind - Completed native event. @param text - User-visible detail. */
  progress?(kind: TaskProgress['kind'], text: string): void
  /** @param questions - Exact provider questions. @param signal - Native turn lifetime. @returns Owner answers by question ID. */
  ask?(questions: LocalQuestion['questions'], signal: AbortSignal): Promise<Record<string, string>>
  /** @param files - Paths confirmed by the provider in this turn. */
  artifacts?(files: readonly string[]): void
  /** @param control - Operations tied to the active provider turn. */
  controls(control: NativeControls): void
  /**
   * Await a single owner decision. Abandonment denies it.
   * @param action - Provider action label.
   * @param detail - Command, file diff, or other action details visible to the owner.
   * @param signal - Optional cancellation for this request.
   * @returns Whether the current owner approved once.
   */
  approve(action: string, detail: string, signal?: AbortSignal): Promise<boolean>
}

/** Provider-confirmed final status. Transport loss after submission is handled by the workbench. */
export type NativeResult = 'completed' | 'failed' | 'stopped'
