/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { GovernedMergeRecord } from './governed-merge.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type {
  AnalysisCatalog, AnalysisExcerpt, AnalysisPreview, AnalysisReport, AnalysisReportSummary, AnalysisRequest, AnalysisSessionRef,
  ExternalSource,
} from '../analysis/contracts.ts'
import type { LocalHandoff, LocalStart, LocalTask, LocalTaskView, LocalView } from '../local/contracts.ts'
import type { BoardQuery, BoardUpdate, BoardView, TerminalProcess } from '../local/board-types.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = (typeof TICKET_FILTERS)[number]
export type ThreadFilter = (typeof THREAD_FILTERS)[number]
interface Paged {
  offset?: number
  limit?: number
}
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface GovernedMergeView
  extends Pick<GovernedMergeRecord, 'id' | 'pullNumber' | 'head' | 'reviewer' | 'approvedAt' | 'state' | 'detail'> {
  pullUrl: string
  reviewers: readonly string[]
}

export interface Api {
  'GET local': { response: LocalView }
  'PUT local/codex/settings': { body: { enabled: boolean }; response: { accepted: true } }
  'POST local/codex/:id/open': { id: string; response: { accepted: true } }
  'GET local/board': { response: BoardView }
  'POST local/board': { body: BoardQuery; response: BoardUpdate }
  'GET local/board/codex/:id/turn': { id: string; response: { turnId: string | null } }
  'POST local/board/claude/:id/attach': { id: string; body: TerminalProcess; response: { accepted: true } }
  'GET local/board/tasks/:id': { id: string; response: LocalTaskView }
  'PUT local/board/settings': { body: { days: number | null }; response: { accepted: true } }
  'PUT local/board/placement': { body: { key: string; later: boolean }; response: { accepted: true } }
  'POST local/questions/:id': { body: { replies: Record<string, string> }; response: { accepted: true } }
  'POST local/message': { body: { id: string; text: string }; response: { accepted: true } }
  'POST local/stop': { response: { accepted: true } }
  'POST local/tasks': { body: LocalStart; response: LocalTask }
  'POST local/tasks/:id/dispatch': { body: { handoff?: LocalHandoff; prompt?: string; separate?: true }; response: LocalTask }
  'POST local/tasks/:id/append': { body: { to: string; prompt: string }; response: LocalTask }
  'POST local/tasks/:id/return': { body: { requestId: string; text: string }; response: { accepted: true } }
  'POST local/tasks/:id/open-codex': { response: { accepted: true } }
  'POST local/tasks/:id/steer': { body: { requestId: string; text: string }; response: { accepted: true } }
  'POST local/tasks/:id/stop': { response: { accepted: true } }
  'POST local/tasks/:id/release': { response: { accepted: true } }
  'POST local/approvals/:id': { body: { accepted: boolean }; response: { accepted: true } }
  'GET analysis/catalog': { query: { source: ExternalSource; scope?: 'all' }; response: AnalysisCatalog }
  'GET analysis/session': { query: AnalysisSessionRef; response: AnalysisExcerpt }
  'GET analysis/reports': { response: readonly AnalysisReportSummary[] }
  'GET analysis/reports/:id': { response: AnalysisReport }
  'POST analysis/preview': { body: AnalysisRequest; response: AnalysisPreview }
  'POST analysis/run': { body: { previewId: string }; response: AnalysisReport }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'GET deployment/feishu': { response: { enabled: boolean; writable: boolean } }
  'PUT deployment/feishu': {
    body: { enabled: boolean | null; expected: boolean }
    response: { enabled: boolean; restarting: boolean }
  }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/merges/:operation/reconcile': { response: { state: GovernedMergeRecord['state'] } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': {
    body: { value: unknown; revision: number }
    response: { revision: number; restarting: boolean }
  }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': {
    body: { config: PromptConfig; baseRevision: number }
    response: { revision: number; context_delivery: Delivery }
  }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}`
  ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}`
    ? Record<Name, string>
    : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
