/** Read the paper, inspect summary evidence, and save observations without leaving the page. */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, FileTypeIcon, IconChevronLeftOutlineRegular, SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { EvidenceRef, LibraryPaper, PaperContent, PaperReading, ResearchTopic, SummaryId, TopicId } from '../types.ts'
import { MAX_QUOTE } from './citation.ts'
import { ItemButton } from './ItemButton.tsx'
import type { ResearchT } from './locales.ts'
import { ExtractedPage, PageControls, PdfView } from './SourceView.tsx'
import type { ReadingLocation, ResearchActions } from './view-types.ts'
import css from './ResearchPanel.module.css'

interface ReaderProps {
  location: ReadingLocation
  generationRevision: number
  topics: readonly ResearchTopic[]
  selectedTopic?: TopicId | undefined
  api: ResearchActions
  onPage: (location: ReadingLocation) => void
  onPaper: (paper: LibraryPaper) => void
  onTopic: (topic: ResearchTopic) => void
  onBack: () => void
  backLabel?: string | undefined
  onSummary: (force?: boolean) => void
  busy: boolean
  t: ResearchT
}

type ReaderState = { phase: 'loading' } | { phase: 'ready'; value: PaperReading } | { phase: 'failed' }
type HistoricState = { phase: 'loading' } | { phase: 'ready'; value: PaperContent } | { phase: 'failed' }
type ReaderTab = 'summary' | 'notes'
type SourceMode = 'text' | 'pdf'
type NoteAction = 'note' | 'topic'
const EMPTY_EVIDENCE: readonly EvidenceRef[] = []

/**
 * Present a paper and the saved judgments linked to its original text.
 * @param props - active document, available topics, and actions.
 * @returns the reading view.
 */
