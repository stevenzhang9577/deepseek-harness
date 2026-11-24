/** Expected errors in the research workspace. */

import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Stable error codes that the client maps to visible recovery actions. */
export type ResearchErrorCode =
  | 'RESEARCH_ZOTERO_UNAVAILABLE' | 'RESEARCH_ZOTERO_DENIED'
  | 'RESEARCH_ZOTERO_RESPONSE_INVALID' | 'RESEARCH_ZOTERO_NOT_FOUND'
  | 'RESEARCH_SOURCE_LIMIT' | 'RESEARCH_PDF_UNAVAILABLE' | 'RESEARCH_PDF_INVALID'
  | 'RESEARCH_NOT_FOUND' | 'RESEARCH_CONFLICT' | 'RESEARCH_INVALID_EVIDENCE'
  | 'RESEARCH_SESSION_UNAVAILABLE' | 'RESEARCH_GENERATION_FAILED'
  | 'RESEARCH_INTERRUPTED' | 'RESEARCH_INVALID_REQUEST'
  | 'RESEARCH_WEB_UNAVAILABLE'
  | 'RESEARCH_WEB_SEARCH_FAILED'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap extends Record<ResearchErrorCode, Record<string, never>> {}
}

/** A research operation failure with a machine-readable recovery code. */
export class ResearchError extends RemoteError<ResearchErrorCode> {
  /** @param code - failure class. @param message - diagnostic detail. @param options - underlying cause. */
  constructor(code: ResearchErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, {}, options)
  }
}
