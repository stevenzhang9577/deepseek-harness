/** Read-only source operations and transcript normalization shared by the external adapters. */
import type { AnalysisCatalog, AnalysisSession, TranscriptEntry } from './contracts.ts'

/** One provider's view of the selected Session. */
export interface Transcript {
  readonly session: AnalysisSession
  readonly entries: readonly TranscriptEntry[]
  readonly partial: boolean
}

/** Read-only transcript access for a history provider. */
export interface HistoryReader {
  /**
   * Read the selected session without resuming it.
   * @param id - source-owned session id.
   * @param signal - cancellation for a stale read.
   * @returns visible transcript entries and coverage status.
   */
  read(id: string, signal: AbortSignal): Promise<Transcript>
}

/** Local catalog alongside the transcript reader for an external source. */
export interface HistorySource extends HistoryReader {
  /**
   * List recently active sessions exposed by the local provider.
   * @param signal - cancellation for a stale request.
   * @param pinned - identifiers to include beyond the recent list for the local board.
   * @param all - Scan older pages for an explicit search. Otherwise return the recent list.
   * @returns Session metadata and whether additional rows were omitted.
   */
  list(signal: AbortSignal, pinned?: readonly string[], all?: boolean): Promise<AnalysisCatalog>
  /**
   * @param id - Source-owned conversation id.
   * @param signal - Cancellation for a stale request.
   * @returns The selected conversation's metadata without reading messages.
   */
  session(id: string, signal: AbortSignal): Promise<AnalysisSession>
}

/**
 * Read only explicit text blocks.
 * @param value - untrusted provider content.
 * @returns visible text in order.
 */
export function externalText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.flatMap((block: unknown) => {
    const item = object(block)
    return item.type === 'text' && typeof item.text === 'string' ? [item.text] : []
  }).join('\n')
}

/**
 * Treat unknown records as empty for field lookup.
 * @param value - untrusted provider data.
 * @returns fields when present.
 */
export function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
