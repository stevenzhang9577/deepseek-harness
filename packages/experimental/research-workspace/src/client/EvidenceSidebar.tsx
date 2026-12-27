/** Show a paper excerpt beside the original DSH conversation. */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Button, FileTypeIcon, IconPlanOutlineMedium, IconPlanOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EvidenceRef, PaperContent } from '../types.ts'
import type { ResearchActions } from './view-types.ts'
import { ExtractedPage, PdfView } from './SourceView.tsx'
import { NS } from './locales.ts'
import css from './ResearchPanel.module.css'

/** Evidence navigation carries an immutable reference and its display title. */
interface EvidenceNavigation {
  kind: 'research-evidence'
  title: string
  evidence: EvidenceRef
}

/** Handoff waiting for the matching Session to render its header and tab surface. */
export interface PendingCitation {
  sessionId: SessionId
  citation: EvidenceNavigation
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** Immutable source excerpt accompanying a conversation draft. */
    'research-evidence': EvidenceNavigation
  }
}

/**
 * Research icon for the global Sidebar row.
 * @param props - owner-driven size and selected state.
 * @returns an icon using the Sidebar's foreground.
 */
export function ResearchNavIcon({ size, active }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return active ? <IconPlanOutlineMedium size={size} /> : <IconPlanOutlineRegular size={size} />
}

interface EvidenceHandoffInjected {
  hooks: { pendingCitation: HostObservable<PendingCitation | undefined> }
  openCitation: (request: PendingCitation) => boolean
}

/**
 * Complete a pending navigation after its target Session mounts.
 * @param props - session identity and handoff operations.
 * @returns a retry action when the automatic handoff is not ready.
 */
export function EvidenceHandoff({
  sessionId, usePendingCitation, openCitation, t,
}: PropsRuntime<'conversation.session.header.actions'> & PropsLocale<typeof NS> & InjectFace<EvidenceHandoffInjected>): ReactNode {
  const request = usePendingCitation(value => value?.sessionId === sessionId ? value : undefined)
  const [failed, setFailed] = useState(false)
  useEffect(() => { if (request !== undefined) setFailed(!openCitation(request)) }, [request, openCitation])
  const retryCitation = useCallback(() => { if (request) openCitation(request) }, [openCitation, request])
  return request === undefined || !failed ? null : <Button size="sm" onClick={retryCitation}>{t('topic.openEvidence')}</Button>
}

/**
 * Use the paper's title in its right-sidebar tab.
 * @param props - the bound tab reader.
 * @returns the source icon and title.
 */
export function EvidenceTitle({ useTabInfo, t }: PropsRuntime<'sidebar.right.pane.tab.title'> & PropsLocale<typeof NS>): ReactNode {
  const { tab } = useTabInfo()
  const navigation = tab.navigation.params
  const title = navigation !== undefined && 'evidence' in navigation
    ? navigation.title
    : t('topic.openEvidence')
  return <><FileTypeIcon kind="pdf" size={16} />{title}</>
}

interface EvidenceSidebarInjected {
  readSource: ResearchActions['source']
  readPdf: ResearchActions['pdf']
  loadPdfRenderer: ResearchActions['loadPdfRenderer']
  openWorkspace: () => void
}

/**
 * Read the exact cited page in the native sidebar.
 * @param props - tab navigation and exact-source reads.
 * @returns the cited passage with a PDF option and return action.
 */
export function EvidenceSidebar({
  useTabInfo, readSource, readPdf, loadPdfRenderer, openWorkspace, t,
}: PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<typeof NS> & InjectFace<EvidenceSidebarInjected>): ReactNode {
  const { tab } = useTabInfo()
  const frame = tab.navigation.params
  const navigation = frame !== undefined && 'evidence' in frame ? frame : undefined
  const evidence = navigation?.evidence
  const [source, setSource] = useState<{ versionId: string; content?: PaperContent }>()
  const [showPdf, setShowPdf] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (evidence === undefined) return
    let active = true
    void readSource(evidence.paperId, evidence.versionId)
      .then((content) => { if (active) setSource({ versionId: evidence.versionId, content }) })
      .catch(() => { if (active) setSource({ versionId: evidence.versionId }) })
    return () => { active = false }
  }, [evidence, readSource, attempt])
  const togglePdf = useCallback(() => { setShowPdf(!showPdf) }, [showPdf])
  const retrySource = useCallback(() => { setSource(undefined); setAttempt(attempt + 1) }, [attempt])
  if (navigation === undefined || evidence === undefined) return <p className={css.center}>{t('failure.source')}</p>
  const page = source?.versionId === evidence.versionId ? source.content?.pages.find(item => item.page === evidence.page) : undefined
  return <div className={css.sidebar}>
    <header className={css.sidebarHeader}>
      <div className={css.eyebrow}>{t('reader.page', { page: evidence.page })}</div>
      <h2>{navigation.title}</h2>
      <div className={css.actions}>
        <Button size="sm" variant="outline" onClick={togglePdf}>
          {t(showPdf ? 'reader.text' : 'reader.original')}
        </Button>
        <Button size="sm" onClick={openWorkspace}>{t('nav.returnReading')}</Button>
      </div>
    </header>
    {showPdf ? <PdfView paperId={evidence.paperId} versionId={evidence.versionId} readPdf={readPdf} loadPdfRenderer={loadPdfRenderer}
      page={evidence.page} title={navigation.title} t={t} />
      : page !== undefined ? <ExtractedPage page={page} evidence={[evidence]} reveal={evidence} t={t} />
        : <div className={css.empty}>
          <blockquote>{evidence.quote}</blockquote>
          {source?.versionId === evidence.versionId
            ? <><p role="alert">{t('failure.source')}</p><Button size="sm" onClick={retrySource}>{t('common.retry')}</Button></>
            : <p role="status">{t('common.loading')}</p>}
        </div>}
  </div>
}
