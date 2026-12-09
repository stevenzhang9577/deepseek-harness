/** Compose the literature library, paper reader, topics, and one shared generation queue. */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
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

  const perform = async <T,>(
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
  }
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
  const updateJob = (job: ResearchJob): void => {
    setSnapshot(previous => previous === undefined ? previous : {
      ...previous, jobs: [job, ...previous.jobs.filter(item => item.id !== job.id)],
    })
  }
  const startJob = (start: () => Promise<ResearchJob>): void => {
    void perform(start, 'failure.action', 'jobs.started').then((job) => { if (job !== undefined) updateJob(job) })
  }
  const rememberReading = (position: ReadingPosition): void => {
    setSnapshot(previous => previous === undefined ? previous : { ...previous, library: { ...previous.library, lastReading: position } })
    void api.position(position).catch(() => { setFeedback({ message: 'failure.position', error: true }) })
  }
  const rememberOffset = (): void => {
    offsets.current[section] = scroller.current?.scrollTop ?? 0
  }
  const openEvidence = (evidence: EvidenceRef): void => {
    rememberOffset()
    offsets.current.reader = 0
    actions.openPaper({ paperId: evidence.paperId, page: evidence.page, evidence }, 'topic')
  }
  const changeSection = (next: 'library' | 'topic'): void => {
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
  }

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
        <Button size="sm" onClick={() => { setAttempt(value => value + 1) }}>{t('common.retry')}</Button>
      </div>}
      {pollFailed && <p className={css.notice} role="status">{t('failure.load')}</p>}
      {snapshot === undefined ? !loadFailed && <div className={css.center} role="status" aria-label={t('common.loading')}>
        <StateDot state="ongoing" size={18} />
      </div> : <>
        {jobs.length > 0 && <JobActivity jobs={jobs} busy={busy} t={t} onChange={(jobId, kind) => {
          void perform(() => api[kind](jobId)).then((job) => { if (job !== undefined) updateJob(job) })
        }} />}
        <div role="tabpanel" id={tabsId + '-library-panel'} aria-labelledby={tabsId + '-library'} hidden={section !== 'library'}>
          <LibraryView key={snapshot.library.collection?.id ?? 'empty'} value={snapshot.library} selected={paperIds}
            lastPaper={snapshot.library.papers.find(paper => paper.id === resume?.paperId)}
            busy={busy}
            onSelect={actions.selectPapers}
            onOpen={(paperId) => {
              const position = { paperId, page: 1 }
              rememberOffset()
              offsets.current.reader = 0
              setFeedback(undefined)
              actions.openPaper(position, 'library')
              rememberReading(position)
            }}
            onResume={() => {
              if (resume === undefined) return
              rememberOffset()
              actions.openPaper(resume, 'library')
            }}
            onCollections={() => perform(api.collections, 'failure.collections')}
            onSync={async (collectionId) => {
              const library = await perform(() => api.sync(collectionId), 'failure.collections', 'library.updated')
              if (library === undefined) return false
              setSnapshot(previous => previous === undefined ? previous : { ...previous, library })
              actions.selectPapers(paperIds.filter(id => library.papers.some(item => item.id === id)))
              return true
            }}
            onSummary={() => { startJob(() => api.summarize(paperIds)) }}
            onTopic={() => { setCreatingTopic(true); changeSection('topic') }}
            t={t}
          />
        </div>
        <div role="tabpanel" id={tabsId + '-topic-panel'} aria-labelledby={tabsId + '-topic'} hidden={section !== 'topic'}>
          <TopicView topics={snapshot.topics} topic={topic} papers={snapshot.library.papers} selection={paperIds}
            creating={creatingTopic} busy={busy || jobs.some(job => job.topicId === topic?.id && active(job))}
            onCreateMode={setCreatingTopic} onSelect={actions.selectTopic}
            onCreate={async (question) => {
              const updated = await perform(() => api.createTopic(question))
              if (updated === undefined) return false
              updateTopic(updated)
              actions.selectTopic(updated.id)
              setCreatingTopic(false)
              return true
            }}
            onNote={async (note, noteId) => {
              if (topic === undefined) return false
              const updated = await perform(() => noteId === undefined ? api.addNote(topic.id, note) : api.editNote(topic.id, noteId, note))
              if (updated !== undefined) updateTopic(updated)
              return updated !== undefined
            }}
            onCompare={(selected, version, index) => {
              if (topic !== undefined) startJob(() => api.draft(topic.id, selected, version, index))
            }}
            onRevise={async (text, version) => {
              if (topic === undefined) return false
              const updated = await perform(() => api.revise(topic.id, text, version), 'failure.stale', 'topic.proposalSaved')
              if (updated !== undefined) updateTopic(updated)
              return updated !== undefined
            }}
            onSearch={async (query) => {
              if (topic === undefined) return false
              const updated = await perform(() => api.searchRelated(topic.id, query))
              if (updated !== undefined) updateTopic(updated)
              return updated !== undefined
            }}
            onIdea={async (title, hypothesis, ids, version) => {
              if (topic === undefined) return false
              const updated = await perform(() => api.saveIdea(topic.id, title, hypothesis, ids, version), 'failure.stale')
              if (updated !== undefined) updateTopic(updated)
              return updated !== undefined
            }}
            onCopy={(text) => { void perform(() => navigator.clipboard.writeText(text), 'failure.action', 'topic.copied') }}
            onDownload={(question, version, text) => {
              try {
                downloadProposal(question, version, text)
              } catch {
                setFeedback({ message: 'failure.action', error: true })
              }
            }}
            onEvidence={openEvidence}
            t={t}
          />
        </div>
        {reader !== undefined && <div role="tabpanel" id={tabsId + '-reader'} aria-labelledby={tabsId + '-' + readerOrigin} hidden={section !== 'reader'}>
          <PaperReader key={reader.paperId} location={reader} generationRevision={reloadReader} topics={snapshot.topics}
            selectedTopic={topic?.id} api={api}
            busy={busy || jobs.some(job => active(job) && job.items.some(item => item.paperId === reader.paperId))}
            onPage={(position) => {
              actions.setPage(position)
              if (readerOrigin === 'library' && position.evidence === undefined) rememberReading(position)
            }} onPaper={updatePaper} onTopic={(updated) => { updateTopic(updated); actions.selectTopic(updated.id) }}
            onBack={() => { changeSection(readerOrigin) }}
            backLabel={t(readerOrigin === 'topic' ? 'nav.backTopic' : 'nav.backLibrary')} onSummary={(force) => { startJob(() => api.summarize([reader.paperId], force)) }} t={t} />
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
  if (latest === undefined) return null
  const needsAttention = jobs.filter(job => job.status === 'paused' || job.status === 'interrupted' || job.status === 'failed').length
  const done = latest.items.filter(item => item.status === 'completed' || item.status === 'skipped' || item.status === 'failed').length
  return <details className={css.activity}>
    <summary>
      <span>{t('jobs.title')}</span>
      <span className={css.muted}>{t(latest.kind === 'summary' ? 'jobs.summary' : 'jobs.research')}</span>
      <span className={css.muted}>{t('jobs.progress', { done, total: latest.items.length })}</span>
      {needsAttention > 0 && <StateDot state="warning" />}
      <span className={css.muted}>{t(`jobs.${latest.status}`)}</span>
    </summary>
    <ul className={css.jobList}>
      {jobs.map(job => <li key={job.id}>
        <div className={css.subHeader}>
          <span>{t(job.kind === 'summary' ? 'jobs.summary' : 'jobs.research')} · {t(`jobs.${job.status}`)}</span>
          <div className={css.actions}>
            {active(job) && <Button size="sm" disabled={busy} onClick={() => { onChange(job.id, 'pause') }}>{t('jobs.pause')}</Button>}
            {(job.status === 'paused' || job.status === 'interrupted') && <Button size="sm" disabled={busy}
              onClick={() => { onChange(job.id, 'resume') }}>{t('jobs.resume')}</Button>}
            {job.status === 'failed' && <Button size="sm" disabled={busy} onClick={() => { onChange(job.id, 'retry') }}>{t('jobs.retry')}</Button>}
          </div>
        </div>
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
