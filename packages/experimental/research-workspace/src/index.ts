/** Host of the Zotero literature library and evidence-linked research workspace. */

import { createHash, randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-web'
import Schema from '@deepseek-ai/schemastery'
import { ResearchError } from './error.ts'
import { draftResearch, revisedEvidence, summarize } from './generate.ts'
import { ZoteroSource } from './literature.ts'
import { searchRelatedWork } from './related-work.ts'
import { createResearchCompleter } from './research-llm.ts'
import { researchStore, type PaperState, type StoredJob, type StoredTopic } from './store.ts'
import type {
  CollectionId, ContentVersionId, DraftRequest, EvidenceRef, LibraryPaper, LibraryView, NoteId, Paper, PaperContent, PaperId,
  PaperReading, PaperSummary, ReadingPosition, ResearchJob, ResearchJobId, ResearchNote, ResearchTopic,
  ResearchSource, SummaryId, SummaryRequest, TopicId, ZoteroCollection,
} from './types.ts'

/** Installation limits for PDF input, generation and batch size. */
export interface Config {
  /** Timeout in milliseconds for one Zotero request. */
  requestTimeoutMs: number
  /** Maximum size of a single PDF attachment in bytes. */
  maxPdfBytes: number
  /** Maximum number of pages accepted from one PDF. */
  maxPdfPages: number
  /** Maximum extracted text length per paper. */
  maxExtractedChars: number
  /** Maximum entries to collect across pages of one Zotero listing. */
  maxListEntries: number
  /** Maximum number of papers in one summary job. */
  maxBatchPapers: number
  /** Maximum number of selected papers in a topic draft. */
  maxResearchPapers: number
  /** Maximum public search results per related work query. */
  maxRelatedWorkResults: number
  /** Number of recent related work searches retained per topic. */
  maxRelatedWorkSearches: number
  /** Time budget in milliseconds for an auxiliary model request. */
  timeoutMs: number
  /** Output token budget requested from the model. */
  maxOutputTokens: number
  /** Maximum UTF-8 response size in bytes before generation stops. */
  maxResponseBytes: number
  /** Combined UTF-8 byte budget for instructions and input materials. */
  maxInputBytes: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the research workspace and its model jobs. */
    researchWorkspace: ResearchWorkspace
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'researchWorkspace/owner-only': Record<string, never>
  }
}

