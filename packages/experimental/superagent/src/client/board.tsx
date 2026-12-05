/** Workbench home and searchable archive for local tasks and native agent sessions. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { BoardGroup, BoardRow } from '../local/board-types.ts'
import { usePoll } from './api.ts'
import { BoardDetail, progressText } from './board-detail.tsx'
import { Button, Icon, Input, Modal, SegmentedTabs, type IconName } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { PanelNav, PanelTitle, When } from './widgets.tsx'
import { TaskForm, useInstructionDrafts } from './workbench.tsx'

const groups = ['attention', 'working', 'later', 'recent'] as const
const icons: Record<BoardGroup, IconName> = { attention: 'alert', working: 'running', later: 'bookmark', recent: 'clock', archive: 'archive' }
const emptyRows: readonly BoardRow[] = []
const groupSize = 8

function ArchiveSettings({ days, close, reload }: { days: number | null; close: () => void; reload: () => Promise<void> }) {
  const { call, t } = usePanel()
  const [enabled, setEnabled] = useState(days !== null)
  const [value, setValue] = useState(days?.toString() ?? '')
  const count = Number(value)
  const valid = !enabled || (value.trim() !== '' && Number.isInteger(count) && count >= 1 && count <= 3650)
  const save = useAction(() => call('PUT local/board/settings', { body: { days: enabled ? count : null } }), { reload })
  return <Modal open title={t('board.settings')} closeLabel={t('close')} onClose={() => { if (!save.busy) close() }}
    footer={<Button variant="primary" disabled={!valid || save.busy} onClick={async () => { if (await save.run()) close() }}>{t('save')}</Button>}>
    <div className="dt-local-form"><p className="dt-hint">{t('board.scope')}</p>
      <label className="dt-analysis-check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
        {t('board.enable')}</label>
      {enabled && <label className="dt-local-field">{t('board.days')}<Input type="number" min={1} max={3650} step={1} value={value}
        aria-invalid={!valid && !!value} onChange={event => setValue(event.target.value)} /></label>}
      {!valid && value && <p className="dt-error">{t('board.daysRange')}</p>}
      <p className="dt-hint">{t('board.rule')}</p>
    </div>
  </Modal>
}

function RowGroup({ group, rows, selected, choose }: {
  group: BoardGroup
  rows: readonly BoardRow[]
  selected?: string | undefined
  choose: (row: BoardRow) => void
}) {
  const { t } = usePanel()
  const [limit, setLimit] = useState(groupSize)
  if (!rows.length) return null
  return <section className="dt-board-group" aria-labelledby={`dt-board-group-${group}`}>
    <h3 id={`dt-board-group-${group}`}><span className="dt-board-group-icon" data-group={group}><Icon name={icons[group]} /></span>
      {t(`board.${group}`)} <span className="dt-count">{rows.length}</span></h3>
    <ul>{rows.slice(0, limit).map(row => <li key={row.key}>
      <button className="dt-board-row" type="button" aria-pressed={row.key === selected} onClick={() => choose(row)}>
        <strong>{row.title}</strong>{row.at > 0 && <When at={new Date(row.at).toISOString()} />}
        <span className="dt-board-summary">{row.latest ? progressText(t, row.latest) : row.status === 'waiting' ? t('board.nativeWaiting')
          : row.status === 'running' ? t('local.status.running') : [t(`analysis.source.${row.source}`), row.cwd.split(/[\\/]/u).filter(Boolean).at(-1)].filter(Boolean).join(' · ')}</span>
      </button>
    </li>)}</ul>
    {limit < rows.length && <Button size="sm" onClick={() => setLimit(limit + groupSize)}>{t('board.more')}</Button>}
  </section>
}

interface BoardLinks { openChat: () => void; openAnalysis: () => void; openAutomation: () => void }

/**
 * Default Superagent panel with project filtering and the selected conversation's next action.
 * @param links - Navigation to the conversation and existing tools.
 * @returns The workbench or its archive.
 */
