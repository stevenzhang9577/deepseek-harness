/** Typed local history failures exposed through the owner-authenticated panel. */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { AnalysisFailure } from './contracts.ts'

/** Analysis failure carrying a localized panel discriminator without exposing the dependency error. */
export class LocalAnalysisError extends HarnessError {
  /** @param reason - localized failure discriminator. @param cause - optional internal dependency error. */
  constructor(readonly reason: AnalysisFailure, cause?: unknown) {
    super(reason, `SUPERAGENT_ANALYSIS_${reason.replace(/[A-Z]/gu, letter => `_${letter}`).toUpperCase()}`, { cause })
    this.name = 'LocalAnalysisError'
  }
}
