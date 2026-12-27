/** Read an exact PDF revision or its selectable, page-scoped text. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ContentVersionId, EvidenceRef, PaperContent, PaperId, PaperPage } from '../types.ts'
import { evidenceRanges } from './citation.ts'
import type { ResearchT } from './locales.ts'
import type { ResearchActions } from './view-types.ts'
import css from './ResearchPanel.module.css'

/** A page of source text with matching saved excerpts highlighted. */
export function ExtractedPage({ page, evidence, reveal, onSelection, t }: {
  page: PaperPage
  evidence: readonly EvidenceRef[]
  reveal?: EvidenceRef | undefined
  onSelection?: ((quote: string) => void) | undefined
  t: ResearchT
}): ReactNode {
  const focus = useRef<HTMLElement>(null)
  const paragraphs = useRef<HTMLParagraphElement>(null)
  const ranges = useMemo(() => evidenceRanges(page, evidence), [page, evidence])
  useEffect(() => {
    if (reveal !== undefined) focus.current?.scrollIntoView({ block: 'center' })
  }, [page, reveal])
  const selected = (): void => {
    const selection = window.getSelection()
    if (selection === null || !paragraphs.current?.contains(selection.anchorNode)
      || !paragraphs.current.contains(selection.focusNode)) return
    const quote = selection.toString().trim()
    if (quote === '' || !page.text.includes(quote)) return
    onSelection?.(quote)
  }
  let offset = 0
  const snippets: ReactNode[] = []
  for (const range of ranges) {
    snippets.push(page.text.slice(offset, range.start))
    const exact = reveal?.page === page.page && page.text.slice(range.start, range.end).includes(reveal.quote)
    snippets.push(<mark key={range.start} ref={exact ? focus : undefined}>{page.text.slice(range.start, range.end)}</mark>)
    offset = range.end
  }
  snippets.push(page.text.slice(offset))
  return <section className={css.pageText} aria-label={t('reader.page', { page: page.page })}>
    <p className={css.eyebrow}>{t('reader.page', { page: page.page })}</p>
    <p ref={paragraphs} className={css.sourceText} onPointerUp={selected} onKeyUp={selected}>
      {page.text === '' ? t('reader.noText') : snippets}
    </p>
  </section>
}

interface PdfViewProps {
  paperId: PaperId
  versionId: ContentVersionId
  readPdf: ResearchActions['pdf']
  loadPdfRenderer: ResearchActions['loadPdfRenderer']
  page: number
  title: string
  t: ResearchT
}

type PdfRenderer = Awaited<ReturnType<ResearchActions['loadPdfRenderer']>>
type PdfDocument = Awaited<ReturnType<PdfRenderer['openPdf']>['document']>
type PdfFailure = 'failure.source' | 'failure.pdfPreview'
type PdfState = { phase: 'loading' }
  | { phase: 'ready'; document: PdfDocument; renderPage: PdfRenderer['renderPdfPage'] }
  | { phase: 'failed'; failure: PdfFailure }

/** Original PDF renderer for a revision whose bytes the Host verified. */
export function PdfView(props: PdfViewProps): ReactNode {
  return <PdfRevision key={`${props.paperId}:${props.versionId}`} {...props} />
}

function PdfRevision({ paperId, versionId, readPdf, loadPdfRenderer, page, title, t }: PdfViewProps): ReactNode {
  const [pdf, setPdf] = useState<PdfState>({ phase: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const cancellation = new AbortController()
    const { signal } = cancellation
    const fail = (failure: PdfFailure): void => {
      if (signal.aborted) return
      setPdf({ phase: 'failed', failure })
      cancellation.abort()
    }
    let session: ReturnType<PdfRenderer['openPdf']> | undefined
    const bytes = readPdf(paperId, versionId, signal).catch((error: unknown) => {
      fail('failure.source')
      throw error
    })
    void Promise.all([bytes, loadPdfRenderer()]).then(async ([data, renderer]) => {
      signal.throwIfAborted()
      session = renderer.openPdf(data, signal, () => { fail('failure.pdfPreview') })
      const document = await session.document
      if (!signal.aborted) setPdf({ phase: 'ready', document, renderPage: renderer.renderPdfPage })
    }).catch(() => { fail('failure.pdfPreview') })
    return () => {
      cancellation.abort()
      void session?.dispose()
    }
  }, [paperId, versionId, readPdf, loadPdfRenderer, attempt])
  const retryRevision = useCallback(() => {
    setPdf({ phase: 'loading' })
    setAttempt(value => value + 1)
  }, [])
  if (pdf.phase === 'loading') return <PdfLoading t={t} />
  if (pdf.phase === 'failed') return <PdfError failure={pdf.failure} t={t} onRetry={retryRevision} />
  return <PdfPage key={page} document={pdf.document} page={page} title={title} renderPage={pdf.renderPage} t={t} />
}

function PdfPage({ document, page, title, renderPage, t }: {
  document: PdfDocument
  page: number
  title: string
  renderPage: PdfRenderer['renderPdfPage']
  t: ResearchT
}): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, setWidth] = useState<number>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const target = canvas.current
    if (target === null) return
    const cancellation = new AbortController()
    const { signal } = cancellation
    void renderPage(document, page, target, signal, window.devicePixelRatio).then((size) => {
      if (!signal.aborted) setWidth(size.width)
    }).catch(() => { if (!signal.aborted) setFailed(true) })
    return () => { cancellation.abort() }
  }, [document, page, renderPage, attempt])
  const retryPage = useCallback(() => {
    setFailed(false)
    setAttempt(value => value + 1)
  }, [])
  return <>
    <canvas ref={canvas} className={css.pdfPage} hidden={width === undefined}
      style={{ width }} role="img" aria-label={t('reader.pdfPage', { title, page })} />
    {failed ? <PdfError failure="failure.pdfPreview" t={t} onRetry={retryPage} /> : width === undefined && <PdfLoading t={t} />}
  </>
}

function PdfLoading({ t }: { t: ResearchT }): ReactNode {
  return <p className={css.center} role="status">{t('reader.pdfLoading')}</p>
}

function PdfError({ failure, t, onRetry }: { failure: PdfFailure; t: ResearchT; onRetry: () => void }): ReactNode {
  return <div className={css.empty}>
    <p role="alert">{t(failure)}</p>
    <Button variant="outline" size="sm" onClick={onRetry}>{t('common.retry')}</Button>
  </div>
}

/** The common page controls used alongside the original and its extracted text. */
export function PageControls({ content, page, onPage, t }: {
  content: PaperContent
  page: number
  onPage: (page: number) => void
  t: ResearchT
}): ReactNode {
  const last = content.pageCount ?? content.pages.at(-1)?.page ?? 1
  const previousPage = useCallback(() => { onPage(page - 1) }, [onPage, page])
  const nextPage = useCallback(() => { onPage(page + 1) }, [onPage, page])
  return <div className={css.pageControls}>
    <Button size="sm" icon={<IconChevronLeftOutlineRegular size={16} />} disabled={page <= 1}
      aria-label={t('reader.previousPage')} onClick={previousPage} />
    <span>{t('reader.page', { page })} / {last}</span>
    <Button size="sm" icon={<IconChevronRightOutlineRegular size={16} />} disabled={page >= last}
      aria-label={t('reader.nextPage')} onClick={nextPage} />
  </div>
}