export function PaperReader({
  location, generationRevision, topics, selectedTopic, api, busy, onPage, onPaper, onTopic, onBack, backLabel, onSummary, t,
}: ReaderProps): ReactNode {
  const { paperId, evidence: reveal } = location
  const [state, setState] = useState<ReaderState>({ phase: 'loading' })
  const [historical, setHistorical] = useState<HistoricState>({ phase: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [tab, setTab] = useState<ReaderTab>('summary')
  const [sourceMode, setSourceMode] = useState<SourceMode>('text')
  const [summaryId, setSummaryId] = useState<SummaryId>()
  const [selection, setSelection] = useState<EvidenceRef>()
  const [noteAction, setNoteAction] = useState<NoteAction>()
  const [note, setNote] = useState('')
  const [topicId, setTopicId] = useState<TopicId>()
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<{ success: boolean; message: string }>()
  const reading = state.phase === 'ready' ? state.value : undefined
  const current = reading?.content
  const historicalVersion = reading !== undefined && reveal?.versionId !== current?.versionId ? reveal?.versionId : undefined
  const content = historicalVersion === undefined ? current
    : historical.phase === 'ready' && historical.value.versionId === historicalVersion ? historical.value : undefined
  const sourceTitle = content === undefined && historicalVersion === undefined ? t('reader.abstract')
    : content !== undefined && sourceMode === 'pdf' ? t('reader.original') : t('reader.text')
  const maxPage = content?.pageCount ?? content?.pages.at(-1)?.page ?? location.page
  const pageNumber = Math.min(location.page, Math.max(1, maxPage))
  const extracted = content?.pages.find(item => item.page === pageNumber)
  const candidateTopic = topicId ?? selectedTopic ?? topics[0]?.id
  const summary = reading?.summaries.find(item => item.id === summaryId) ?? reading?.summaries.at(-1)
  const notes = reading?.notes.filter(item => item.kind !== 'highlight') ?? []
  const highlights = reading?.notes.filter(item => item.kind === 'highlight') ?? []
  const refs = useMemo(() => {
    if (reading === undefined) return EMPTY_EVIDENCE
    const noteRefs = reading.notes.flatMap(item => item.evidence?.versionId === content?.versionId && item.evidence !== undefined
      ? [item.evidence] : [])
    return reveal === undefined ? noteRefs : [...noteRefs, reveal]
  }, [reading, content, reveal])

  useEffect(() => {
    let active = true
    void api.read(paperId).then((value) => {
      if (!active) return
      setState({ phase: 'ready', value })
      onPaper(value.paper)
    }).catch(() => { if (active) setState({ phase: 'failed' }) })
    return () => { active = false }
  }, [api, paperId, attempt, generationRevision, onPaper])

  useEffect(() => {
    if (historicalVersion === undefined) return
    let active = true
    void api.source(paperId, historicalVersion).then((value) => { if (active) setHistorical({ phase: 'ready', value }) })
      .catch(() => { if (active) setHistorical({ phase: 'failed' }) })
    return () => { active = false }
  }, [api, historicalVersion, paperId, attempt])

  const goPage = useCallback((page: number): void => {
    setSelection(undefined)
    if (reveal !== undefined && historicalVersion !== undefined) onPage({ paperId, page, evidence: reveal })
    else onPage({ paperId, page })
  }, [reveal, historicalVersion, onPage, paperId])
  const openRef = useCallback((evidence: EvidenceRef): void => {
    setSelection(undefined)
    setSourceMode('text')
    if (evidence.versionId !== reveal?.versionId) setHistorical({ phase: 'loading' })
    onPage({ paperId: evidence.paperId, page: evidence.page, evidence })
  }, [onPage, reveal?.versionId])
  const pickQuote = useCallback((quote: string): void => {
    if (content === undefined) return
    if (quote.length > MAX_QUOTE) {
      setSelection(undefined)
      setFeedback({ success: false, message: t('reader.quoteTooLong') })
      return
    }
    setSelection({ paperId, versionId: content.versionId, page: pageNumber, quote })
    setFeedback(undefined)
  }, [content, t, paperId, pageNumber])
  const savePaper = async (text: string, highlight = false): Promise<void> => {
    setPending(true)
    setFeedback(undefined)
    try {
      const result = await api.savePaperNote(paperId, text, selection, highlight)
      setState(previous => previous.phase === 'ready' ? { ...previous, value: { ...previous.value, ...result, content: previous.value.content, sourceErrorCode: previous.value.sourceErrorCode } } : previous)
      onPaper(result.paper)
      setNote('')
      setNoteAction(undefined)
      setFeedback({ success: true, message: t(highlight ? 'reader.highlightSaved' : 'reader.noteSaved') })
    } catch {
      setFeedback({ success: false, message: t('failure.action') })
    } finally {
      setPending(false)
    }
  }
  const saveTopic = async (): Promise<void> => {
    if (candidateTopic === undefined) return
    setPending(true)
    setFeedback(undefined)
    try {
      const result = await api.addNote(candidateTopic, note.trim() || selection?.quote || '', selection)
      onTopic(result)
      setNote('')
      setNoteAction(undefined)
      setFeedback({ success: true, message: t('topic.savedTo', { topic: result.question }) })
    } catch {
      setFeedback({ success: false, message: t('failure.action') })
    } finally {
      setPending(false)
    }
  }
  const toggleRead = async (): Promise<void> => {
    if (reading === undefined) return
    setPending(true)
    try {
      const paper = await api.markRead(paperId, reading.paper.read !== true)
      setState(previous => previous.phase === 'ready' ? { ...previous, value: { ...previous.value, paper } } : previous)
      onPaper(paper)
    } catch {
      setFeedback({ success: false, message: t('failure.action') })
    } finally {
      setPending(false)
    }
  }
  const discuss = async (): Promise<void> => {
    if (selection === undefined || reading === undefined) return
    setPending(true)
    setFeedback(undefined)
    try {
      await api.discuss(reading.paper.title, selection)
    } catch {
      setFeedback({ success: false, message: t('failure.chat') })
    } finally {
      setPending(false)
    }
  }

  const retryPaper = useCallback(() => { setState({ phase: 'loading' }); setAttempt(attempt + 1) }, [attempt])
  const changeReadStatus = useCallback(() => { void toggleRead() }, [toggleRead])
  const toggleSource = useCallback(() => { setSourceMode(sourceMode === 'pdf' ? 'text' : 'pdf') }, [sourceMode])
  const showCurrentSource = useCallback(() => { setSourceMode('text'); onPage({ paperId, page: 1 }) }, [onPage, paperId])
  const retryHistory = useCallback(() => { setHistorical({ phase: 'loading' }); setAttempt(attempt + 1) }, [attempt])
  const highlightSelection = useCallback(() => { if (selection) void savePaper(selection.quote, true) }, [savePaper, selection])
  const discussSelection = useCallback(() => { void discuss() }, [discuss])
  const saveToTopic = useCallback(() => { setNoteAction('topic') }, [])
  const cancelSelection = useCallback(() => { setSelection(undefined) }, [])
  const addNote = useCallback(() => { setNoteAction('note') }, [])
  const cancelNote = useCallback(() => { setNoteAction(undefined) }, [])
  const requestSummary = useCallback(() => { onSummary(summary !== undefined) }, [onSummary, summary])
  return <div className={css.content} aria-busy={state.phase === 'loading'}>
    <div className={css.breadcrumb}>
      <Button size="sm" icon={<IconChevronLeftOutlineRegular size={16} />} onClick={onBack}>{backLabel ?? t('nav.returnReading')}</Button>
    </div>
    {state.phase === 'loading' && <div className={css.center} role="status" aria-label={t('common.loading')}><StateDot state="ongoing" size={18} /></div>}
    {state.phase === 'failed' && <div className={css.empty}>
      <p role="alert">{t('failure.paper')}</p>
      <Button variant="outline" onClick={retryPaper}>{t('common.retry')}</Button>
    </div>}
    {reading !== undefined && <>
      <div className={css.headingRow}>
        <div>
          <h1>{reading.paper.title}</h1>
          <p className={css.muted}>{[reading.paper.authors.join(', '), reading.paper.year, reading.paper.doi].filter(Boolean).join(' · ')}</p>
        </div>
        <Button variant="outline" disabled={pending} onClick={changeReadStatus}>
          {t(reading.paper.read === true ? 'reader.markUnread' : 'reader.markRead')}
        </Button>
      </div>
      <div className={css.readerGrid}>
        <section className={css.readerSource} aria-label={sourceTitle}>
          <div className={css.subHeader}>
            <h2>{sourceTitle}</h2>
            {content !== undefined && <div className={css.actions}>
              <PageControls content={content} page={pageNumber} onPage={goPage} t={t} />
              <Button size="sm" variant="outline" icon={sourceMode === 'text' ? <FileTypeIcon kind="pdf" size={14} /> : undefined}
                onClick={toggleSource}>
                {t(sourceMode === 'pdf' ? 'reader.text' : 'reader.original')}
              </Button>
            </div>}
          </div>
          {historicalVersion !== undefined && <div className={css.notice}>
            <span>{t('reader.sourceVersion')}</span>
            <Button size="sm" onClick={showCurrentSource}>{t('reader.currentSource')}</Button>
          </div>}
          {content !== undefined ? sourceMode === 'pdf'
            ? <PdfView paperId={paperId} versionId={content.versionId} readPdf={api.pdf} loadPdfRenderer={api.loadPdfRenderer}
              page={pageNumber} title={reading.paper.title} t={t} />
            : extracted === undefined
              ? <p className={css.empty}>{t('reader.noText')}</p>
              : <ExtractedPage page={extracted} evidence={refs} reveal={reveal} onSelection={pickQuote} t={t} />
            : historicalVersion !== undefined
              ? historical.phase === 'failed'
                ? <div className={css.empty}>
                  <blockquote>{reveal?.quote}</blockquote><p role="alert">{t('failure.source')}</p>
                  <Button size="sm" onClick={retryHistory}>{t('common.retry')}</Button>
                </div>
                : <div className={css.center} role="status" aria-label={t('common.loading')}><StateDot state="ongoing" /></div>
              : <div className={css.pageText}>
                {reading.sourceErrorCode !== undefined && <p className={css.muted}>{t('reader.pdfUnavailable')}</p>}
                <p>{reading.paper.abstract.trim() || t('reader.noAbstract')}</p>
              </div>}
          <div className={css.readerActions}>
            {selection !== undefined ? <>
              <p className={css.eyebrow}>{t('reader.selection')}</p>
              <blockquote className={css.selectionQuote}>{selection.quote}</blockquote>
              <div className={css.actions}>
                <Button size="sm" disabled={pending} onClick={highlightSelection}>{t('reader.highlight')}</Button>
                <Button size="sm" disabled={pending} onClick={discussSelection}>{t('reader.ask')}</Button>
                <Button size="sm" variant="outline" disabled={pending} onClick={saveToTopic}>{t('reader.saveTopic')}</Button>
                <Button size="sm" onClick={cancelSelection}>{t('common.cancel')}</Button>
              </div>
            </> : content !== undefined && sourceMode === 'text' && <p className={css.muted}>{t('reader.quoteMissing')}</p>}
            <Button size="sm" onClick={addNote}>{t('reader.addNote')}</Button>
            {noteAction !== undefined && <form className={css.editor} onSubmit={(event) => {
              event.preventDefault()
              if (noteAction === 'topic') void saveTopic()
              else if (note.trim()) void savePaper(note.trim())
            }}>
              {noteAction === 'topic' && <>
                {topics.length > 0 ? <label className={css.field}><span>{t('topic.choose')}</span>
                  <select value={candidateTopic ?? ''} onChange={(event) => { setTopicId(topics.find(item => item.id === event.target.value)?.id) }}>
                    {topics.map(topic => <option key={topic.id} value={topic.id}>{topic.question}</option>)}
                  </select>
                </label> : <p>{t('topic.noTopic')}</p>}
              </>}
              <textarea aria-label={t('reader.addNote')} placeholder={t('reader.notePlaceholder')} value={note}
                onChange={(event) => { setNote(event.target.value) }} rows={3} maxLength={4000} />
              <div className={css.actions}>
                <Button type="submit" variant="primary" size="sm"
                  disabled={pending || (noteAction === 'topic' ? candidateTopic === undefined || (!note.trim() && selection === undefined) : !note.trim())}>
                  {t(noteAction === 'topic' ? 'topic.sendNote' : 'reader.addNote')}
                </Button>
                <Button size="sm" onClick={cancelNote}>{t('common.cancel')}</Button>
              </div>
            </form>}
            {feedback !== undefined && <p role={feedback.success ? 'status' : 'alert'} className={feedback.success ? css.muted : css.error}>{feedback.message}</p>}
          </div>
        </section>
        <aside className={css.readerAside}>
          <SegmentedTabs size="sm" items={[
            { value: 'summary', label: t('reader.summary'), id: 'research-summary-tab', panelId: 'research-summary-panel' },
            { value: 'notes', label: t('reader.notes'), id: 'research-notes-tab', panelId: 'research-notes-panel' },
          ]} value={tab} label={t('nav.research')} onChange={setTab} />
          {tab === 'summary' ? <section id="research-summary-panel" role="tabpanel" aria-labelledby="research-summary-tab" className={css.asideBody}>
            <div className={css.subHeader}>
              <Button size="sm" variant="outline" disabled={busy} onClick={requestSummary}>
                {t(summary === undefined ? 'reader.generate' : 'reader.regenerate')}
              </Button>
              {reading.summaries.length > 1 && <select aria-label={t('reader.version')} value={summary?.id ?? ''}
                onChange={(event) => { setSummaryId(reading.summaries.find(item => item.id === event.target.value)?.id) }}>
                {[...reading.summaries].reverse().map((item, index) => <option key={item.id} value={item.id}>
                  {t('reader.versionLabel', { version: reading.summaries.length - index })}
                </option>)}
              </select>}
            </div>
            {summary === undefined ? <p className={css.muted}>{t('reader.noSummary')}</p> : <>
              <div className={css.coverage}>
                <p>{t(`reader.coverage.${summary.coverage}`)}</p>
                {summary.totalPages !== undefined && <span>{t('reader.coverage.pages', {
                  covered: summary.coveredPages?.length ?? 0, total: summary.totalPages,
                })}</span>}
                {summary.versionId !== undefined && current !== undefined && summary.versionId !== current.versionId
                  && <p>{t('reader.coverage.changed')}</p>}
              </div>
              <p className={css.tldr}>{summary.tldr}</p>
              {summary.sections.map((section, index) => <section className={css.textSection} key={`${section.title}-${index}`}>
                <h3>{section.title}</h3>
                <p className={css.prose}>{section.text}</p>
                {section.evidence.length > 0 && <div className={css.actions}>
                  {section.evidence.map(item => <ItemButton key={`${item.page}:${item.quote}`} size="sm" variant="outline"
                    item={item} onAction={openRef}>{t('reader.page', { page: item.page })}</ItemButton>)}
                </div>}
              </section>)}
            </>}
          </section> : <section id="research-notes-panel" role="tabpanel" aria-labelledby="research-notes-tab" className={css.asideBody}>
            {notes.length === 0 ? <p className={css.muted}>{t('reader.noNotes')}</p> : <ul className={css.notes}>
              {notes.map(item => <li key={item.id}>
                <p className={css.prose}>{item.text}</p>
                {item.evidence !== undefined && <ItemButton size="sm" variant="outline" item={item.evidence} onAction={openRef}>
                  {t('reader.page', { page: item.evidence.page })}
                </ItemButton>}
              </li>)}
            </ul>}
            {highlights.length > 0 && <section className={css.textSection}>
              <h3>{t('reader.highlights')}</h3>
              <ul className={css.notes}>{highlights.map(item => <li key={item.id}>
                <blockquote className={css.prose}>{item.text}</blockquote>
                {item.evidence !== undefined && <ItemButton size="sm" variant="outline" item={item.evidence} onAction={openRef}>
                  {t('reader.page', { page: item.evidence.page })}
                </ItemButton>}
              </li>)}</ul>
            </section>}
          </section>}
        </aside>
      </div>
    </>}
  </div>
}
