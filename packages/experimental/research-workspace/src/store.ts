/** Durable records and validation for the research workspace. */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { defineDomain, type DomainGlobalSpec } from '@deepseek-ai/dsh-storage-domain'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'
import type {
  CollectionId, ContentVersionId, NoteId, PaperId, ResearchJobId, SummaryId, TopicId,
} from './types.ts'

const id = <T extends Branded<string>>() => z.string().min(1).transform(value => brandString<T>(value))
const paperId = id<PaperId>()
const collectionId = id<CollectionId>()
const versionId = id<ContentVersionId>()
const topicId = id<TopicId>()
const jobId = id<ResearchJobId>()
const page = z.number().int().positive()

const collection = z.object({ id: collectionId, title: z.string(), parentId: collectionId.optional() })
const paper = z.object({
  id: paperId, collectionIds: z.array(collectionId), title: z.string(), authors: z.array(z.string()),
  year: z.number().int().optional(), abstract: z.string(), doi: z.string().optional(),
})
const library = z.object({ collection: collection.optional(), papers: z.array(paper) })
const evidence = z.object({ paperId, versionId, page, quote: z.string().min(1) })
const sources = z.array(z.object({
  paperId, title: z.string(), versionId: versionId.optional(), kind: z.enum(['current', 'cached', 'missing', 'quotation', 'omitted']),
}))
const note = z.object({
  id: id<NoteId>(), text: z.string(), evidence: evidence.optional(), createdAt: z.string(),
  kind: z.enum(['note', 'highlight']).optional(),
})
const idea = z.object({
  title: z.string(), hypothesis: z.string(), reasoning: z.string(), evidence: z.array(evidence), uncertainty: z.string(),
  origin: z.literal('researcher').optional(),
})
const relatedWork = z.object({
  query: z.string(), provider: z.string(), queriedAt: z.string(), elapsedMs: z.number().nonnegative(),
  results: z.array(z.object({ url: z.string(), title: z.string().optional(), snippet: z.string().optional() })),
})
const revision = z.object({
  version: z.number().int().positive(), createdAt: z.string(), kind: z.enum(['generated', 'edited']),
  paperIds: z.array(paperId), notes: z.array(note).optional(), selectedIdea: idea.optional(), jobId: jobId.optional(),
  comparison: z.array(z.object({
    paperId, title: z.string().optional(), task: z.string(), method: z.string(), baseline: z.string(), metric: z.string(),
    conditions: z.string(), evidence: z.array(evidence),
  })),
  ideas: z.array(idea), proposal: z.string(), proposalEvidence: z.array(evidence), openQuestions: z.array(z.string()),
  draftEvidence: z.array(evidence).optional(), sources: sources.optional(),
  proposalSections: z.array(z.object({
    heading: z.string(), text: z.string(), evidence: z.array(evidence), noteIds: z.array(id<NoteId>()),
  })).optional(),
  relatedWork: z.array(relatedWork).optional(),
})
const summary = z.object({
  id: id<SummaryId>(), paperId, versionId: versionId.optional(), createdAt: z.string(), tldr: z.string(),
  coverage: z.enum(['abstract', 'fulltext', 'partial']), coveredPages: z.array(page).optional(), totalPages: page.optional(),
  sections: z.array(z.object({ title: z.string(), text: z.string(), evidence: z.array(evidence) })),
  sourceFingerprint: z.string(), jobId,
})
const paperState = z.object({
  paper, read: z.boolean().optional(), notes: z.array(note), summaries: z.array(summary), currentVersionId: versionId.optional(),
})
const paperContent = z.object({
  paperId, versionId, pages: z.array(z.object({ page, text: z.string() })), pageCount: page.optional(),
})
const topic = z.object({
  id: topicId, question: z.string(), notes: z.array(note), versions: z.array(revision), updatedAt: z.string(),
  relatedWork: z.array(relatedWork).optional(),
})
const job = z.object({
  id: jobId, kind: z.enum(['summary', 'research']),
  status: z.enum(['queued', 'running', 'paused', 'completed', 'interrupted', 'failed']),
  createdAt: z.string(), topicId: topicId.optional(),
  items: z.array(z.object({
    paperId: paperId.optional(), title: z.string(),
    status: z.enum(['queued', 'running', 'completed', 'skipped', 'failed']), errorCode: z.string().optional(),
  })),
  sessionId: id<SessionId>(), paperIds: z.array(paperId), force: z.boolean().optional(),
  expectedVersion: z.number().int().nonnegative().optional(), ideaIndex: z.number().int().nonnegative().optional(),
  inputNotes: z.array(note).optional(),
  sources: sources.optional(),
  inputRelatedWork: z.array(relatedWork).optional(),
})

const libraryGlobal: DomainGlobalSpec<z.infer<typeof library>> = {
  schema: library, initial: { papers: [] },
}

/** One committed Zotero snapshot and immutable content, jobs and user records. */
export const researchStore = defineDomain({
  name: 'research_workspace',
  version: 1,
  layout: 'per-record',
  global: libraryGlobal,
  tables: {
    papers: { valueSchema: paperState },
    contents: { valueSchema: paperContent },
    reading: { valueSchema: z.object({ paperId, page }) },
    topics: { valueSchema: topic },
    jobs: { valueSchema: job },
  },
})

/** Persisted job plus its non-public model session and inputs. */
export type StoredJob = z.infer<typeof job>
/** Paper-owned notes and current summary history. */
export type PaperState = z.infer<typeof paperState>
/** Internal summary, including sync freshness and idempotency. */
export type StoredSummary = z.infer<typeof summary>
/** Research topic with operation ids used to recover its committed revisions. */
export type StoredTopic = z.infer<typeof topic>
