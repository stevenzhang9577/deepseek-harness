/** Shared records for the literature library and research workspace. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Zotero collection key. */
export type CollectionId = Branded<'ResearchCollectionId'>
/** Zotero library item key. */
export type PaperId = Branded<'ResearchPaperId'>
/** SHA-256 of the original PDF bytes. */
export type ContentVersionId = Branded<'ResearchContentVersionId'>
/** Durable summary revision. */
export type SummaryId = Branded<'ResearchSummaryId'>
/** Durable topic identity. */
export type TopicId = Branded<'ResearchTopicId'>
/** Durable note identity. */
export type NoteId = Branded<'ResearchNoteId'>
/** Durable operation identity. */
export type ResearchJobId = Branded<'ResearchJobId'>

/** A collection from the local Zotero library. */
export interface ZoteroCollection {
  id: CollectionId
  title: string
  parentId?: CollectionId | undefined
}

/** Zotero's bibliography and author abstract for one item. */
export interface Paper {
  id: PaperId
  collectionIds: CollectionId[]
  title: string
  authors: string[]
  year?: number | undefined
  abstract: string
  doi?: string | undefined
}

/** Extracted PDF text at a one-based physical page. */
export interface PaperPage {
  page: number
  text: string
}

/** Extracted text for one immutable PDF version. */
export interface PaperContent {
  paperId: PaperId
  versionId: ContentVersionId
  pages: PaperPage[]
  pageCount?: number | undefined
}

/** A quotation from a specific PDF version and page. */
export interface EvidenceRef {
  paperId: PaperId
  versionId: ContentVersionId
  page: number
  quote: string
}

/** Materials that contributed text to a summary. */
export type SummaryCoverage = 'abstract' | 'fulltext' | 'partial'

/** A section of a paper summary, with its available source references. */
export interface SummarySection {
  title: string
  text: string
  evidence: EvidenceRef[]
}

/** The generated summary and the pages consulted to produce it. */
export interface SummaryDraft {
  tldr: string
  sections: SummarySection[]
  coverage: SummaryCoverage
  coveredPages?: number[] | undefined
  totalPages?: number | undefined
}

/** A saved version of a generated paper summary. */
export interface PaperSummary extends SummaryDraft {
  id: SummaryId
  paperId: PaperId
  versionId?: ContentVersionId | undefined
  createdAt: string
}

/** Bibliographic fields plus the workspace's current reading status. */
export interface LibraryPaper extends Paper {
  summary?: Pick<PaperSummary, 'id' | 'coverage' | 'tldr' | 'versionId'> | undefined
  read?: boolean | undefined
  noteCount?: number | undefined
  currentVersionId?: ContentVersionId | undefined
}

/** A saved Zotero collection and its synchronized members. */
export interface LibraryView {
  collection?: ZoteroCollection | undefined
  papers: LibraryPaper[]
  lastReading?: ReadingPosition | undefined
}

/** Last opened paper and physical page for resuming reading. */
export interface ReadingPosition {
  paperId: PaperId
  page: number
}

/** A paper, parsed original, summary history and personal notes. */
export interface PaperReading {
  paper: LibraryPaper
  content?: PaperContent | undefined
  summaries: PaperSummary[]
  notes: ResearchNote[]
  sourceErrorCode?: string | undefined
}

/** An observation or question written by the researcher. */
export interface ResearchNote {
  id: NoteId
  text: string
  evidence?: EvidenceRef | undefined
  createdAt: string
  kind?: 'note' | 'highlight' | undefined
}

/** One paper's task, method and evaluation conditions. */
export interface ComparisonRow {
  paperId: PaperId
  title?: string | undefined
  task: string
  method: string
  baseline: string
  metric: string
  conditions: string
  evidence: EvidenceRef[]
}

/** A candidate, its testable claim and the most important remaining uncertainty. */
export interface ResearchIdea {
  title: string
  hypothesis: string
  reasoning: string
  evidence: EvidenceRef[]
  uncertainty: string
  origin?: 'researcher' | undefined
}

/** Materials chosen for one research stage. */
export interface ResearchInput {
  question: string
  papers: Paper[]
  contents: PaperContent[]
  sources?: ResearchSource[] | undefined
  notes: ResearchNote[]
  idea?: ResearchIdea | undefined
  relatedWork?: RelatedWorkSearch[] | undefined
}

/** The PDF selected at admission or a saved quotation included in the model request. */
export interface ResearchSource {
  paperId: PaperId
  title: string
  kind: 'current' | 'cached' | 'missing' | 'quotation' | 'omitted'
  versionId?: ContentVersionId | undefined
}

/** Public search output presented separately from locally verified PDF evidence. */
export interface RelatedWorkResult {
  url: string
  title?: string | undefined
  snippet?: string | undefined
}

/** One explicitly requested supplemental search and its published result links. */
export interface RelatedWorkSearch {
  query: string
  provider: string
  queriedAt: string
  elapsedMs: number
  results: RelatedWorkResult[]
}

/** One named proposal section and the sources it used when drafted. */
export interface ProposalSection {
  heading: string
  text: string
  evidence: EvidenceRef[]
  noteIds: NoteId[]
}

/** The comparison, candidate ideas and optional experiment design. */
export interface ResearchDraft {
  comparison: ComparisonRow[]
  ideas: ResearchIdea[]
  proposal: string
  proposalEvidence: EvidenceRef[]
  draftEvidence?: EvidenceRef[] | undefined
  sources?: ResearchSource[] | undefined
  proposalSections?: ProposalSection[] | undefined
  openQuestions: string[]
}

/** Committed generated or human-edited version of a topic's results. */
export interface ProposalRevision extends ResearchDraft {
  version: number
  createdAt: string
  kind: 'generated' | 'edited'
  paperIds: PaperId[]
  notes?: ResearchNote[] | undefined
  selectedIdea?: ResearchIdea | undefined
  relatedWork?: RelatedWorkSearch[] | undefined
}

/** A question and its last committed research decisions. */
export interface ResearchTopic {
  id: TopicId
  question: string
  notes: ResearchNote[]
  versions: ProposalRevision[]
  updatedAt: string
  review?: {
    changedNotes: NoteId[]
    changedSources: PaperId[]
    sections?: { heading: string; noteIds: NoteId[]; paperIds: PaperId[] }[] | undefined
  } | undefined
  relatedWork?: RelatedWorkSearch[] | undefined
}

/** Papers and model session selected for a summary batch. */
export interface SummaryRequest {
  paperIds: PaperId[]
  sessionId: SessionId
  force?: boolean | undefined
}

/** Comparison or proposal generation for the current topic revision. */
export interface DraftRequest {
  topicId: TopicId
  paperIds: PaperId[]
  sessionId: SessionId
  expectedVersion: number
  ideaIndex?: number | undefined
}

/** A single paper or research stage moving through a job. */
export interface ResearchJobItem {
  paperId?: PaperId | undefined
  title: string
  status: 'queued' | 'running' | 'completed' | 'skipped' | 'failed'
  errorCode?: string | undefined
}

/** Persisted status of a generation request. */
export interface ResearchJob {
  id: ResearchJobId
  kind: 'summary' | 'research'
  status: 'queued' | 'running' | 'paused' | 'completed' | 'interrupted' | 'failed'
  items: ResearchJobItem[]
  sources?: ResearchSource[] | undefined
  topicId?: TopicId | undefined
  createdAt: string
}
