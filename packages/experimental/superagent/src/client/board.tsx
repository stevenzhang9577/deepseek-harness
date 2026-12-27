/** Workbench home and searchable archive for local tasks and native agent sessions. */
import { type ChangeEvent, type ComponentProps, useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { analysisSources, type AnalysisSession } from '../analysis/contracts.ts'
import { boardGroupSize, type BoardGroup, type BoardQuery, type BoardRow, type BoardUpdate } from '../local/board-types.ts'
import { usePoll } from './api.ts'
import { attentionText, BoardDetail, boardStatus, progressText } from './board-detail.tsx'
import { Button, Icon, Input, Modal, SegmentedTabs, type IconName } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { projectName } from './text.ts'
import { When } from './widgets.tsx'
import type { InstructionDrafts } from './instructions.ts'
import { TaskForm, type ProjectFolders } from './workbench.tsx'

const groups = ['attention', 'working', 'later', 'recent'] as const
const icons: Record<BoardGroup, IconName> = { attention: 'alert', working: 'running', later: 'bookmark', recent: 'clock', archive: 'archive' }
const emptyRows: readonly BoardRow[] = []
type BoardTab = 'home' | 'archive'
type Browse = Pick<BoardQuery, 'source' | 'query' | 'project' | 'limits' | 'selected'> & { detail: boolean }
interface BoardNavigation {
  tab: BoardTab
  setTab: (tab: BoardTab) => void
  view: Browse
  update: (patch: Partial<Browse>, target?: BoardTab) => void
  offsets: RefObject<Record<BoardTab, number>>
  width: number | undefined
  setWidth: Dispatch<SetStateAction<number | undefined>>
}
type Snapshot = Omit<Exclude<BoardUpdate, { unchanged: true }>, 'rows'> & { rows: BoardRow[]; scope: string }
const initial = (): Browse => ({ source: '', project: '', query: '', limits: {}, detail: false })

/**
 * Keep independent browsing positions while other panel pages unmount the board.
 * @returns Tab state and list offsets owned by this panel.
 */
export function useBoardNavigation(): BoardNavigation {
  const [tab, setTab] = useState<BoardTab>('home')
  const [views, setViews] = useState(() => ({ home: initial(), archive: initial() }))
  const [width, setWidth] = useState<number>()
  const offsets = useRef({ home: 0, archive: 0 })
  const update = useCallback((patch: Partial<Browse>, target = tab) => {
    setViews(current => ({ ...current, [target]: { ...current[target], ...patch } }))
  }, [tab])
  return { tab, setTab, view: views[tab], update, offsets, width, setWidth }
}

function ArchiveSettings({ days, close, reload }: { days: number | null; close: () => void; reload: () => Promise<void> }) {
  const { call, t } = usePanel()
  const [enabled, setEnabled] = useState(days !== null)
  const [value, setValue] = useState(days?.toString() ?? '')
  const count = Number(value)
  const valid = !enabled || (value.trim() !== '' && Number.isInteger(count) && count >= 1 && count <= 3650)
  const save = useAction(async () => {
    await call('PUT local/board/settings', { body: { days: enabled ? count : null } })
    await reload()
    close()
  })
  const closeSettings = useCallback(() => { if (!save.busy) close() }, [save, close])
  const applySettings = useCallback(() => { void save.run() }, [save])
  const changeDays = useCallback((event: ChangeEvent<HTMLInputElement>) => { setValue(event.target.value) }, [])
  return <Modal open title={t('board.settings')} closeLabel={t('close')} onClose={closeSettings}
    footer={<Button variant="primary" disabled={!valid || save.busy} onClick={applySettings}>{t('save')}</Button>}>
    <div className="dt-local-form"><p className="dt-hint">{t('board.scope')}</p>
      <label className="dt-analysis-check"><input type="checkbox" checked={enabled} onChange={(event) => { setEnabled(event.target.checked) }} />
        {t('board.enable')}</label>
      {enabled && <label className="dt-local-field">{t('board.days')}<Input type="number" min={1} max={3650} step={1} value={value}
        aria-invalid={!valid && !!value} onChange={changeDays} /></label>}
      {!valid && value && <p className="dt-error">{t('board.daysRange')}</p>}
      <p className="dt-hint">{t('board.rule')}</p>
    </div>
  </Modal>
}

function RowGroup({ group, rows, count, more, selected, choose }: {
  group: BoardGroup
  rows: readonly BoardRow[]
  count: number
  more: (group: BoardGroup) => void
  selected?: string | undefined
  choose: (row: BoardRow) => void
}) {
  const { t } = usePanel()
  const loadMore = useCallback(() => { more(group) }, [more, group])
  if (!rows.length) return null
  const summary = (row: BoardRow) => {
    if (row.group === 'attention') return attentionText(t, row)
    const latest = row.latest && (row.latest.kind === 'command' ? t('board.command') : progressText(t, row.latest))
    if (row.projectName || row.group === 'working') return [boardStatus(t, row),
      row.projectName || projectName(row.cwd), t(`analysis.source.${row.source}`), latest].filter(Boolean).join(' · ')
    if (latest) return latest
    if (row.status === 'waiting') return t('board.nativeWaiting')
    return [t(`analysis.source.${row.source}`), projectName(row.cwd)].filter(Boolean).join(' · ')
  }
  return <section className="dt-board-group" aria-labelledby={`dt-board-group-${group}`}>
    <h3 id={`dt-board-group-${group}`}><span className="dt-board-group-icon" data-group={group}><Icon name={icons[group]} /></span>
      {t(`board.${group}`)} <span className="dt-count">{count}</span></h3>
    <ul>{rows.map(row => <li key={row.key}>
      <button className="dt-board-row" type="button" aria-pressed={row.key === selected} onClick={() => { choose(row) }}>
        <strong>{row.title}</strong>{row.at > 0 && <When at={new Date(row.at).toISOString()} />}
        <span className="dt-board-summary">{summary(row)}</span>
      </button>
    </li>)}</ul>
    {rows.length < count && <Button size="sm" onClick={loadMore}>{t('board.more')}</Button>}
  </section>
}

/**
 * Default Superagent panel with project filtering and the selected conversation's next action.
 * @param props - Instructions retained while the panel switches pages.
 * @returns The workbench or its archive.
 */
export function BoardPage({ instructions, navigation, analyze, folders }: {
  instructions: InstructionDrafts
  navigation: BoardNavigation
  analyze: (session: AnalysisSession) => void
  folders: ProjectFolders
}) {
  const { call, t } = usePanel()
  const { view, tab, setTab, update, offsets, width, setWidth } = navigation
  const { query, project, source, selected: choice, detail, limits } = view
  const [modal, setModal] = useState<'new' | 'settings'>()
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const cached = useRef<Snapshot>(undefined)
  const [includeProjects, setIncludeProjects] = useState(false)
  const archived = tab === 'archive'
  const scope = JSON.stringify([tab, query, project, source])
  const board = usePoll(async (): Promise<Snapshot> => {
    const previous = cached.current
    const labels = query.trim() ? Object.fromEntries<string>([
      ...analysisSources.map(name => [name, t(`analysis.source.${name}`)] as const),
      ...(['draft', 'queued', 'running', 'completed', 'failed', 'stopped', 'unknown', 'released'] as const)
        .map(name => [name, t(`local.status.${name}`)] as const),
      ...([...groups, 'archive', 'command', 'message', 'files', 'approval', 'question', 'instruction'] as const)
        .map(name => [name, t(`board.${name}`)] as const),
    ]) : undefined
    const result = await call('POST local/board', { body: { archive: archived, query, project, source, limits,
      selected: choice, includeProjects, labels, revision: previous?.revision } })
    if ('unchanged' in result && previous) return previous.scope === scope ? previous : { ...previous, scope }
    if ('unchanged' in result) throw new Error(t('board.refreshFailed'))
    const rows = result.rows.map((item) => {
      if (typeof item !== 'number') return item
      const row = previous?.rows[item]
      if (!row) throw new Error(t('board.refreshFailed'))
      return row
    })
    const page = { ...result, rows, scope }
    cached.current = page
    return page
  }, [call, scope, limits, includeProjects, t], archived ? 30_000 : 2000)
  const data = board.data?.scope === scope ? board.data : undefined
  const projects = board.data?.projects ?? []
  const matches = Map.groupBy(data?.rows ?? emptyRows, row => row.group)
  const sections = archived ? ['archive'] as const : groups
  const selected = sections.map(section => matches.get(section)?.find(row => choice
    ? row.key === choice.key || (!!choice.taskId && choice.taskId === row.taskId) : !query.trim())).find(Boolean)
  useEffect(() => {
    if (selected && (choice?.key !== selected.key || choice.taskId !== selected.taskId))
      update({ selected: { key: selected.key, taskId: selected.taskId } })
  }, [choice, selected, update])
  useLayoutEffect(() => {
    if (list.current && data) list.current.scrollTop = offsets.current[tab]
  }, [tab, data?.scope, offsets, detail])
  const previousSelection = useRef<BoardRow>(undefined)
  useLayoutEffect(() => {
    const previous = previousSelection.current
    previousSelection.current = selected
    if (previous && selected && previous.key === selected.key && previous.group !== selected.group && list.current?.clientHeight) {
      list.current.querySelector('.dt-board-row[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
    }
  }, [selected])
  const filter = useCallback((patch: Partial<Browse>) => {
    offsets.current[tab] = 0
    update({ limits: {}, detail: false, ...patch })
  }, [offsets, tab, update])
  const choose = useCallback((row: BoardRow) => {
    update({ selected: { key: row.key, taskId: row.taskId }, detail: true })
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('#dt-board-selected-title')?.focus({ preventScroll: true }))
  }, [update])
  const restore = useCallback((key: string, taskId?: string) => {
    offsets.current.home = 0
    update({ ...initial(), selected: { key, taskId }, detail: true }, 'home')
    setTab('home')
  }, [offsets, update, setTab])
  const resize = (pixels: number) => { setWidth(Math.max(300, Math.min(600, pixels))) }
  const more = useCallback((group: BoardGroup) => {
    update({ limits: { ...limits, [group]: (limits[group] ?? boardGroupSize) + boardGroupSize } })
  }, [limits, update])
  const searchLabel = t(archived ? 'board.search' : 'board.searchCurrent')
  const changeTab = useCallback((next: BoardTab) => { setTab(next) }, [setTab])
  const createTask = useCallback(() => { setModal('new') }, [])
  const retryBoard = useCallback(() => { void board.reload() }, [board])
  const configureArchive = useCallback(() => { setModal('settings') }, [])
  const searchBoard = useCallback((event: ChangeEvent<HTMLInputElement>) => { filter({ query: event.target.value }) }, [filter])
  const clearFilters = useCallback(() => {
    filter({ query: '', project: '', source: '' }); root.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
  }, [filter])
  const backToRows = useCallback(() => {
    update({ detail: false }); requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('.dt-board-row[aria-pressed=true]')?.focus())
  }, [update])
  const closeModal = useCallback(() => { setModal(undefined) }, [])
  const taskSent = useCallback<NonNullable<ComponentProps<typeof TaskForm>['onSent']>>((task) => { restore(task.session ? `${task.session.source}:${task.session.id}` : `task:${task.id}`, task.id) }, [restore])
  return <div className="dt-page dt-board" ref={root}><div className="dt-column">
    <div className="dt-board-controls">
      <SegmentedTabs className="dt-board-tabs" label={t('board.home')} value={tab} onChange={changeTab}
        items={(['home', 'archive'] as const).map(value => ({ value, label: t(value === 'home' ? 'board.current' : 'board.archive'), id: `dt-board-tab-${value}`, panelId: 'dt-board-content' }))} />
      <Button variant="outline" icon={<Icon name="plus" />} onClick={createTask}>{t('local.newTask')}</Button>
    </div>
    {board.error && <div className="dt-actions"><p className="dt-error" role="alert">{board.error.message}</p>
      <Button size="sm" onClick={retryBoard}>{t('analysis.retry')}</Button></div>}
    {!!board.data?.unavailableSources.length && <p role="status" className="dt-banner">{t('board.catalogUnavailable', {
      sources: board.data.unavailableSources.map(source => t(`analysis.source.${source}`)).join(' · '),
    })}</p>}
    <main id="dt-board-content" role="tabpanel" aria-labelledby={`dt-board-tab-${tab}`} className="dt-board-layout" data-detail={detail && !!selected}
      style={width ? { '--dt-board-width': `${width}px` } as React.CSSProperties : undefined}>
      <section className="dt-card dt-board-list" aria-labelledby="dt-board-heading">
        <div className="dt-board-list-head"><h2 id="dt-board-heading">{t(archived ? 'board.archive' : 'board.title')}</h2>
          <Button size="sm" icon={<Icon name="archive" />} disabled={!board.data} onClick={configureArchive}>{t('board.settings')}</Button>
          <Input type="search" icon={<Icon name="search" />} placeholder={searchLabel} aria-label={searchLabel} maxLength={500}
            value={query} onChange={searchBoard} />
          <select className="dt-select" value={project} aria-label={t('board.projects')} onFocus={() => { setIncludeProjects(true) }}
            onChange={(event) => { filter({ project: event.target.value, selected: undefined }) }}>
            <option value="">{t('analysis.allProjects')}</option>
            {project && !projects.includes(project) && <option value={project}>{project}</option>}
            {projects.map(path => <option key={path} value={path}>{path}</option>)}</select>
          <select className="dt-select" value={source} aria-label={t('board.agents')}
            onChange={(event) => { filter({ source: analysisSources.find(item => item === event.target.value) ?? '', selected: undefined }) }}>
            <option value="">{t('board.agents')}</option>
            {analysisSources.map(item => <option key={item} value={item}>{t(`analysis.source.${item}`)}</option>)}
          </select>
        </div>
        <div className="dt-board-scroll" key={tab} ref={list} onScroll={(event) => {
          if (data && event.currentTarget.clientHeight) offsets.current[tab] = event.currentTarget.scrollTop
        }}>
          {(!board.data || board.data.catalog === 'loading') && !board.error &&
            <p role="status" className="dt-hint">{t('board.loadingCatalog')}</p>}
          {sections.map(group => <RowGroup key={group} group={group} rows={matches.get(group) ?? emptyRows}
            count={data?.counts[group] ?? 0} more={more} selected={selected?.key} choose={choose} />)}
          {data && data.catalog !== 'loading' && !matches.size && <div className="dt-actions">
            <p role="status" className="dt-board-empty">
              {t(project || query || source ? 'board.noMatch' : archived ? 'board.emptyArchive' : 'board.empty')}</p>
            {(project || query || source) && <Button size="sm" variant="outline" onClick={clearFilters}>{t('board.clearFilters')}</Button>}
          </div>}
        </div>
      </section>
      <div className="dt-board-divider" role="separator" aria-orientation="vertical" aria-label={t('board.resize')} tabIndex={0}
        aria-valuemin={300} aria-valuemax={600} aria-valuenow={width ?? 400}
        onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId) }}
        onPointerMove={(event) => {
          const layout = event.currentTarget.parentElement
          if (layout && event.currentTarget.hasPointerCapture(event.pointerId))
            resize(event.clientX - layout.getBoundingClientRect().left)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const column = event.currentTarget.previousElementSibling
          if (column) resize(column.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? -20 : 20))
        }} onDoubleClick={() => { setWidth(undefined) }} />
      {selected ? <BoardDetail key={`${selected.key}/${selected.taskId ?? ''}`} row={selected} canShare={!!board.data?.canShareCodex}
        catalogAvailable={board.data?.catalog === 'ready' && (selected.source === 'dsh' || !board.data.unavailableSources.includes(selected.source))}
        instructions={instructions} restore={restore} reload={board.reload} analyze={analyze}
        back={backToRows} />
        : matches.size > 0 && <aside className="dt-card dt-board-placeholder">{t('board.select')}</aside>}
    </main>
    {modal === 'settings' && board.data && <ArchiveSettings days={board.data.days} reload={board.reload} close={closeModal} />}
    {modal === 'new' && <TaskForm defaultSource="codex" canShare={!!board.data?.canShareCodex} close={closeModal}
      reload={board.reload} folders={{ ...folders, paths: [...new Set([...folders.paths, ...projects])] }}
      onSent={taskSent} />}
  </div></div>
}
