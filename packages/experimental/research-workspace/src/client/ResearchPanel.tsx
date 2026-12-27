/** Compose the literature library, paper reader, topics, and one shared generation queue. */

import { type ComponentProps, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ItemButton } from './ItemButton.tsx'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  EvidenceRef, LibraryPaper, LibraryView as LibrarySnapshot, ReadingPosition, ResearchJob, ResearchJobId, ResearchTopic,
} from '../types.ts'
import { LibraryView } from './LibraryView.tsx'
import { downloadProposal } from './proposal-export.ts'
import { PaperReader } from './PaperReader.tsx'
import { TopicView } from './TopicView.tsx'
import { NS, type ResearchKey, type ResearchT } from './locales.ts'
import type { ResearchSection, createResearchNavigation } from './navigation.ts'
import type { ResearchActions } from './view-types.ts'
import css from './ResearchPanel.module.css'

interface PanelInjected { api: ResearchActions }
type PanelProps = PropsRuntime<'main'> & PropsLocale<typeof NS> & InjectFace<PanelInjected>
  & PropsStore<ReturnType<typeof createResearchNavigation>>
interface WorkspaceSnapshot {
  library: LibrarySnapshot
  topics: ResearchTopic[]
  jobs: ResearchJob[]
}

const pollIntervalMs = 1200

function active(job: ResearchJob): boolean {
  return job.status === 'queued' || job.status === 'running'
}

function failureKey(code: string | undefined): ResearchKey | undefined {
  switch (code) {
    case 'RESEARCH_SESSION_UNAVAILABLE': return 'failure.model'
    case 'RESEARCH_INVALID_REQUEST': return 'failure.request'
    case 'RESEARCH_INVALID_EVIDENCE': return 'failure.evidence'
    case 'RESEARCH_GENERATION_FAILED': return 'failure.generation'
    case 'RESEARCH_WEB_UNAVAILABLE': return 'failure.webUnavailable'
    case 'RESEARCH_WEB_SEARCH_FAILED': return 'failure.webSearch'
    case 'RESEARCH_SOURCE_LIMIT': return 'failure.sourceLimit'
    case 'RESEARCH_PDF_INVALID':
    case 'RESEARCH_PDF_UNAVAILABLE': return 'failure.source'
    default: return undefined
  }
}

function completions(jobs: readonly ResearchJob[]): string {
  return jobs.flatMap(job => job.items.map((item, index) => item.status === 'completed' ? `${job.id}/${index}` : ''))
    .filter(Boolean).sort().join('|')
}

/**
 * Fill the native main panel with the research views and their task feedback.
 * @param props - the registration-owned navigation and Host action face.
 * @returns the selected research view.
 */
