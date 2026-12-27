/** Same-window session selection, consent, and evidence-backed report views. */
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import {
  analysisSources, findingKinds, MAX_ANALYSIS_SESSIONS, MAX_QUESTION_CHARS, type AnalysisCatalog, type AnalysisExcerpt,
  type AnalysisPreview, type AnalysisReport, type AnalysisRequest, type AnalysisSession, type AnalysisSessionRef,
  type AnalysisSource, type Evidence,
} from '../analysis/contracts.ts'
import { Button, Icon, Input, ItemButton, Modal, SegmentedControl, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText, projectName, type T } from './text.ts'
import { When } from './widgets.tsx'
import { TransferEditor } from './transfer.tsx'
import type { LocalTask } from '../local/contracts.ts'

interface AnalysisPageProps {
  readonly firstSession?: AnalysisSession
  readonly firstSessionId?: string
  readonly history: SessionListState
  readonly openDraft: (prompt: string) => void
}

type Load<Value> = { data?: Value; error?: string }

function useLoad<Value>(load: (() => Promise<Value>) | undefined) {
  const [state, setState] = useState<Load<Value> & { owner?: typeof load }>({})
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let active = true
    if (!load) return
    void load().then((data) => { if (active) setState({ data, owner: load }) }, (failure: unknown) => {
      if (active) setState({ error: errorText(failure), owner: load })
    })
    return () => { active = false }
  }, [load, version])
  return { ...state.owner === load ? state : {}, retry: () => { setVersion(current => current + 1) } }
}

