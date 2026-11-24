/** Research page actions and the selection it shares with the conversation sidebar. */
import type { PdfRenderer } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {
  CollectionId, ContentVersionId, EvidenceRef, LibraryPaper, LibraryView, NoteId, PaperContent,
  PaperId, PaperReading, ReadingPosition, ResearchJob, ResearchJobId, ResearchTopic, TopicId, ZoteroCollection,
} from '../types.ts'

/** An anchored location to show in the research reader. */
export interface ReadingLocation {
  paperId: PaperId
  page: number
  evidence?: EvidenceRef
}

/** The action face used by the research views. */
export interface ResearchActions {
  collections: () => Promise<ZoteroCollection[]>
  library: () => Promise<LibraryView>
  sync: (collectionId: CollectionId) => Promise<LibraryView>
  read: (paperId: PaperId) => Promise<PaperReading>
  source: (paperId: PaperId, versionId: ContentVersionId) => Promise<PaperContent>
  pdf: (paperId: PaperId, versionId: ContentVersionId, signal?: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>
  loadPdfRenderer: () => Promise<PdfRenderer>
  topics: () => Promise<ResearchTopic[]>
  createTopic: (question: string) => Promise<ResearchTopic>
  addNote: (topicId: TopicId, text: string, evidence?: EvidenceRef) => Promise<ResearchTopic>
  searchRelated: (topicId: TopicId, query: string) => Promise<ResearchTopic>
  saveIdea: (topicId: TopicId, title: string, hypothesis: string, paperIds: PaperId[], expectedVersion: number) => Promise<ResearchTopic>
  editNote: (topicId: TopicId, noteId: NoteId, text: string) => Promise<ResearchTopic>
  position: (position: ReadingPosition) => Promise<void>
  savePaperNote: (paperId: PaperId, text: string, evidence?: EvidenceRef, highlight?: boolean) => Promise<PaperReading>
  markRead: (paperId: PaperId, read: boolean) => Promise<LibraryPaper>
  summarize: (paperIds: PaperId[], force?: boolean) => Promise<ResearchJob>
  draft: (topicId: TopicId, paperIds: PaperId[], expectedVersion: number, ideaIndex?: number) => Promise<ResearchJob>
  revise: (topicId: TopicId, proposal: string, expectedVersion: number) => Promise<ResearchTopic>
  jobs: () => Promise<ResearchJob[]>
  pause: (jobId: ResearchJobId) => Promise<ResearchJob>
  resume: (jobId: ResearchJobId) => Promise<ResearchJob>
  retry: (jobId: ResearchJobId) => Promise<ResearchJob>
  discuss: (title: string, evidence: EvidenceRef) => Promise<void>
}