export function ResearchPanel({ useStore, actions, api, t }: PanelProps): ReactNode {
  const section = useStore(value => value.section)
  const readerOrigin = useStore(value => value.readerOrigin)
  const reader = useStore(value => value.reader)
  const topicId = useStore(value => value.topicId)
  const paperIds = useStore(value => value.paperIds)
  const tabsId = useId()
  const scroller = useRef<HTMLDivElement>(null)
  const offsets = useRef<Record<ResearchSection, number>>({ library: 0, topic: 0, reader: 0 })
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>()
  const [attempt, setAttempt] = useState(0)
  const [reloadReader, setReloadReader] = useState(0)
  const [busy, setBusy] = useState(false)
  const [creatingTopic, setCreatingTopic] = useState(false)
  const [feedback, setFeedback] = useState<{ message: ResearchKey; error: boolean }>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [pollFailed, setPollFailed] = useState(false)
  const pendingJobs = snapshot?.jobs.some(job => active(job) || job.items.some(item => item.status === 'running')) === true
  const jobs = snapshot?.jobs ?? []
  const topic = snapshot?.topics.find(item => item.id === topicId) ?? snapshot?.topics[0]
  const selectedSection = section === 'reader' ? readerOrigin : section
  const resume = readerOrigin === 'library' ? reader ?? snapshot?.library.lastReading : snapshot?.library.lastReading

  useLayoutEffect(() => {
    if (scroller.current !== null) scroller.current.scrollTop = offsets.current[section]
  }, [section])

  useEffect(() => {
    let current = true
    void Promise.all([api.library(), api.topics(), api.jobs()]).then(([library, topics, jobs]) => {
      if (current) { setSnapshot({ library, topics, jobs }); setLoadFailed(false) }
    }).catch(() => { if (current) setLoadFailed(true) })
    return () => { current = false }
  }, [api, attempt])

  // One serial poll avoids racing a slow Host with its next status request.
  useEffect(() => {
    if (!pendingJobs || busy) return
    let current = true
    const hasExpired = (): boolean => !current
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const next = await api.jobs()
        if (hasExpired()) return
        setPollFailed(false)
        const didComplete = completions(next) !== completions(jobs)
        if (didComplete) {
          const [library, topics] = await Promise.all([api.library(), api.topics()])
          if (hasExpired()) return
          setSnapshot({ library, topics, jobs: next })
          setReloadReader(value => value + 1)
        } else {
          setSnapshot(previous => previous === undefined ? previous : { ...previous, jobs: next })
        }
        // The commit restarts the timer with the newest snapshot.
      } catch {
        if (hasExpired()) return
        setPollFailed(true)
        timer = setTimeout(() => { void poll() }, pollIntervalMs)
      }
    }
    timer = setTimeout(() => { void poll() }, pollIntervalMs)
    return () => { current = false; clearTimeout(timer) }
  }, [api, pendingJobs, busy, jobs])

  const perform = useCallback(async <T,>(
    work: () => Promise<T>,
    failure: ResearchKey = 'failure.action',
    success?: ResearchKey,
  ): Promise<T | undefined> => {
    setFeedback(undefined)
    setBusy(true)
    try {
      const result = await work()
      if (success !== undefined) setFeedback({ message: success, error: false })
      return result
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
      const stale = code === 'RESEARCH_CONFLICT' && failure === 'failure.stale'
      const fallback = failure === 'failure.stale' ? 'failure.action' : failure
      const detail = failureKey(code)
      setFeedback({ message: stale ? 'failure.stale' : detail ?? fallback, error: true })
      if (stale) setAttempt(value => value + 1)
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])
  const updatePaper = useCallback((paper: LibraryPaper) => {
    setSnapshot(previous => previous === undefined ? previous : {
      ...previous, library: { ...previous.library, papers: previous.library.papers.map(item => item.id === paper.id ? paper : item) },
    })
  }, [])
  const updateTopic = useCallback((updated: ResearchTopic) => {
    setSnapshot(previous => previous === undefined ? previous : {
      ...previous, topics: [updated, ...previous.topics.filter(item => item.id !== updated.id)],
    })
  }, [])
  const updateJob = useCallback((job: ResearchJob): void => {
    setSnapshot(previous => previous === undefined ? previous : {
      ...previous, jobs: [job, ...previous.jobs.filter(item => item.id !== job.id)],
    })
  }, [])
  const startJob = useCallback((start: () => Promise<ResearchJob>): void => {
    void perform(start).then((job) => {
      if (!job) return
      updateJob(job)
      setFeedback({ message: job.status === 'paused' ? 'jobs.review' : 'jobs.started', error: false })
    })
  }, [perform, updateJob])
  const rememberReading = useCallback((position: ReadingPosition): void => {
    setSnapshot(previous => previous === undefined ? previous : { ...previous, library: { ...previous.library, lastReading: position } })
    void api.position(position).catch(() => { setFeedback({ message: 'failure.position', error: true }) })
  }, [api])
  const rememberOffset = useCallback((): void => {
    offsets.current[section] = scroller.current?.scrollTop ?? 0
  }, [section])
  const openEvidence = useCallback((evidence: EvidenceRef): void => {
    rememberOffset()
    offsets.current.reader = 0
    actions.openPaper({ paperId: evidence.paperId, page: evidence.page, evidence }, 'topic')
  }, [rememberOffset, actions])
  const changeSection = useCallback((next: 'library' | 'topic'): void => {
    rememberOffset()
    actions.show(next)
    setFeedback(undefined)
    if (next === 'topic' && topic !== undefined && topicId === undefined) actions.selectTopic(topic.id)
    if (next === 'topic') void api.topics().then((topics) => {
      // A new draft or note can settle while this fetch is in flight.
      setSnapshot((previous) => {
        if (previous === undefined) return previous
        const refreshed = new Map(previous.topics.map(topic => [topic.id, topic]))
        for (const topic of topics) {
          const cached = refreshed.get(topic.id)
          if (cached === undefined || cached.updatedAt <= topic.updatedAt) refreshed.set(topic.id, topic)
        }
        return { ...previous, topics: [...refreshed.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) }
      })
    }).catch(() => { setFeedback({ message: 'failure.load', error: true }) })
  }, [rememberOffset, actions, topic, topicId, api])

  const retryLoading = useCallback(() => { setAttempt(value => value + 1) }, [])
  const changeJob = useCallback<NonNullable<ComponentProps<typeof JobActivity>['onChange']>>((jobId, kind) => {
    void perform(() => api[kind](jobId)).then((job) => { if (job !== undefined) updateJob(job) })
  }, [perform, api, updateJob])
  const openPaper = useCallback<NonNullable<ComponentProps<typeof LibraryView>['onOpen']>>((paperId) => {
    const position = { paperId, page: 1 }
    rememberOffset()
    offsets.current.reader = 0
    setFeedback(undefined)
    actions.openPaper(position, 'library')
    rememberReading(position)
  }, [rememberOffset, actions, rememberReading])
  const resumeReading = useCallback(() => {
    if (resume === undefined) return
    rememberOffset()
    actions.openPaper(resume, 'library')
  }, [resume, rememberOffset, actions])
  const loadCollections = useCallback(() => perform(api.collections, 'failure.collections'), [perform, api])
  const syncLibrary = useCallback<NonNullable<ComponentProps<typeof LibraryView>['onSync']>>(async (collectionId) => {
    const library = await perform(() => api.sync(collectionId), 'failure.collections', 'library.updated')
    if (library === undefined) return false
    setSnapshot(previous => previous === undefined ? previous : { ...previous, library })
    actions.selectPapers(paperIds.filter(id => library.papers.some(item => item.id === id)))
    return true
  }, [perform, api, actions, paperIds])
  const summarizeSelection = useCallback(() => { startJob(() => api.summarize(paperIds)) }, [startJob, api, paperIds])
  const startTopic = useCallback(() => { setCreatingTopic(true); changeSection('topic') }, [changeSection])
  const createTopic = useCallback<NonNullable<ComponentProps<typeof TopicView>['onCreate']>>(async (question) => {
    const updated = await perform(() => api.createTopic(question))
    if (updated === undefined) return false
    updateTopic(updated)
    actions.selectTopic(updated.id)
    setCreatingTopic(false)
    return true
  }, [perform, api, updateTopic, actions])
  const saveNote = useCallback<NonNullable<ComponentProps<typeof TopicView>['onNote']>>(async (note, noteId) => {
    if (topic === undefined) return false
    const updated = await perform(() => noteId === undefined ? api.addNote(topic.id, note) : api.editNote(topic.id, noteId, note))
    if (updated !== undefined) updateTopic(updated)
    return updated !== undefined
  }, [topic, perform, api, updateTopic])
  const comparePapers = useCallback<NonNullable<ComponentProps<typeof TopicView>['onCompare']>>((selected, version, index) => {
    if (topic !== undefined) startJob(() => api.draft(topic.id, selected, version, index))
  }, [topic, startJob, api])
  const reviseProposal = useCallback<NonNullable<ComponentProps<typeof TopicView>['onRevise']>>(async (text, version) => {
    if (topic === undefined) return false
    const updated = await perform(() => api.revise(topic.id, text, version), 'failure.stale', 'topic.proposalSaved')
    if (updated !== undefined) updateTopic(updated)
    return updated !== undefined
  }, [topic, perform, api, updateTopic])
  const searchRelated = useCallback<NonNullable<ComponentProps<typeof TopicView>['onSearch']>>(async (query) => {
    if (topic === undefined) return false
    const updated = await perform(() => api.searchRelated(topic.id, query))
    if (updated !== undefined) updateTopic(updated)
    return updated !== undefined
  }, [topic, perform, api, updateTopic])
  const saveIdea = useCallback<NonNullable<ComponentProps<typeof TopicView>['onIdea']>>(async (title, hypothesis, ids, version) => {
    if (topic === undefined) return false
    const updated = await perform(() => api.saveIdea(topic.id, title, hypothesis, ids, version), 'failure.stale')
    if (updated !== undefined) updateTopic(updated)
    return updated !== undefined
  }, [topic, perform, api, updateTopic])
  const copyProposal = useCallback<NonNullable<ComponentProps<typeof TopicView>['onCopy']>>((text) => { void perform(() => navigator.clipboard.writeText(text), 'failure.action', 'topic.copied') }, [perform])
  const exportProposal = useCallback<NonNullable<ComponentProps<typeof TopicView>['onDownload']>>((question, version, text) => {
    try {
      downloadProposal(question, version, text)
    } catch {
      setFeedback({ message: 'failure.action', error: true })
    }
  }, [])
  const changePage = useCallback<NonNullable<ComponentProps<typeof PaperReader>['onPage']>>((position) => {
    actions.setPage(position)
    if (readerOrigin === 'library' && position.evidence === undefined) rememberReading(position)
  }, [actions, readerOrigin, rememberReading])
  const selectUpdatedTopic = useCallback<NonNullable<ComponentProps<typeof PaperReader>['onTopic']>>((updated) => { updateTopic(updated); actions.selectTopic(updated.id) }, [updateTopic, actions])
  const returnFromReader = useCallback(() => { changeSection(readerOrigin) }, [changeSection, readerOrigin])
  const summarizePaper = useCallback<NonNullable<ComponentProps<typeof PaperReader>['onSummary']>>((force) => {
    if (reader) startJob(() => api.summarize([reader.paperId], force))
  }, [startJob, api, reader])
  return <main className={css.workspace}>
    <header className={css.workspaceHeader}>
      <p className={css.wordmark}>{t('nav.research')}</p>
      <SegmentedTabs items={[
        { value: 'library', label: t('nav.library'), id: tabsId + '-library', panelId: tabsId + (section === 'reader' && readerOrigin === 'library' ? '-reader' : '-library-panel') },
        { value: 'topic', label: t('nav.topics'), id: tabsId + '-topic', panelId: tabsId + (section === 'reader' && readerOrigin === 'topic' ? '-reader' : '-topic-panel') },
      ]} size="sm" value={selectedSection} label={t('nav.research')} onChange={changeSection} />
    </header>
    <div className={css.workspaceBody} ref={scroller}>
      {feedback !== undefined && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? css.error : css.notice}>
        {t(feedback.message)}
      </p>}
      {loadFailed && <div className={css.notice} role="alert">
        {t('failure.load')}
        <Button size="sm" onClick={retryLoading}>{t('common.retry')}</Button>
      </div>}
      {pollFailed && <p className={css.notice} role="status">{t('failure.load')}</p>}
      {snapshot === undefined ? !loadFailed && <div className={css.center} role="status" aria-label={t('common.loading')}>
        <StateDot state="ongoing" size={18} />
      </div> : <>
        {jobs.length > 0 && <JobActivity jobs={jobs} busy={busy} t={t} onChange={changeJob} />}
        <div role="tabpanel" id={tabsId + '-library-panel'} aria-labelledby={tabsId + '-library'} hidden={section !== 'library'}>
          <LibraryView key={snapshot.library.collection?.id ?? 'empty'} value={snapshot.library} selected={paperIds}
            lastPaper={snapshot.library.papers.find(paper => paper.id === resume?.paperId)}
            busy={busy}
            onSelect={actions.selectPapers}
            onOpen={openPaper}
            onResume={resumeReading}
            onCollections={loadCollections}
            onSync={syncLibrary}
            onSummary={summarizeSelection}
            onTopic={startTopic}
            t={t}
          />
        </div>
        <div role="tabpanel" id={tabsId + '-topic-panel'} aria-labelledby={tabsId + '-topic'} hidden={section !== 'topic'}>
          <TopicView topics={snapshot.topics} topic={topic} papers={snapshot.library.papers} selection={paperIds}
            creating={creatingTopic} busy={busy || jobs.some(job => job.topicId === topic?.id && active(job))}
            onCreateMode={setCreatingTopic} onSelect={actions.selectTopic}
            onCreate={createTopic}
            onNote={saveNote}
            onCompare={comparePapers}
            onRevise={reviseProposal}
            onSearch={searchRelated}
            onIdea={saveIdea}
            onCopy={copyProposal}
            onDownload={exportProposal}
            onEvidence={openEvidence}
            t={t}
          />
        </div>
        {reader !== undefined && <div role="tabpanel" id={tabsId + '-reader'} aria-labelledby={tabsId + '-' + readerOrigin} hidden={section !== 'reader'}>
          <PaperReader key={reader.paperId} location={reader} generationRevision={reloadReader} topics={snapshot.topics}
            selectedTopic={topic?.id} api={api}
            busy={busy || jobs.some(job => active(job) && job.items.some(item => item.paperId === reader.paperId))}
            onPage={changePage} onPaper={updatePaper} onTopic={selectUpdatedTopic}
            onBack={returnFromReader}
            backLabel={t(readerOrigin === 'topic' ? 'nav.backTopic' : 'nav.backLibrary')} onSummary={summarizePaper} t={t} />
        </div>}
      </>}
    </div>
  </main>
}

