/** Wire values shared by the local history reader and the Desktop analysis panel. */
import { z } from 'zod'

/** Sources available in the local history panel. */
export const analysisSources = ['dsh', 'codex', 'claude', 'agy'] as const
/** Maximum sessions that share one preview and model request. */
export const MAX_ANALYSIS_SESSIONS = 6
/** Maximum UTF-16 length of the optional analysis question. */
export const MAX_QUESTION_CHARS = 1000

const sourceSchema = z.enum(analysisSources)
/** Provider that owns an analysis session identity. */
export type AnalysisSource = z.infer<typeof sourceSchema>
/** Validates sources without a native Desktop session list. */
export const externalSourceSchema = sourceSchema.exclude(['dsh'])
/** Source using its own local metadata reader. */
export type ExternalSource = z.infer<typeof externalSourceSchema>

/** Validates source and opaque session identity without accepting a file path. */
export const sessionRefSchema = z.object({
  source: sourceSchema,
  id: z.string().max(128).regex(/^\w[\w.:-]*$/u),
})
/** Identity of one session in its original source. */
export type AnalysisSessionRef = z.infer<typeof sessionRefSchema>

/** Local metadata used for browsing and identifying excerpts. */
export interface AnalysisSession extends AnalysisSessionRef {
  readonly title: string
  readonly project?: string
  readonly updatedAt: number
}

/** Recent session metadata with an indication of source-side omission. */
export interface AnalysisCatalog {
  readonly sessions: readonly AnalysisSession[]
  readonly hasMore: boolean
}

/** Validates the scope a user requests before a model call is allowed. */
export const previewRequestSchema = z.object({
  sessions: z.array(sessionRefSchema).min(1).max(MAX_ANALYSIS_SESSIONS)
    .refine(sessions => new Set(sessions.map(({ source, id }) => `${source}:${id}`)).size === sessions.length),
  model: z.object({ provider: z.string().min(1).max(160), model: z.string().min(1).max(200) }),
  question: z.string().trim().max(MAX_QUESTION_CHARS),
  locale: z.enum(['zh', 'en']),
  includeTools: z.boolean(),
}).strict()
/** Session selection, provider route, and user preferences for analysis. */
export type AnalysisRequest = z.infer<typeof previewRequestSchema>

/** Visible record with its original event or message position. */
export interface TranscriptEntry {
  readonly anchor: string
  readonly kind: 'user' | 'assistant' | 'tool' | 'status'
  readonly text: string
  readonly turn?: number
  readonly at?: number
}

/** Bounded transcript record with a reference unique within a preview. */
export interface Evidence extends TranscriptEntry {
  readonly id: string
  readonly clipped: boolean
}

/** One session's excerpt and its coverage status. */
export interface AnalysisExcerpt {
  readonly session: AnalysisSession
  readonly entries: readonly Evidence[]
  readonly partial: boolean
}

/** Exact scope and text reviewed before sending the model request. */
export interface AnalysisPreview {
  readonly retention?: true
  readonly id: string
  readonly model: AnalysisRequest['model']
  readonly question: string
  readonly excerpts: readonly AnalysisExcerpt[]
}

/** Types of cited claims a report may contain. */
export const findingKinds = ['goal', 'verified', 'failure', 'open'] as const
const citedText = z.object({
  text: z.string().trim().min(1).max(1200),
  evidence: z.array(z.string().regex(/^E[1-9]\d*$/u)).min(1).max(8),
}).strict()
/** Validates report text and citation syntax at the model boundary. */
export const resultSchema = z.object({
  retention: z.array(citedText.extend({ session: z.number().int().positive(), verdict: z.enum(['keep', 'archive', 'undecided']) })).max(MAX_ANALYSIS_SESSIONS).optional(),
  findings: z.array(citedText.extend({ kind: z.enum(findingKinds), tentative: z.boolean() })).min(1).max(24),
  nextStep: citedText.nullable(),
}).strict()
/** Validated findings and an optional next step. */
export type AnalysisResult = z.infer<typeof resultSchema>

/** Locally committed report without body or citation text. */
export interface AnalysisReportSummary {
  readonly id: string
  readonly createdAt: number
  readonly sessions: readonly AnalysisSession[]
}

/** Locally committed report and the exact evidence it cites. */
export interface AnalysisReport extends AnalysisReportSummary {
  readonly preview: AnalysisPreview
  readonly result: AnalysisResult
}

/** Stable errors shown by the analysis panel. */
export const analysisFailures = [
  'sourceUnavailable', 'sessionUnavailable', 'noContent', 'previewExpired', 'analysisBusy', 'modelFailed',
  'resultInvalid', 'reportMissing', 'analysisStopped',
] as const
/** Failure categorization shared by the Host and panel. */
export type AnalysisFailure = typeof analysisFailures[number]