export function BoardPage({ openChat, openAnalysis, openAutomation }: BoardLinks) {
  const { call, t } = usePanel()
  const board = usePoll(() => call('GET local/board'), [call], 2000)
  const rows = board.data?.rows ?? emptyRows
  const [tab, setTab] = useState<'home' | 'archive'>('home')
  const [project, setProject] = useState('')
  const [query, setQuery] = useState('')
  const [choice, setChoice] = useState<{ key: string; taskId?: string }>()
  const [detail, setDetail] = useState(false)
  const [modal, setModal] = useState<'new' | 'settings'>()
  const { drafts, edit } = useInstructionDrafts()
  const root = useRef<HTMLDivElement>(null)
  const archived = tab === 'archive'
  const inTab = useMemo(() => rows.filter(row => (row.group === 'archive') === archived), [rows, archived])
  const projects = useMemo(() => [...new Set(inTab.map(row => row.cwd).filter(Boolean))].sort(), [inTab])
  const index = useMemo(() => new TextSearchIndex(inTab, row => ({
    fuzzy: [row.title, t(`analysis.source.${row.source}`)], substring: [row.key, row.cwd, row.latest?.text ?? ''],
  })), [inTab, t])
  const matches = index.search(archived ? query : '').filter(row => !project || row.cwd === project)
  const sections = archived ? ['archive'] as const : groups
  const selected = choice ? matches.find(row => row.key === choice.key || (!!choice.taskId && choice.taskId === row.taskId))
    : sections.map(section => matches.find(row => row.group === section)).find(Boolean)
  useEffect(() => {
    if (selected && (choice?.key !== selected.key || choice.taskId !== selected.taskId))
      setChoice({ key: selected.key, ...(selected.taskId && { taskId: selected.taskId }) })
  }, [choice, selected])
  const choose = (row: BoardRow) => {
    setChoice({ key: row.key, ...(row.taskId && { taskId: row.taskId }) })
    setDetail(true)
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('#dt-board-selected-title')?.focus())
  }
  const changeTab = (next: typeof tab) => { setTab(next); setProject(''); setQuery(''); setChoice(undefined); setDetail(false) }
  const restore = (key: string) => { changeTab('home'); setChoice({ key }); setDetail(true) }
  return <div className="dt-page dt-board" ref={root}><div className="dt-column">
    <header className="dt-head dt-board-head"><PanelTitle title={t('title')} />
      <PanelNav current="board" links={{ chat: openChat, analysis: openAnalysis, automation: openAutomation }} />
      <Button variant="outline" icon={<Icon name="plus" />} onClick={() => setModal('new')}>{t('local.newTask')}</Button>
    </header>
    <SegmentedTabs className="dt-board-tabs" label={t('board.home')} value={tab} onChange={changeTab}
      items={(['home', 'archive'] as const).map(value => ({ value, label: t(value === 'home' ? 'board.current' : 'board.archive'), id: `dt-board-tab-${value}`, panelId: 'dt-board-content' }))} />
    {board.error && <div className="dt-actions"><p className="dt-error" role="alert">{board.error.message}</p>
      <Button size="sm" onClick={() => { void board.reload() }}>{t('analysis.retry')}</Button></div>}
    {!!board.data?.unavailableSources?.length && <p role="status" className="dt-banner">{t('board.catalogUnavailable', {
      sources: board.data.unavailableSources.map(source => t(`analysis.source.${source}`)).join(' · '),
    })}</p>}
    <main id="dt-board-content" role="tabpanel" aria-labelledby={`dt-board-tab-${tab}`} className="dt-board-layout" data-detail={detail && !!selected}>
      <section className="dt-card dt-board-list" aria-labelledby="dt-board-heading">
        <div className="dt-board-list-head"><h2 id="dt-board-heading">{t(archived ? 'board.archive' : 'board.title')}</h2>
          <select className="dt-select" value={project} aria-label={t('board.projects')} onChange={(event) => { setProject(event.target.value); setChoice(undefined); setDetail(false) }}>
            <option value="">{t('analysis.allProjects')}</option>
            {project && !projects.includes(project) && <option value={project}>{project}</option>}
            {projects.map(path => <option key={path} value={path}>{path}</option>)}</select>
        </div>
        {archived && <Input type="search" icon={<Icon name="search" />} placeholder={t('board.search')} aria-label={t('board.search')}
          value={query} onChange={(event) => { setQuery(event.target.value); setChoice(undefined) }} />}
        {(!board.data || board.data.catalog === 'loading') && !board.error && <p role="status" className="dt-hint">{t('board.loadingCatalog')}</p>}
        {sections.map(group => <RowGroup key={group} group={group} rows={matches.filter(row => row.group === group)}
          selected={selected?.key} choose={choose} />)}
        {board.data && board.data.catalog !== 'loading' && !matches.length && <p className="dt-board-empty">
          {t(project || query ? 'board.noMatch' : archived ? 'board.emptyArchive' : 'board.empty')}</p>}
        <footer><Button size="sm" icon={<Icon name="archive" />} disabled={!board.data} onClick={() => setModal('settings')}>{t('board.settings')}</Button></footer>
      </section>
      {selected ? <BoardDetail key={`${selected.key}/${selected.taskId ?? ''}`} row={selected} canShare={!!board.data?.canShareCodex}
        catalogAvailable={board.data?.catalog === 'ready' && (selected.source === 'dsh' || !board.data.unavailableSources?.includes(selected.source))}
        drafts={drafts} edit={edit} restore={restore} reload={board.reload}
        back={() => { setDetail(false); requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('.dt-board-row[aria-pressed=true]')?.focus()) }} />
        : <aside className="dt-card dt-board-placeholder">{t('board.select')}</aside>}
    </main>
    {modal === 'settings' && board.data && <ArchiveSettings days={board.data.days} reload={board.reload} close={() => setModal(undefined)} />}
    {modal === 'new' && <TaskForm defaultSource="codex" canShare={!!board.data?.canShareCodex} close={() => setModal(undefined)} reload={board.reload}
      onSent={(task) => { setQuery(''); setProject(''); setTab('home'); setChoice({ key: task.session ? `${task.session.source}:${task.session.id}` : `task:${task.id}`, taskId: task.id }); setDetail(true) }} />}
  </div></div>
}