function RetryNotice({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = usePanel()
  return <div className="dt-analysis-notice">
    <p className="dt-error" role="alert">{error}</p>
    <Button variant="outline" size="sm" onClick={onRetry}>{t('analysis.retry')}</Button>
  </div>
}

function LoadingRows() {
  const { t } = usePanel()
  return <div className="dt-analysis-skeleton" role="status" aria-label={t('analysis.loading')}>
    <span /><span /><span />
  </div>
}

const identity = ({ source, id }: AnalysisSessionRef) => `${source}:${id}`
const titleOf = (t: T, session: AnalysisSession) => session.title || t('analysis.untitled')
const modelKey = ({ provider, model }: AnalysisRequest['model']) => JSON.stringify([provider, model])
const daysAgo = (days: string) => days ? Date.now() - Number(days) * 86_400_000 : 0

/**
 * Load external metadata for browsing or searching.
 * @param source - Selected provider. DSH uses the Session list already available to the panel.
 * @param query - Nonempty searches include older pages without fetching again on each keystroke.
 * @returns The loaded catalog, a localized failure or a retry action.
 */
export function useExternalCatalog(source: AnalysisSource, query: string): ReturnType<typeof useLoad<AnalysisCatalog | undefined>> {
  const { call } = usePanel()
  const search = !!query.trim()
  const load = useCallback(() => source === 'dsh' ? Promise.resolve(undefined)
    : call('GET analysis/catalog', { query: { source, ...(search && { scope: 'all' as const }) } }), [call, source, search])
  return useLoad(source === 'dsh' ? undefined : load)
}

/**
 * Search the same catalog when reviewing a conversation or choosing one to resume.
 * @param sessions - Current source's session metadata.
 * @param query - Terms matching titles, source labels, paths or session IDs.
 * @returns Ranked matches in catalog order for equal scores.
 */
export function useSessionMatches(sessions: readonly AnalysisSession[] | undefined, query: string): readonly AnalysisSession[] {
  const { t } = usePanel()
  const index = useMemo(() => new TextSearchIndex(sessions ?? [], session => ({
    fuzzy: [titleOf(t, session), t(`analysis.source.${session.source}`)], substring: [session.project, session.id],
  })), [sessions, t])
  return index.search(query)
}

function SessionMeta({ session }: { session: AnalysisSession }) {
  const { t } = usePanel()
  return <span className="dt-analysis-session-meta">
    <span>{t(`analysis.source.${session.source}`)}</span>
    {session.project && <span className="dt-ellipsis" title={session.project}>{projectName(session.project)}</span>}
    {session.updatedAt > 0 && <When at={new Date(session.updatedAt).toISOString()} />}
  </span>
}

function Catalog({ history, selected, onToggle, onRead }: {
  history: AnalysisCatalog | undefined
  selected: ReadonlyMap<string, AnalysisSession>
  onToggle: (session: AnalysisSession) => void
  onRead: (session: AnalysisSession) => void
}) {
  const { t } = usePanel()
  const [source, setSource] = useState<AnalysisSource>(() => selected.values().next().value?.source ?? 'dsh')
  const [filter, setFilter] = useState('')
  const [project, setProject] = useState('')
  const [dateRange, setDateRange] = useState('')
  const [visible, setVisible] = useState(20)
  const list = useExternalCatalog(source, filter)
  const catalog = source === 'dsh' ? history : list.data
  const sessions = catalog?.sessions ?? []
  const projects = [...new Set(sessions.flatMap(session => session.project ? [session.project] : []))].sort()
  const since = daysAgo(dateRange)
  const matches = useSessionMatches(catalog?.sessions, filter)
    .filter(session => (!project || session.project === project) && session.updatedAt >= since)
  const changeSource = useCallback((value: AnalysisSource) => { setSource(value); setProject(''); setFilter(''); setVisible(20) }, [])
  const searchSessions = useCallback((event: ChangeEvent<HTMLInputElement>) => { setFilter(event.target.value); setVisible(20) }, [])
  const showMore = useCallback(() => { setVisible(current => current + 20) }, [])
  return <section className="dt-card dt-analysis-catalog" aria-labelledby="dt-analysis-catalog">
    <h2 className="dt-block-title" id="dt-analysis-catalog">{t('analysis.sessions')}</h2>
    <SegmentedControl label={t('analysis.source')} value={source}
      options={analysisSources.map(value => ({ value, label: t(`analysis.source.${value}`) }))}
      onChange={changeSource} />
    <div className="dt-analysis-filters">
      <Input type="search" icon={<Icon name="search" />} aria-label={t('analysis.search')} placeholder={t('analysis.search')} value={filter}
        onChange={searchSessions} />
      <div className="dt-analysis-filter-pair">
        <select className="dt-select" aria-label={t('analysis.project')} value={project}
          onChange={(event) => { setProject(event.target.value); setVisible(20) }}>
          <option value="">{t('analysis.allProjects')}</option>
          {projects.map(path => <option key={path} value={path}>{path}</option>)}
        </select>
        <select className="dt-select" aria-label={t('analysis.since')} value={dateRange}
          onChange={(event) => { setDateRange(event.target.value); setVisible(20) }}>
          <option value="">{t('analysis.anyDate')}</option>
          <option value="7">{t('analysis.last7')}</option>
          <option value="30">{t('analysis.last30')}</option>
        </select>
      </div>
    </div>
    {list.error ? <RetryNotice error={list.error} onRetry={list.retry} /> : catalog === undefined ? <LoadingRows />
      : matches.length === 0 ? <p className="dt-hint">{t('analysis.listEmpty')}</p>
        : <ul className="dt-analysis-list">
          {matches.slice(0, visible).map((session) => {
            const checked = selected.has(identity(session))
            const title = titleOf(t, session)
            return <li className="dt-analysis-row" key={identity(session)}>
              <label className="dt-analysis-pick">
                <input type="checkbox" checked={checked} disabled={!checked && selected.size >= MAX_ANALYSIS_SESSIONS}
                  aria-label={t('analysis.pick', { title })} onChange={() => { onToggle(session) }} />
                <span className="dt-analysis-row-copy">
                  <span className="dt-analysis-session-title" title={title}>{title}</span><SessionMeta session={session} />
                </span>
              </label>
              <ItemButton size="sm" aria-label={t('analysis.readNamed', { title })} item={session} onAction={onRead}>
                {t('analysis.read')}
              </ItemButton>
            </li>
          })}
        </ul>}
    {matches.length > visible && <Button size="sm" variant="outline"
      onClick={showMore}>{t('analysis.more')}</Button>}
    {catalog?.hasMore && <p className="dt-hint">{t('analysis.catalogPartial')}</p>}
  </section>
}

function Entry({ entry }: { entry: Evidence }) {
  const { t } = usePanel()
  return <div className="dt-analysis-entry">
    <div className="dt-analysis-entry-meta">
      <strong>{t(`analysis.kind.${entry.kind}`)}</strong>
      <span>{t('analysis.location', { anchor: entry.anchor })}</span>
      {entry.at !== undefined && <When at={new Date(entry.at).toISOString()} />}
    </div>
    <pre className="dt-analysis-text">{entry.text}</pre>
    {entry.clipped && <p className="dt-hint">{t('analysis.coverage')}</p>}
  </div>
}

function Excerpt({ excerpt, initiallyOpen = false }: { excerpt: AnalysisExcerpt; initiallyOpen?: boolean }) {
  const { t } = usePanel()
  return <details className="dt-analysis-excerpt" open={initiallyOpen}>
    <summary>
      <span>{titleOf(t, excerpt.session)}</span>
      <span>{t('analysis.entryCount', { count: excerpt.entries.length })}</span>
    </summary>
    {excerpt.partial && <p className="dt-analysis-coverage">{t('analysis.coverage')}</p>}
    {excerpt.entries.map(entry => <Entry key={entry.id} entry={entry} />)}
  </details>
}

/**
 * Inspect the original session without starting a turn.
 * @param props - Selected session and optional task whose result should stay linked.
 * @returns A read-only excerpt or a separately reviewed handoff.
 */
export function ReadSession({ session, close, parent, transfer = false }: {
  session: AnalysisSession
  close: () => void
  parent?: LocalTask
  transfer?: boolean
}): ReactElement {
  const { call, openSession, notify, t } = usePanel()
  const [editing, setEditing] = useState(transfer)
  const { id, source } = session
  const outcome = useLoad(useCallback(() => call('GET analysis/session', { query: { id, source } }), [call, id, source]))
  const fallback: AnalysisExcerpt | undefined = parent && outcome.error ? { session, partial: true, entries: [] } : undefined
  const excerpt = outcome.data ?? fallback
  const editTransfer = useCallback(() => { setEditing(true) }, [])
  const openOriginal = useCallback(() => {
    void openSession(id).catch((failure: unknown) => { notify(errorText(failure)) })
  }, [openSession, id, notify])
  if (editing && excerpt) return <TransferEditor excerpt={excerpt} parent={parent} close={close} />
  return <Modal open onClose={close} title={editing ? t('local.transfer') : titleOf(t, session)} closeLabel={t('close')} className="dt-analysis-dialog"
    footer={!editing && <>{excerpt && <Button variant="outline" onClick={editTransfer}>{t('local.transfer')}</Button>}
      {source === 'dsh' && <Button variant="outline" onClick={openOriginal}>{t('analysis.openOriginal')}</Button>}</>}>
    {outcome.error ? <RetryNotice error={outcome.error} onRetry={outcome.retry} />
      : outcome.data ? <Excerpt excerpt={outcome.data} initiallyOpen /> : <LoadingRows />}
  </Modal>
}

function PreviewDialog({ preview, close, confirm }: { preview: AnalysisPreview; close: () => void; confirm: () => void }) {
  const { t } = usePanel()
  const entries = preview.excerpts.flatMap(excerpt => excerpt.entries)
  return <Modal open onClose={close} title={t('analysis.preview')} closeLabel={t('close')} className="dt-analysis-dialog" footer={<>
    <Button variant="outline" onClick={close}>{t('close')}</Button>
    <Button variant="primary" onClick={confirm}>{t('analysis.confirm')}</Button>
  </>}>
    <div className="dt-analysis-preview">
      <p className="dt-analysis-coverage">{t('analysis.shareNotice', preview.model)}</p>
      <p className="dt-hint">{t('analysis.inputSize', {
        chars: entries.reduce((total, item) => total + item.text.length, preview.question.length),
        tools: entries.filter(item => item.kind === 'tool').length,
        partial: preview.excerpts.filter(item => item.partial).length,
      })}</p>
      {preview.question && <p className="dt-analysis-question"><strong>{t('analysis.question')}</strong>{preview.question}</p>}
      {preview.excerpts.map((excerpt, index) => <Excerpt key={identity(excerpt.session)} excerpt={excerpt} initiallyOpen={index === 0} />)}
    </div>
  </Modal>
}

function Report({ report, openDraft, close }: { report: AnalysisReport; openDraft: (prompt: string) => void; close: () => void }) {
  const { t, openSession, notify } = usePanel()
  const [evidence, setEvidence] = useState<{ session: AnalysisSession; entry: Evidence }>()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  const byId = useMemo(() => new Map(report.preview.excerpts.flatMap(({ session, entries }) =>
    entries.map(entry => [entry.id, { session, entry }] as const))), [report.preview.excerpts])
  const selectEvidence = useCallback((id: string) => { setEvidence(byId.get(id)) }, [byId])
  const citations = (ids: readonly string[]) => <div className="dt-analysis-citations">
    {ids.map(id => <ItemButton key={id} variant="outline" size="sm"
      item={id} onAction={selectEvidence}>{t('analysis.evidence', { id })}</ItemButton>)}
  </div>
  const suggestion = report.result.nextStep
  const draftSuggestion = useCallback(() => {
    if (suggestion) openDraft(t('analysis.draftBody', { suggestion: suggestion.text }))
  }, [openDraft, t, suggestion])
  const closeEvidence = useCallback(() => { setEvidence(undefined) }, [])
  const openEvidence = useCallback(() => {
    if (evidence) void openSession(evidence.session.id).catch((failure: unknown) => { notify(errorText(failure)) })
  }, [openSession, evidence, notify])
  return <section className="dt-card dt-analysis-report" aria-labelledby="dt-analysis-report">
    <header className="dt-analysis-heading">
      <div><h2 ref={heading} tabIndex={-1} className="dt-block-title" id="dt-analysis-report">{t('analysis.report')}</h2>
        <p className="dt-hint">{report.sessions.map(session => titleOf(t, session)).join(' · ')}</p></div>
      <Button size="sm" onClick={close}>{t('close')}</Button>
    </header>
    {report.preview.excerpts.some(excerpt => excerpt.partial) && <p className="dt-analysis-coverage">{t('analysis.coverage')}</p>}
    {report.result.retention?.map(item => <div key={item.session} className="dt-analysis-report-group">
      <h3>{report.sessions[item.session - 1]?.title} · {t(`analysis.verdict.${item.verdict}`)}</h3><p>{item.text}</p>{citations(item.evidence)}</div>)}
    {findingKinds.map((kind) => {
      const findings = report.result.findings.filter(finding => finding.kind === kind)
      return findings.length > 0 && <div key={kind} className="dt-analysis-report-group">
        <h3>{t(`analysis.finding.${kind}`)}</h3>
        <ul className="dt-analysis-list">{findings.map((finding, index) => <li key={index} className="dt-analysis-finding">
          {finding.tentative && <Tag tone="warning">{t('analysis.tentative')}</Tag>}
          <p>{finding.text}</p>
          {citations(finding.evidence)}
        </li>)}</ul>
      </div>
    })}
    {suggestion && <div className="dt-analysis-report-group">
      <h3>{t('analysis.nextStep')}</h3><p>{suggestion.text}</p>
      <div className="dt-analysis-heading">
        {citations(suggestion.evidence)}
        <Button variant="outline" onClick={draftSuggestion}>
          {t('analysis.draft')}
        </Button>
      </div>
    </div>}
    {evidence && <Modal open title={t('analysis.evidence', { id: evidence.entry.id })} closeLabel={t('close')}
      onClose={closeEvidence}
      className="dt-analysis-dialog" footer={evidence.session.source === 'dsh' ? <Button variant="outline" onClick={openEvidence}>{t('analysis.openOriginal')}</Button> : undefined}>
      <h3 className="dt-block-title">{titleOf(t, evidence.session)}</h3>
      <SessionMeta session={evidence.session} />
      <Entry entry={evidence.entry} />
    </Modal>}
  </section>
}

/**
 * Show the primary Superagent panel for local history.
 * @param props - DSH catalog, optional selected session, and callback to open a draft.
 */
export function AnalysisPage({ firstSession, firstSessionId, history, openDraft }: AnalysisPageProps) {
  const { t, call } = usePanel()
  const studySessions = useMemo(() => history.ids.flatMap((id): AnalysisSession[] => {
    const item = history.byId[id]
    if (!item || item.blank || item.origin === 'subagent') return []
    return [{ source: 'dsh', id, title: item.title ?? '', updatedAt: item.updatedAt, ...(item.cwd ? { project: item.cwd } : {}) }]
  }), [history])
  const [selected, setSelected] = useState<ReadonlyMap<string, AnalysisSession>>(() => {
    if (firstSession) return new Map([[identity(firstSession), firstSession]])
    if (!firstSessionId) return new Map()
    const item = studySessions.find(session => session.id === firstSessionId)
      ?? { source: 'dsh', id: firstSessionId, title: '', updatedAt: 0 } as const
    return new Map([[identity(item), item]])
  })
  const [model, setModel] = useState<string>()
  const [question, setQuestion] = useState('')
  const [includeTools, setIncludeTools] = useState(true)
  const [reading, setReading] = useState<AnalysisSession>()
  const [preview, setPreview] = useState<AnalysisPreview>()
  const [report, setReport] = useState<AnalysisReport>()
  const [busy, setBusy] = useState<'preview' | 'run' | 'report'>()
  const [failure, setFailure] = useState<string>()
  const models = useLoad(useCallback(() => call('GET models'), [call]))
  const recent = useLoad(useCallback(() => call('GET analysis/reports'), [call]))
  const choices = models.data?.groups.flatMap(group => group.models.map(entry => ({
    provider: group.id, model: entry.id, label: `${entry.name} · ${group.name}`,
  }))) ?? []
  const activeModel = choices.find(choice => modelKey(choice) === (model ?? (models.data ? modelKey(models.data.default) : '')))
  const toggle = useCallback((session: AnalysisSession) => {
    setSelected((current) => {
      const next = new Map(current)
      const key = identity(session)
      if (!next.delete(key) && next.size < MAX_ANALYSIS_SESSIONS) next.set(key, session)
      return next
    })
  }, [])
  const action = useCallback(async (kind: NonNullable<typeof busy>, run: () => Promise<void>) => {
    setFailure(undefined)
    setBusy(kind)
    try { await run() }
    catch (error) { setFailure(errorText(error)) }
    finally { setBusy(undefined) }
  }, [])
  const loadReport = useCallback((id: string) => {
    void action('report', async () => { setReport(await call('GET analysis/reports/:id', { id })) })
  }, [action, call])
  const prepare = useCallback(() => {
    if (!activeModel || !selected.size || busy) return
    void action('preview', async () => {
      setPreview(await call('POST analysis/preview', { body: {
        sessions: [...selected.values()].map(({ source, id }) => ({ source, id })),
        model: { provider: activeModel.provider, model: activeModel.model }, question, includeTools, locale: t('lang') === 'en' ? 'en' : 'zh',
      } }))
    })
  }, [activeModel, selected, busy, action, call, question, includeTools, t])
  const confirm = useCallback(() => {
    if (!preview || busy) return
    setPreview(undefined)
    void action('run', async () => {
      setReport(await call('POST analysis/run', { body: { previewId: preview.id } }))
      recent.retry()
    })
  }, [preview, busy, action, call, recent])

  const closeReport = useCallback(() => { setReport(undefined) }, [])
  const closeReading = useCallback(() => { setReading(undefined) }, [])
  const closePreview = useCallback(() => { setPreview(undefined) }, [])
  return <div className="dt-page">
    <div className="dt-column">
      <main className="dt-main">
        <div className="dt-analysis-title"><h2>{t('analysis.title')}</h2></div>
        {failure && <p className="dt-error" role="alert">{failure}</p>}
        {busy === 'run' && <p className="dt-analysis-coverage" role="status">{t('analysis.pending')}</p>}
        {report && <Report key={report.id} report={report} openDraft={openDraft} close={closeReport} />}
        <div className="dt-analysis-grid">
          <Catalog history={history.phase === 'ready' ? { sessions: studySessions, hasMore: false } : undefined}
            selected={selected} onToggle={toggle} onRead={setReading} />
          <section className="dt-card dt-analysis-scope" aria-labelledby="dt-analysis-scope">
            <div className="dt-analysis-heading">
              <h2 className="dt-block-title" id="dt-analysis-scope">{t('analysis.selection')}</h2>
              <span className="dt-hint">{t('analysis.selected', { count: selected.size })}</span>
            </div>
            {selected.size === 0 ? <p className="dt-hint">{t('analysis.selectionHint')}</p>
              : <ul className="dt-analysis-list">{[...selected.values()].map(session => <li className="dt-analysis-row" key={identity(session)}>
                <div className="dt-analysis-row-copy">
                  <span className="dt-analysis-session-title" title={titleOf(t, session)}>{titleOf(t, session)}</span>
                  <SessionMeta session={session} />
                </div>
                <ItemButton size="sm" icon={<Icon name="close" size={14} />} title={t('analysis.remove', { title: titleOf(t, session) })}
                  aria-label={t('analysis.remove', { title: titleOf(t, session) })} item={session} onAction={toggle} />
              </li>)}</ul>}
            <label className="dt-field">
              <span>{t('analysis.model')}</span>
              <select className="dt-select" title={activeModel?.label} disabled={!models.data} value={activeModel ? modelKey(activeModel) : ''}
                onChange={(event) => { setModel(event.target.value) }}>
                <option value="" disabled>{models.data ? t('analysis.chooseModel') : t('analysis.loading')}</option>
                {choices.map(choice => <option value={modelKey(choice)} key={modelKey(choice)}>{choice.label}</option>)}
              </select>
            </label>
            {activeModel && <p className="dt-hint dt-local-path">{activeModel.label}</p>}
            {models.error && <RetryNotice error={models.error} onRetry={models.retry} />}
            <div className="dt-actions">
              {(['progress', 'failures', 'compare', 'handoff'] as const).map(mode =>
                <ItemButton size="sm" variant="outline" key={mode} disabled={mode === 'compare' && selected.size < 2}
                  item={t(`analysis.prompt.${mode}`)} onAction={setQuestion}>{t(`analysis.quick.${mode}`)}</ItemButton>)}
            </div>
            <label className="dt-field">
              <span>{t('analysis.question')}</span>
              <textarea className="dt-textarea" rows={3} maxLength={MAX_QUESTION_CHARS} value={question}
                placeholder={t('analysis.questionPlaceholder')} onChange={(event) => { setQuestion(event.target.value) }} />
              <span className="dt-hint">{t('analysis.defaultQuestion')}</span>
            </label>
            <label className="dt-analysis-check">
              <input type="checkbox" checked={includeTools} onChange={(event) => { setIncludeTools(event.target.checked) }} />
              {t('analysis.includeTools')}
            </label>
            <Button variant="primary" onClick={prepare} disabled={selected.size === 0 || !activeModel || busy !== undefined}>
              {t(busy === 'preview' ? 'analysis.loading' : 'analysis.preview')}
            </Button>
          </section>
        </div>
        <section className="dt-card dt-analysis-recent" aria-labelledby="dt-analysis-recent">
          <h2 className="dt-block-title" id="dt-analysis-recent">{t('analysis.recent')}</h2>
          {recent.error ? <RetryNotice error={recent.error} onRetry={recent.retry} /> : !recent.data ? <LoadingRows />
            : recent.data.length === 0 ? <p className="dt-hint">{t('analysis.noReports')}</p>
              : <ul className="dt-analysis-list">{recent.data.map(summary => <li key={summary.id} className="dt-analysis-row">
                <ItemButton size="sm" disabled={busy !== undefined} item={summary.id} onAction={loadReport}>
                  {summary.sessions.map(session => titleOf(t, session)).join(' · ')}
                </ItemButton>
                <When at={new Date(summary.createdAt).toISOString()} />
              </li>)}</ul>}
        </section>
      </main>
    </div>
    {reading && <ReadSession session={reading} close={closeReading} />}
    {preview && <PreviewDialog preview={preview} close={closePreview} confirm={confirm} />}
  </div>
}