function key(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function latestVersion(topic: ResearchTopic): number {
  return topic.versions.at(-1)?.version ?? 0
}

function publicJob(job: StoredJob): ResearchJob {
  const { id, kind, status, items, topicId, createdAt } = job
  return { id, kind, status, items, topicId, createdAt, sources: job.sources }
}

function publicSummary(summary: PaperState['summaries'][number]): PaperSummary {
  const { sourceFingerprint: _sourceFingerprint, jobId: _jobId, ...record } = summary
  return record
}

function publicTopic(topic: StoredTopic): ResearchTopic {
  return { ...topic, versions: topic.versions.map(({ jobId: _jobId, ...version }) => version) }
}

function requiredText(value: string, maxChars: number): string {
  const result = value.trim()
  if (!result || result.length > maxChars) {
    throw new ResearchError('RESEARCH_INVALID_REQUEST', 'Provide text within the supported length.')
  }
  return result
}

function markdownSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>()
  const headings = [...markdown.matchAll(/^## ([^\r\n]+)[\r\n]/gm)]
  for (const [offset, match] of headings.entries()) {
    const heading = match[1]?.trim()
    if (!heading) continue
    const text = markdown.slice(match.index + match[0].length, headings[offset + 1]?.index).trim()
    sections.set(heading, [...sections.get(heading) ?? [], text])
  }
  return sections
}

/** Owns the library snapshot, paper revisions, researcher decisions and durable job queue. */
export class ResearchWorkspace extends TypertRemoteService {
  static inject = ['storageDomain', 'agents', 'sessions', 'sessionPersistence', 'llm', 'typert']

  static Config: Schema<Config> = Schema.object({
    requestTimeoutMs: Schema.natural().min(1).max(2_147_483_647).default(30_000),
    maxPdfBytes: Schema.natural().min(1).default(33_554_432),
    maxPdfPages: Schema.natural().min(1).default(250),
    maxExtractedChars: Schema.natural().min(1).default(600_000),
    maxListEntries: Schema.natural().min(1).default(2000),
    maxBatchPapers: Schema.natural().min(1).default(50),
    maxResearchPapers: Schema.natural().min(1).default(12),
    maxRelatedWorkResults: Schema.natural().min(1).max(20).default(8),
    maxRelatedWorkSearches: Schema.natural().min(1).max(30).default(6),
    timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(120_000),
    maxOutputTokens: Schema.natural().min(1).default(4096),
    maxResponseBytes: Schema.natural().min(1).default(128_000),
    maxInputBytes: Schema.natural().min(1024).default(196_608),
  })

  private domain!: Domain<typeof researchStore>
  private readonly zotero: ZoteroSource
  private readonly lifetime = new AbortController()
  private readonly reads = new Map<PaperId, Promise<PaperContent | undefined>>()
  private readonly paperInitializations = new Map<PaperId, Promise<void>>()
  private syncing: Promise<LibraryView> | undefined
  private worker: Promise<void> | undefined

  /** @param ctx - Host context. @param config - validated deployment limits. */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'researchWorkspace')
    this.zotero = new ZoteroSource(config)
  }

  /** Open durable records and mark work interrupted by a previous Host exit. */
  protected async [Service.init](): Promise<void> {
    this.domain = await this.ctx.storageDomain.open(researchStore)
    this.ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled([...this.reads.values(), ...this.paperInitializations.values(), this.syncing, this.worker])
      await this.domain.close()
    }, 'research-workspace: drain and close')
    const jobs = this.domain.table('jobs')
    for (const [id, job] of jobs.entries()) {
      if (job.status !== 'running' && job.status !== 'queued' && job.status !== 'paused') continue
      const items = job.items.map(item => item.status === 'running' ? { ...item, status: 'queued' as const } : item)
      const status = job.status === 'paused' ? 'paused' : 'interrupted'
      await jobs.put(id, { ...job, status, items })
    }
  }

  /**
   * Enumerate available local Zotero collections.
   * @param signal - Client cancellation.
   * @returns collections in the current Zotero library.
   */
  @Remote
  async collections(signal: AbortSignal): Promise<ZoteroCollection[]> {
    this.owner()
    return this.zotero.collections(AbortSignal.any([signal, this.lifetime.signal]))
  }

  /**
   * Read the last synchronized collection and its reading status.
   * @returns the library snapshot with current reading indicators.
   */
  @Remote
  library(): LibraryView {
    this.owner()
    const current = this.domain.global.get()
    return {
      collection: current.collection, papers: current.papers.map(paper => this.libraryPaper(paper)),
      lastReading: this.domain.table('reading').get('last'),
    }
  }

  /**
   * Replace the selected collection snapshot after a complete, read-only sync.
   * @param collectionId - collection to synchronize, including descendants.
   * @returns committed library contents.
   */
  @Remote
  async sync(collectionId: CollectionId): Promise<LibraryView> {
    this.owner()
    if (this.syncing) throw new ResearchError('RESEARCH_CONFLICT', 'A Zotero sync is already in progress.')
    const refresh = this.syncCollection(collectionId)
    this.syncing = refresh
    try {
      return await refresh
    } finally {
      this.syncing = undefined
    }
  }

  /**
   * Open a paper, resolving its current PDF and retaining earlier extracted versions.
   * @param paperId - Zotero item key in a synchronized collection.
   * @returns the reading state and a source error when metadata alone is available.
   */
  @Remote
  async read(paperId: PaperId): Promise<PaperReading> {
    this.owner()
    const paper = this.requirePaper(paperId)
    let content: PaperContent | undefined
    let sourceErrorCode: string | undefined
    try {
      content = await this.loadContent(paperId)
    } catch (error) {
      if (!(error instanceof ResearchError)) throw error
      sourceErrorCode = error.code
      if (this.mayUseCachedSource(error)) content = this.cachedContent(paperId)
    }
    return this.reading(paper, content, sourceErrorCode)
  }

  /**
   * Get extracted text for an exact version, including versions replaced in Zotero.
   * @param paperId - paper identity.
   * @param versionId - digest of the source document.
   * @returns the retained page text.
   */
  @Remote
  source(paperId: PaperId, versionId: ContentVersionId): PaperContent {
    this.owner()
    return this.requireContent(paperId, versionId)
  }

  /**
   * Read original PDF bytes when Zotero still serves the referenced version.
   * @param ref - paper and exact digest of the original.
   * @param signal - Client cancellation.
   * @returns the original bytes.
   */
  @Remote
  async pdf(ref: { paperId: PaperId; versionId: ContentVersionId }, signal: AbortSignal): Promise<{ data: Uint8Array }> {
    this.owner()
    this.requireContent(ref.paperId, ref.versionId)
    const value = await this.zotero.attachment(ref.paperId, AbortSignal.any([signal, this.lifetime.signal]))
    if (value?.versionId !== ref.versionId) {
      throw new ResearchError('RESEARCH_PDF_UNAVAILABLE', 'Zotero no longer serves this PDF version. The extracted text is still available.')
    }
    return { data: value.pdf }
  }

  /**
   * Set the person's reading marker for this item.
   * @param paperId - item to mark.
   * @param read - whether the researcher marked it as read.
   * @returns the updated list row.
   */
  @Remote
  async markRead(paperId: PaperId, read: boolean): Promise<LibraryPaper> {
    this.owner()
    const paper = this.requirePaper(paperId)
    await this.ensurePaper(paper)
    await this.domain.table('papers').update(key(paperId), state => ({ ...state, read }))
    return this.libraryPaper(paper)
  }

  /**
   * Store the last viewed physical page to resume across Host restarts.
   * @param input - paper and one-based page.
   */
  @Remote
  async position(input: ReadingPosition): Promise<void> {
    this.owner()
    this.requirePaper(input.paperId)
    if (!Number.isSafeInteger(input.page) || input.page < 1) {
      throw new ResearchError('RESEARCH_INVALID_REQUEST', 'A reading position must name a positive integer page.')
    }
    await this.domain.table('reading').put('last', input)
  }

  /**
   * Save a personal paper note and any checked original passage.
   * @param input - paper, note and optional exact excerpt.
   * @returns the committed reading state.
   */
  @Remote
  async savePaperNote(input: { paperId: PaperId; text: string; evidence?: EvidenceRef; highlight?: boolean }): Promise<PaperReading> {
    this.owner()
    const paper = this.requirePaper(input.paperId)
    if (input.evidence && input.evidence.paperId !== input.paperId) {
      throw new ResearchError('RESEARCH_INVALID_EVIDENCE', 'The passage belongs to a different paper.')
    }
    if (input.highlight && !input.evidence) {
      throw new ResearchError('RESEARCH_INVALID_EVIDENCE', 'Select a source passage to highlight.')
    }
    const note = this.makeNote(input.text, input.evidence)
    await this.ensurePaper(paper)
    await this.domain.table('papers').update(key(paper.id), state => ({
      ...state, notes: [...state.notes, { ...note, kind: input.highlight ? 'highlight' : 'note' }],
    }))
    return this.reading(paper, this.cachedContent(paper.id))
  }

  /**
   * List saved research topics and any evidence that needs review.
   * @returns saved topics, most recently modified first.
   */
  @Remote
  topics(): ResearchTopic[] {
    this.owner()
    return Array.from(this.domain.table('topics').entries(), ([, topic]) => this.reviewTopic(topic))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * Start a research topic with a question.
   * @param question - the question shown on the topic page.
   * @returns the saved topic.
   */
  @Remote
  async createTopic(question: string): Promise<ResearchTopic> {
    this.owner()
    const topic: ResearchTopic = {
      id: brandString<TopicId>(randomUUID()), question: requiredText(question, 1000),
      notes: [], versions: [], updatedAt: new Date().toISOString(),
    }
    await this.domain.table('topics').put(topic.id, topic)
    return topic
  }

  /**
   * Save one researcher judgment with an optional excerpt.
   * @param input - topic, observation and source.
   * @returns the updated topic.
   */
  @Remote
  async addNote(input: { topicId: TopicId; text: string; evidence?: EvidenceRef }): Promise<ResearchTopic> {
    this.owner()
    this.requireTopic(input.topicId)
    const note = this.makeNote(input.text, input.evidence)
    const topic = await this.domain.table('topics').update(input.topicId, value =>
      ({ ...value, notes: [...value.notes, note], updatedAt: new Date().toISOString() }))
    return this.reviewTopic(topic)
  }

  /**
   * Edit a researcher judgment while retaining its source.
   * @param input - topic, note and revised wording.
   * @returns the updated topic.
   */
  @Remote
  async editNote(input: { topicId: TopicId; noteId: NoteId; text: string }): Promise<ResearchTopic> {
    this.owner()
    this.requireTopic(input.topicId)
    const updatedText = requiredText(input.text, 4000)
    const topic = await this.domain.table('topics').update(input.topicId, (value) => {
      if (!value.notes.some(note => note.id === input.noteId)) {
        throw new ResearchError('RESEARCH_NOT_FOUND', 'This note is no longer available.')
      }
      const notes = value.notes.map(note => note.id === input.noteId ? { ...note, text: updatedText } : note)
      return { ...value, notes, updatedAt: new Date().toISOString() }
    })
    return this.reviewTopic(topic)
  }

  /**
   * Search public material for a user-entered query and save labeled results to the topic.
   * @param input - topic and the text to send to the configured DSH search provider.
   * @param signal - cancellation for the lookup.
   * @returns the topic with the recorded search.
   */
  @Remote
  async searchRelated(input: { topicId: TopicId; query: string }, signal: AbortSignal): Promise<ResearchTopic> {
    this.owner()
    this.requireTopic(input.topicId)
    const web = this.ctx.get('web')
    if (!web) throw new ResearchError('RESEARCH_WEB_UNAVAILABLE', 'Configure a DSH web search provider.')
    const query = requiredText(input.query, 500)
    const active = AbortSignal.any([signal, this.lifetime.signal])
    const result = await searchRelatedWork(web, query, this.config.maxRelatedWorkResults, active)
    active.throwIfAborted()
    const topic = await this.domain.table('topics').update(input.topicId, value => ({
      ...value, relatedWork: [...value.relatedWork ?? [], result].slice(-this.config.maxRelatedWorkSearches),
      updatedAt: new Date().toISOString(),
    }))
    return this.reviewTopic(topic)
  }

  /**
   * Add a researcher-proposed candidate for experiment design.
   * @param input - topic, hypothesis, optional paper selection, and current version.
   * @returns the topic with a new version including the candidate.
   */
  @Remote
  async saveIdea(input: {
    topicId: TopicId
    title: string
    hypothesis: string
    paperIds: PaperId[]
    expectedVersion: number
  }): Promise<ResearchTopic> {
    this.owner()
    const current = this.requireTopic(input.topicId)
    this.assertVersion(current, input.expectedVersion)
    const previous = current.versions.at(-1)
    const sourceIds = [...new Set([...(previous?.paperIds ?? []), ...input.paperIds])]
    if (sourceIds.length) await this.capturePapers(sourceIds, this.config.maxResearchPapers)
    const idea = {
      title: requiredText(input.title, 240), hypothesis: requiredText(input.hypothesis, 2000),
      reasoning: '', evidence: [], uncertainty: '', origin: 'researcher' as const,
    }
    const topic = await this.domain.table('topics').update(input.topicId, (value) => {
      this.assertVersion(value, input.expectedVersion)
      const latest = value.versions.at(-1)
      const createdAt = new Date().toISOString()
      const record = {
        comparison: latest?.comparison ?? [], proposal: latest?.proposal ?? '',
        proposalEvidence: latest?.proposalEvidence ?? [], openQuestions: latest?.openQuestions ?? [],
        proposalSections: latest?.proposalSections, selectedIdea: latest?.selectedIdea,
        draftEvidence: latest?.draftEvidence, sources: latest?.sources,
        relatedWork: latest?.relatedWork, notes: latest?.notes ?? value.notes,
        version: latestVersion(value) + 1, createdAt, kind: 'edited' as const,
        ideas: [...latest?.ideas ?? [], idea], paperIds: sourceIds,
      }
      return { ...value, versions: [...value.versions, record], updatedAt: createdAt }
    })
    return this.reviewTopic(topic)
  }

  /**
   * Save a manual revision without altering the earlier proposal.
   * @param input - topic, revised proposal and the version the editor opened.
   * @returns the updated topic.
   */
  @Remote
  async revise(input: { topicId: TopicId; proposal: string; expectedVersion: number }): Promise<ResearchTopic> {
    this.owner()
    this.requireTopic(input.topicId)
    const proposal = requiredText(input.proposal, 64_000)
    const topic = await this.domain.table('topics').update(input.topicId, (value) => {
      const previous = value.versions.at(-1)
      this.assertVersion(value, input.expectedVersion)
      if (!previous?.proposal) throw new ResearchError('RESEARCH_NOT_FOUND', 'Draft an experiment proposal before revising it.')
      const { jobId: _jobId, ...record } = previous
      const createdAt = new Date().toISOString()
      const sections = markdownSections(proposal)
      // A source binding remains valid for an unchanged section.
      const proposalSections = previous.proposalSections?.filter((section) => {
        const copies = sections.get(section.heading)
        return copies?.length === 1 && copies[0] === section.text.trim()
      })
      return {
        ...value,
        versions: [...value.versions, {
          ...record, ...revisedEvidence(previous, proposalSections), version: previous.version + 1, proposal, proposalSections, createdAt, kind: 'edited',
        }],
        updatedAt: createdAt,
      }
    })
    return this.reviewTopic(topic)
  }

  /**
   * Queue single or batch summaries using the model of an explicit live Session.
   * @param input - selected papers, model session and optional regeneration request.
   * @returns the committed job that can be reopened.
   */
  @Remote
  async summarize(input: SummaryRequest): Promise<ResearchJob> {
    this.owner()
    const papers = await this.capturePapers(input.paperIds, this.config.maxBatchPapers)
    await this.admitSession(input.sessionId)
    return this.enqueue({
      id: brandString<ResearchJobId>(randomUUID()), kind: 'summary', status: 'queued',
      sessionId: input.sessionId, createdAt: new Date().toISOString(), paperIds: papers.map(paper => paper.id),
      force: input.force, items: papers.map(paper => ({ paperId: paper.id, title: paper.title, status: 'queued' })),
    })
  }

  /**
   * Queue literature comparison and candidate ideas, or deepen a saved idea into a plan.
   * @param input - topic, selected papers or current draft, and model session.
   * @returns A job with fixed input versions, paused for review when a current PDF is unavailable.
   */
  @Remote
  async draft(input: DraftRequest): Promise<ResearchJob> {
    this.owner()
    const topic = this.requireTopic(input.topicId)
    this.assertVersion(topic, input.expectedVersion)
    const previous = topic.versions.at(-1)
    const selectedIdea = input.ideaIndex === undefined ? undefined : previous?.ideas[input.ideaIndex]
    if (input.ideaIndex !== undefined && !selectedIdea) {
      throw new ResearchError('RESEARCH_INVALID_REQUEST', 'Choose a candidate from the current comparison.')
    }
    const ids = input.ideaIndex !== undefined && previous ? previous.paperIds : input.paperIds
    const papers = ids.length === 0 && selectedIdea?.origin === 'researcher'
      ? []
      : await this.capturePapers(ids, this.config.maxResearchPapers)
    await this.admitSession(input.sessionId)
    const sources = await this.draftSources(papers)
    this.assertVersion(this.requireTopic(input.topicId), input.expectedVersion)
    return this.enqueue({
      id: brandString<ResearchJobId>(randomUUID()), kind: 'research', sources,
      status: sources.every(source => source.kind === 'current') ? 'queued' : 'paused',
      sessionId: input.sessionId, topicId: topic.id, createdAt: new Date().toISOString(), paperIds: papers.map(paper => paper.id),
      inputNotes: topic.notes, expectedVersion: input.expectedVersion, ideaIndex: input.ideaIndex,
      inputRelatedWork: topic.relatedWork,
      items: [{ title: topic.question, status: 'queued' }],
    })
  }

  /**
   * Read a job status, including per-paper results.
   * @param jobId - durable operation id.
   * @returns the current job state.
   */
  @Remote
  job(jobId: ResearchJobId): ResearchJob {
    this.owner()
    return publicJob(this.requireJob(jobId))
  }

  /**
   * List recent research operations for recovery or review.
   * @returns All active and resumable jobs plus the latest 40 completed operations, newest first.
   */
  @Remote
  jobs(): ResearchJob[] {
    this.owner()
    let completed = 0
    return Array.from(this.domain.table('jobs').entries(), ([, job]) => publicJob(job))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .filter(job => job.status !== 'completed' || ++completed <= 40)
  }

  /**
   * Pause before the next item begins. The current item may settle.
   * @param jobId - job to pause.
   * @returns the committed status.
   */
  @Remote
  async pause(jobId: ResearchJobId): Promise<ResearchJob> {
    this.owner()
    this.requireJob(jobId)
    const job = await this.domain.table('jobs').update(jobId, (value) => {
      if (value.status !== 'running' && value.status !== 'queued') return value
      return { ...value, status: 'paused' }
    })
    return publicJob(job)
  }

  /**
   * Continue paused or interrupted work with the selected Session.
   * @param jobId - job to continue.
   * @param sessionId - live Session supplying the model.
   * @returns the committed queued status.
   */
  @Remote
  async resume(jobId: ResearchJobId, sessionId: SessionId): Promise<ResearchJob> {
    this.owner()
    return this.restart(jobId, sessionId, false)
  }

  /**
   * Requeue failed items, retaining successful summaries and skips.
   * @param jobId - failed job.
   * @param sessionId - live Session supplying the model.
   * @returns the committed queued status.
   */
  @Remote
  async retry(jobId: ResearchJobId, sessionId: SessionId): Promise<ResearchJob> {
    this.owner()
    return this.restart(jobId, sessionId, true)
  }

  private owner(): void {
    this.lifetime.signal.throwIfAborted()
    if (principalOf(this.ctx.invocation) !== undefined) {
      throw new RemoteError('researchWorkspace/owner-only', 'Only the Host owner may access the Zotero research workspace.', {})
    }
  }

  private async syncCollection(collectionId: CollectionId): Promise<LibraryView> {
    const signal = this.lifetime.signal
    const collection = (await this.zotero.collections(signal)).find(value => value.id === collectionId)
    if (!collection) throw new ResearchError('RESEARCH_ZOTERO_NOT_FOUND', 'Choose an available Zotero collection.')
    const papers = await this.zotero.papers(collectionId, signal)
    signal.throwIfAborted()
    await this.domain.global.set({ collection, papers })
    return this.library()
  }

  private libraryPaper(paper: Paper): LibraryPaper {
    const state = this.domain.table('papers').get(key(paper.id))
    const last = state?.summaries.at(-1)
    const summary = last && { id: last.id, coverage: last.coverage, tldr: last.tldr, versionId: last.versionId }
    return { ...paper, summary, read: state?.read, noteCount: state?.notes.length, currentVersionId: state?.currentVersionId }
  }

  private reviewTopic(topic: StoredTopic): ResearchTopic {
    const view = publicTopic(topic)
    const revision = view.versions.at(-1)
    if (!revision) return view
    const changedNotes = topic.notes.filter(note => !revision.notes?.some(saved => saved.id === note.id && saved.text === note.text))
    const refs = [
      ...revision.comparison.flatMap(row => row.evidence),
      ...revision.ideas.flatMap(idea => idea.evidence),
      ...revision.proposalEvidence,
    ]
    const changedSources = new Set<PaperId>()
    const hasChangedSource = (ref: EvidenceRef): boolean => {
      const current = this.domain.table('papers').get(key(ref.paperId))?.currentVersionId
      return current !== undefined && current !== ref.versionId
    }
    for (const ref of refs) if (hasChangedSource(ref)) changedSources.add(ref.paperId)
    const changedIds = new Set(changedNotes.map(note => note.id))
    const sections = revision.proposalSections?.map(section => ({
      heading: section.heading,
      noteIds: section.noteIds.filter(id => changedIds.has(id)),
      paperIds: [...new Set(section.evidence.filter(hasChangedSource).map(ref => ref.paperId))],
    })).filter(section => section.noteIds.length || section.paperIds.length)
    return { ...view, review: { changedNotes: [...changedIds], changedSources: [...changedSources], sections } }
  }

  private reading(paper: Paper, content?: PaperContent, sourceErrorCode?: string): PaperReading {
    const state = this.domain.table('papers').get(key(paper.id))
    return {
      paper: this.libraryPaper(paper), content,
      summaries: state?.summaries.map(publicSummary) ?? [], notes: state?.notes ?? [], sourceErrorCode,
    }
  }

  private requirePaper(id: PaperId): Paper {
    const paper = this.domain.global.get().papers.find(paper => paper.id === id)
      ?? this.domain.table('papers').get(key(id))?.paper
    if (!paper) throw new ResearchError('RESEARCH_NOT_FOUND', 'Sync the collection containing this paper.')
    return paper
  }

  private requireContent(paperId: PaperId, versionId: ContentVersionId): PaperContent {
    const record = this.domain.table('contents').get(key(paperId, versionId))
    if (!record) throw new ResearchError('RESEARCH_NOT_FOUND', 'This parsed content version is unavailable.')
    return record
  }

  private requireTopic(id: TopicId) {
    const topic = this.domain.table('topics').get(id)
    if (!topic) throw new ResearchError('RESEARCH_NOT_FOUND', 'This research topic is unavailable.')
    return topic
  }

  private requireJob(id: ResearchJobId): StoredJob {
    const job = this.domain.table('jobs').get(id)
    if (!job) throw new ResearchError('RESEARCH_NOT_FOUND', 'This research job is unavailable.')
    return job
  }

  private assertVersion(topic: ResearchTopic, version: number | undefined): void {
    if (latestVersion(topic) !== version) {
      throw new ResearchError('RESEARCH_CONFLICT', 'The topic has a newer version. Reopen it to continue.')
    }
  }

  private session(sessionId: SessionId): Agent {
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) throw new ResearchError('RESEARCH_SESSION_UNAVAILABLE', 'Open a DSH conversation with a configured model.')
    return agent
  }

  private async admitSession(sessionId: SessionId): Promise<void> {
    if (this.ctx.agents.get(sessionId) === undefined) {
      await this.ctx.typert.lookups.get('agent')?.resolve(sessionId)
    }
    if (this.session(sessionId).model.current() === undefined) {
      throw new ResearchError('RESEARCH_SESSION_UNAVAILABLE', 'Select a model in the conversation before starting research.')
    }
  }

  private makeNote(text: string, evidence?: EvidenceRef): ResearchNote {
    if (evidence) {
      const content = this.requireContent(evidence.paperId, evidence.versionId)
      const page = content.pages.find(page => page.page === evidence.page)
      if (!evidence.quote.trim() || !page?.text.includes(evidence.quote)) {
        throw new ResearchError('RESEARCH_INVALID_EVIDENCE', 'Select a verbatim passage in the indicated source.')
      }
    }
    return { id: brandString<NoteId>(randomUUID()), text: requiredText(text, 4000), evidence, createdAt: new Date().toISOString() }
  }

  private async ensurePaper(paper: Paper): Promise<void> {
    const id = key(paper.id)
    const table = this.domain.table('papers')
    const initializing = this.paperInitializations.get(paper.id)
    if (initializing) return initializing
    if (table.get(id)) return
    const write = table.put(id, { paper, notes: [], summaries: [] })
    this.paperInitializations.set(paper.id, write)
    try {
      await write
    } finally {
      this.paperInitializations.delete(paper.id)
    }
  }

  private async capturePapers(ids: PaperId[], limit: number): Promise<Paper[]> {
    const uniqueIds = [...new Set(ids)]
    if (!uniqueIds.length || uniqueIds.length > limit) {
      throw new ResearchError('RESEARCH_INVALID_REQUEST', `Choose between 1 and ${limit} papers.`)
    }
    const papers = uniqueIds.map(id => this.requirePaper(id))
    for (const paper of papers) await this.ensurePaper(paper)
    return papers
  }

  private async loadContent(paperId: PaperId): Promise<PaperContent | undefined> {
    const active = this.reads.get(paperId)
    if (active) return active
    const load = this.obtainContent(paperId)
    this.reads.set(paperId, load)
    try {
      return await load
    } finally {
      this.reads.delete(paperId)
    }
  }

  private async obtainContent(paperId: PaperId): Promise<PaperContent | undefined> {
    const attachment = await this.zotero.attachment(paperId, this.lifetime.signal)
    if (!attachment) return undefined
    const id = key(paperId, attachment.versionId)
    const versions = this.domain.table('contents')
    const existing = versions.get(id)
    const content = existing ?? await this.zotero.extract(paperId, attachment, this.lifetime.signal)
    await this.ensurePaper(this.requirePaper(paperId))
    if (!existing) await versions.put(id, content)
    const papers = this.domain.table('papers')
    if (papers.get(key(paperId))?.currentVersionId !== content.versionId) {
      await papers.update(key(paperId), state => ({ ...state, currentVersionId: content.versionId }))
    }
    return content
  }

  private cachedContent(paperId: PaperId): PaperContent | undefined {
    const versionId = this.domain.table('papers').get(key(paperId))?.currentVersionId
    return versionId === undefined ? undefined : this.domain.table('contents').get(key(paperId, versionId))
  }

  private mayUseCachedSource(error: ResearchError): boolean {
    return error.code === 'RESEARCH_ZOTERO_UNAVAILABLE' || error.code === 'RESEARCH_PDF_UNAVAILABLE'
      || error.code === 'RESEARCH_PDF_INVALID' || error.code === 'RESEARCH_SOURCE_LIMIT'
  }

  private async generationSource(paperId: PaperId): Promise<PaperContent | undefined> {
    try {
      return await this.loadContent(paperId)
    } catch (error) {
      if (error instanceof ResearchError && this.mayUseCachedSource(error)) return this.cachedContent(paperId)
      throw error
    }
  }

  private async draftSources(papers: Paper[]): Promise<ResearchSource[]> {
    const sources: ResearchSource[] = []
    for (const { id: paperId, title } of papers) {
      let content: PaperContent | undefined
      let cached = false
      try {
        content = await this.loadContent(paperId)
      } catch (error) {
        if (!(error instanceof ResearchError) || !this.mayUseCachedSource(error)) throw error
        if (error.code === 'RESEARCH_ZOTERO_UNAVAILABLE') {
          content = this.cachedContent(paperId)
          cached = true
        }
      }
      sources.push(content?.pages.some(page => page.text.trim())
        ? { paperId, title, kind: cached ? 'cached' : 'current', versionId: content.versionId }
        : { paperId, title, kind: 'missing' })
    }
    return sources
  }

  private async enqueue(job: StoredJob): Promise<ResearchJob> {
    await this.domain.table('jobs').put(job.id, job)
    this.kick()
    return publicJob(job)
  }

  private async restart(jobId: ResearchJobId, sessionId: SessionId, retryFailed: boolean): Promise<ResearchJob> {
    this.requireJob(jobId)
    await this.admitSession(sessionId)
    const job = await this.domain.table('jobs').update(jobId, (value) => {
      const canRestart = retryFailed ? value.status === 'failed' : value.status === 'paused' || value.status === 'interrupted'
      if (!canRestart) throw new ResearchError('RESEARCH_CONFLICT', 'Refresh the job before continuing.')
      const items = value.items.map(item => retryFailed && item.status === 'failed'
        ? { ...item, status: 'queued' as const, errorCode: undefined } : item)
      return { ...value, sessionId, items, status: 'queued' }
    })
    this.kick()
    return publicJob(job)
  }

  private kick(): void {
    if (this.worker || this.lifetime.signal.aborted) return
    const worker = this.drain()
    this.worker = worker
    void worker.then(() => {
      this.worker = undefined
      if (this.nextJob()) this.kick()
    }, (error: unknown) => {
      this.worker = undefined
      this.ctx.logger.error('research-workspace: the job queue stopped; pending work remains on disk', error)
    })
  }

  private nextJob(): StoredJob | undefined {
    if (this.lifetime.signal.aborted) return undefined
    return Array.from(this.domain.table('jobs').entries(), ([, job]) => job)
      .filter(job => job.status === 'queued' || job.status === 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
  }

  private async drain(): Promise<void> {
    const jobs = this.domain.table('jobs')
    for (let job = this.nextJob(); job; job = this.nextJob()) {
      const index = job.items.findIndex(item => item.status === 'queued' || item.status === 'running')
      const claimed = await jobs.update(job.id, (value) => {
        if (value.status === 'paused') return value
        if (index < 0) {
          return { ...value, status: value.items.some(item => item.status === 'failed') ? 'failed' : 'completed' }
        }
        const items = value.items.map((item, i) => i === index ? { ...item, status: 'running' as const } : item)
        return { ...value, status: 'running', items }
      })
      if (index < 0 || claimed.status !== 'running') continue
      const signal = this.lifetime.signal
      let status: 'completed' | 'skipped' | 'failed' = 'completed'
      let errorCode: string | undefined
      try {
        signal.throwIfAborted()
        if (claimed.kind === 'summary') {
          const paperId = claimed.items[index]?.paperId
          if (paperId === undefined) throw new Error('Summary job item has no paper identity.')
          status = await this.generateSummary(claimed, paperId)
        } else {
          const sources = claimed.sources ?? await this.draftSources(claimed.paperIds.map(id => this.requirePaper(id)))
          if (!claimed.sources && sources.some(source => source.kind !== 'current')) {
            await jobs.update(claimed.id, value => ({ ...value, sources, status: 'paused',
              items: value.items.map(item => ({ ...item, status: 'queued' as const })) }))
            continue
          }
          await this.generateDraft(claimed, sources)
        }
      } catch (error) {
        if (signal.aborted) return
        status = 'failed'
        errorCode = error instanceof ResearchError ? error.code : 'RESEARCH_GENERATION_FAILED'
        if (!(error instanceof ResearchError)) this.ctx.logger.warn('research-workspace: generation failed', error)
      }
      await jobs.update(claimed.id, (value) => {
        const items = value.items.map((item, i) => i === index ? { ...item, status, errorCode } : item)
        if (items.some(item => item.status === 'queued' || item.status === 'running')) return { ...value, items }
        return { ...value, items, status: items.some(item => item.status === 'failed') ? 'failed' : 'completed' }
      })
    }
  }

  private async generateSummary(job: StoredJob, paperId: PaperId): Promise<'completed' | 'skipped'> {
    const paper = this.requirePaper(paperId)
    const states = this.domain.table('papers')
    const id = key(paperId)
    const old = states.get(id)?.summaries ?? []
    if (old.some(summary => summary.jobId === job.id)) return 'completed'
    const content = await this.generationSource(paperId)
    const fulltextVersion = content?.pages.some(page => page.text.trim()) ? content.versionId : undefined
    const sourceFingerprint = fulltextVersion ?? key(paper.title, paper.abstract)
    if (!job.force && old.at(-1)?.sourceFingerprint === sourceFingerprint) return 'skipped'
    const complete = createResearchCompleter(this.ctx, this.session(job.sessionId), this.config)
    const draft = await summarize(paper, content, complete, this.lifetime.signal)
    this.lifetime.signal.throwIfAborted()
    await states.update(id, state => ({
      ...state,
      summaries: [...state.summaries, {
        ...draft, paperId, id: brandString<SummaryId>(randomUUID()), jobId: job.id,
        versionId: draft.coverage === 'abstract' ? undefined : fulltextVersion,
        sourceFingerprint, createdAt: new Date().toISOString(),
      }],
    }))
    return 'completed'
  }

  private async generateDraft(job: StoredJob, sources: ResearchSource[]): Promise<void> {
    if (!job.topicId) throw new Error('Research job has no topic identity.')
    const topic = this.requireTopic(job.topicId)
    if (topic.versions.some(version => version.jobId === job.id)) return
    this.assertVersion(topic, job.expectedVersion)
    const previous = topic.versions.at(-1)
    const idea = job.ideaIndex === undefined ? undefined : previous?.ideas[job.ideaIndex]
    const papers = job.paperIds.map(id => this.requirePaper(id))
    const contents = sources.flatMap(source => source.versionId && (source.kind === 'current' || source.kind === 'cached')
      ? [this.requireContent(source.paperId, source.versionId)] : [])
    const notes = job.inputNotes ?? []
    const complete = createResearchCompleter(this.ctx, this.session(job.sessionId), this.config)
    const relatedWork = job.inputRelatedWork
    const draft = await draftResearch(
      { question: topic.question, papers, contents, sources, notes, idea, relatedWork }, complete, this.lifetime.signal,
    )
    this.lifetime.signal.throwIfAborted()
    await this.domain.table('topics').update(topic.id, (value) => {
      this.assertVersion(value, job.expectedVersion)
      const createdAt = new Date().toISOString()
      const record = {
        ...draft,
        comparison: idea && previous ? previous.comparison
          : draft.comparison.map(row => ({ ...row, title: papers.find(paper => paper.id === row.paperId)?.title })),
        ideas: idea && previous ? previous.ideas : draft.ideas,
        version: latestVersion(value) + 1, createdAt, kind: 'generated' as const, jobId: job.id,
        paperIds: job.paperIds, selectedIdea: idea, notes, relatedWork,
      }
      return { ...value, versions: [...value.versions, record], updatedAt: createdAt }
    })
  }
}

export default ResearchWorkspace