type JobCommand = 'pause' | 'resume' | 'retry'

function JobActivity({ jobs, busy, onChange, t }: {
  jobs: readonly ResearchJob[]
  busy: boolean
  onChange: (id: ResearchJobId, kind: JobCommand) => void
  t: ResearchT
}): ReactNode {
  const latest = jobs.find(job => active(job) || job.status === 'paused' || job.status === 'interrupted') ?? jobs[0]
  const pause = useCallback((id: ResearchJobId) => { onChange(id, 'pause') }, [onChange])
  const resume = useCallback((id: ResearchJobId) => { onChange(id, 'resume') }, [onChange])
  const retry = useCallback((id: ResearchJobId) => { onChange(id, 'retry') }, [onChange])
  if (latest === undefined) return null
  const needsAttention = jobs.filter(job => job.status === 'paused' || job.status === 'interrupted' || job.status === 'failed').length
  const done = latest.items.filter(item => item.status === 'completed' || item.status === 'skipped' || item.status === 'failed').length
  return <details className={css.activity}>
    <summary>
      <span>{t('jobs.title')}</span>
      <span className={css.muted}>{t(latest.kind === 'summary' ? 'jobs.summary' : 'jobs.research')}</span>
      <span className={css.muted}>{t('jobs.progress', { done, total: latest.items.length })}</span>
      {needsAttention > 0 && <StateDot state="warning" />}
      {jobs.some(job => job.status === 'paused' && job.sources?.some(source => source.kind !== 'current'))
        && <span>{t('jobs.review')}</span>}
      <span className={css.muted}>{t(`jobs.${latest.status}`)}</span>
    </summary>
    <ul className={css.jobList}>
      {jobs.map(job => <li key={job.id}>
        <div className={css.subHeader}>
          <span>{t(job.kind === 'summary' ? 'jobs.summary' : 'jobs.research')} · {t(`jobs.${job.status}`)}</span>
          <div className={css.actions}>
            {active(job) && <ItemButton size="sm" disabled={busy} item={job.id} onAction={pause}>{t('jobs.pause')}</ItemButton>}
            {(job.status === 'paused' || job.status === 'interrupted') && <ItemButton size="sm" disabled={busy}
              item={job.id} onAction={resume}>{t('jobs.resume')}</ItemButton>}
            {job.status === 'failed' && <ItemButton size="sm" disabled={busy} item={job.id} onAction={retry}>{t('jobs.retry')}</ItemButton>}
          </div>
        </div>
        {job.status === 'paused' && job.sources?.some(source => source.kind !== 'current') && <div className={css.notice}>
          <p>{t('jobs.reviewHelp')}</p>
          {job.sources.filter(source => source.kind !== 'current').map(source => <p key={source.paperId}>
            {source.title} · {t(`source.${source.kind}`)} {source.versionId}
          </p>)}
        </div>}
        <ul>
          {job.items.map((item, index) => {
            const reason = failureKey(item.errorCode)
            return <li key={item.paperId ?? `${item.title}-${index}`}>
              <span>{item.title}</span>
              <span className={item.status === 'failed' ? css.error : css.muted}>
                {t(`jobs.${item.status}`)}{reason === undefined ? '' : ' · ' + t(reason)}
              </span>
            </li>
          })}
        </ul>
      </li>)}
    </ul>
  </details>
}
