/** Local chat, native handoff, and recent task receipts in the Superagent panel. */
import { useCallback, type ChangeEvent, type ComponentProps, Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { analysisSources as providers, type AnalysisSession, type ExternalSource } from '../analysis/contracts.ts'
import { codexThreadLink } from '../local/board-types.ts'
import { handoffSchema, LOCAL_PROMPT_LIMIT, LOCAL_TITLE_LIMIT, type LocalDraft, type LocalHandoff, type LocalMessage, type LocalQuestion, type LocalTask, type LocalTaskView } from '../local/contracts.ts'
import { usePoll } from './api.ts'
import type { InstructionDrafts } from './instructions.ts'
import { Button, Input, ItemButton, Modal, Switch } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { MarkdownLite } from './widgets.tsx'
import { ReadSession, useExternalCatalog, useSessionMatches } from './analysis.tsx'
import { projectName } from './text.ts'
type Provider = typeof providers[number]
type FolderListing = Awaited<ReturnType<UiWorkspace['listDirectory']>>

/** Local Workspace paths and directory selection through Desktop or Web. */
export interface ProjectFolders {
  paths: readonly string[]
  open: () => Promise<string | null | FolderListing>
  list: (path: string) => Promise<FolderListing>
}

/** Reuse the request ID while retrying the same owner action. */
function requestKey(reference: { current: { key: string; id: string } | undefined }, key: string): string {
  if (reference.current?.key !== key) reference.current = { key, id: randomUUID() }
  return reference.current.id
}

/** Owner-reviewed native writer selection. */
export function Handoff({ source, value, onChange, canShare, savedOnly = false }: {
  source: ExternalSource
  value: LocalHandoff | undefined
  onChange: (next: LocalHandoff | undefined) => void
  canShare: boolean
  savedOnly?: boolean
}) {
  const { t } = usePanel()
  return <label className="dt-local-field">
    <span>{t('local.handoff')}</span>
    <select className="dt-select" value={value ?? ''} onChange={(event) => {
      onChange(handoffSchema.safeParse(event.target.value).data)
    }}>
      <option value="">{t('local.chooseHandoff')}</option>
      <option value="closed">{t('local.closed')}</option>
      {!savedOnly && source === 'codex' && canShare && <option value="shared">{t('local.shared')}</option>}
      {!savedOnly && source === 'claude' && <option value="claude-background">{t('local.claudeBackground')}</option>}
    </select>
    <span className="dt-hint">{t(savedOnly ? 'board.resumeHint' : source === 'agy' ? 'local.agyHandoff' : source === 'codex' ? 'local.codexHandoff'
      : value === 'claude-background' ? 'local.claudeBackgroundHandoff' : 'local.claudeHandoff')}</span>
  </label>
}

function SessionPicker({ source, selected, select }: {
  source: ExternalSource
  selected: string
  select: (id: string) => void
}) {
  const { t } = usePanel()
  const [filter, setFilter] = useState('')
  const [visible, setVisible] = useState(20)
  const { data, error, retry } = useExternalCatalog(source, filter)
  const sessions = useSessionMatches(data?.sessions, filter)
  const chosen = data?.sessions.find(session => session.id === selected)
  const options = sessions.slice(0, visible)
  const filterSessions = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    select('')
    setFilter(event.target.value)
    setVisible(20)
  }, [select])
  const resetFilter = useCallback(() => { select(''); setFilter(''); setVisible(20) }, [select])
  const showMore = useCallback(() => { setVisible(count => count + 20) }, [])
  return <div className="dt-local-field">
    <label className="dt-local-field"><span>{t('local.pickSession')}</span>
      <Input type="search" placeholder={t('local.sessionSearch')} value={chosen ? chosen.title || chosen.id : filter}
        onChange={filterSessions} /></label>
    {selected ? <div className="dt-actions"><span className="dt-local-path">{chosen?.project} · {selected}</span>
      <Button size="sm" onClick={resetFilter}>{t('local.changeSession')}</Button></div>
      : <div className="dt-session-options">{options.map(session => <ItemButton key={session.id} size="sm"
        item={session.id} onAction={select}>{session.title || session.id} · {session.project} · {session.id}</ItemButton>)}</div>}
    {!selected && sessions.length > visible && <Button size="sm" onClick={showMore}>{t('analysis.more')}</Button>}
    {!selected && data?.hasMore && <p className="dt-hint">{t('analysis.catalogPartial')}</p>}
    {error ? <div className="dt-actions"><p role="alert" className="dt-error">{error}</p>
      <Button size="sm" onClick={retry}>{t('analysis.retry')}</Button></div>
      : !data ? <p role="status" className="dt-hint">{t('loading')}</p>
        : !options.length && <p className="dt-hint">{t('local.noSessions')}</p>}
  </div>
}

/** Owner form for starting or resuming a native task. */
export function TaskForm({ existing, initialPrompt, canShare, close, reload, defaultSource, fromBoard, onSent, folders }: {
  folders?: ProjectFolders
  existing?: AnalysisSession | undefined
  initialPrompt?: string | undefined
  canShare: boolean
  close: () => void
  reload: () => Promise<void>
  defaultSource?: Provider
  fromBoard?: { sharedTurnId?: string; write: boolean }
  onSent?: (receipt: LocalTask) => void
}) {
  const { call, t } = usePanel()
  const [source, setSource] = useState<Provider>(existing?.source ?? defaultSource ?? 'dsh')
  const [resuming, setResuming] = useState(existing !== undefined)
  const [cwd, setCwd] = useState(existing?.project ?? '')
  const folderList = useId()
  const [listing, setListing] = useState<FolderListing>()
  const pick = useAction(async (path?: string) => {
    if (!folders) return
    const result = await (path ? folders.list(path) : folders.open())
    if (typeof result === 'string') setCwd(result)
    else if (result) setListing(result)
  })
  const [sessionId, setSessionId] = useState(existing?.id ?? '')
  const [prompt, setPrompt] = useState(initialPrompt ?? '')
  const [handoff, setHandoff] = useState<LocalHandoff | undefined>(fromBoard?.sharedTurnId ? 'shared' : undefined)
  const [write, setWrite] = useState(fromBoard?.write ?? false)
  const [includeDiff, setDiff] = useState(false)
  const locked = existing !== undefined && (initialPrompt !== undefined || !!fromBoard)
  const request = useRef<{ key: string; id: string }>(undefined)
  const access = source === 'agy' ? 'agy-native' as const : write ? 'workspace-write' as const : 'read-only' as const
  const resumeSource = resuming && source !== 'dsh' ? source : undefined
  const draft: LocalDraft = {
    target: resumeSource ? { kind: 'resume', source: resumeSource, id: sessionId, access }
      : { kind: 'new', source, cwd: cwd.trim(), access },
    prompt: prompt.trim(), ...(includeDiff && { includeDiff }),
  }
  const missing = resumeSource && !sessionId ? 'local.pickSession' : resumeSource && !handoff ? 'local.chooseHandoff'
    : !resumeSource && !cwd.trim().startsWith('/') ? 'local.projectRequired' : !draft.prompt ? 'local.promptRequired' : undefined
  const ready = !missing && !pick.busy && !listing
  const send = useAction(async () => {
    const body = { ...draft, ...(resumeSource && handoff && { handoff }),
      ...(fromBoard?.sharedTurnId && { expectedTurnId: fromBoard.sharedTurnId }) }
    const receipt = await call('POST local/tasks', { body: { ...body, id: requestKey(request, JSON.stringify(body)) } })
    onSent?.(receipt)
  }, { reload })
  const submit = async () => { if (ready && await send.run()) close() }
  const changeSource = (next: Provider) => {
    setSource(next)
    setWrite(false)
    if (next === 'dsh') setResuming(false)
    setSessionId('')
    setHandoff(undefined)
  }
  const closeDialog = useCallback(() => { if (!send.busy) close() }, [send, close])
  const submitTask = useCallback(() => { void submit() }, [submit])
  const selectSession = useCallback<NonNullable<ComponentProps<typeof SessionPicker>['select']>>((id) => {
    setSessionId(id); setHandoff(undefined)
  }, [])
  const changeCwd = useCallback((event: ChangeEvent<HTMLInputElement>) => { setCwd(event.target.value) }, [])
  const browseFolders = useCallback(() => { void pick.run() }, [pick])
  const chooseFolder = useCallback(() => {
    if (listing) setCwd(listing.path)
    setListing(undefined)
  }, [listing])
  const closePicker = useCallback(() => { setListing(undefined) }, [])
  const browsePath = useCallback((path: string) => { void pick.run(path) }, [pick])
  return <Modal open onClose={closeDialog} title={t(fromBoard?.sharedTurnId ? 'board.join' : fromBoard ? 'board.resume' : locked ? 'local.returnResult' : existing ? 'local.continueTask' : 'local.newTask')}
    closeLabel={t('close')} footer={<Button variant="primary" disabled={!ready || send.busy} onClick={submitTask}>
      {t(fromBoard?.sharedTurnId ? 'board.join' : 'local.dispatch')}
    </Button>}>
    <form className="dt-local-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <div className="dt-local-pair">
        <label className="dt-local-field"><span>{t('local.provider')}</span>
          <select className="dt-select" aria-label={t('local.provider')} value={source} disabled={locked} onChange={(event) => {
            const next = providers.find(provider => provider === event.target.value)
            if (next) changeSource(next)
          }}>
            {providers.map(provider => <option key={provider} value={provider}>{t(`analysis.source.${provider}`)}</option>)}
          </select>
        </label>
        <label className="dt-local-field"><span>{t('local.mode')}</span>
          <select className="dt-select" value={resuming ? 'resume' : 'new'} disabled={locked || pick.busy || !!listing} onChange={(event) => {
            setResuming(event.target.value === 'resume'); setHandoff(undefined)
          }}>
            <option value="new">{t('local.new')}</option>
            {source !== 'dsh' && <option value="resume">{t('local.resume')}</option>}
          </select>
        </label>
      </div>
      {resumeSource ? <>
        {locked ? <p className="dt-hint dt-local-path">{existing.title} · {t('local.transferSource', { source: t(`analysis.source.${resumeSource}`), id: sessionId })}</p> : <SessionPicker key={resumeSource} source={resumeSource} selected={sessionId} select={selectSession} />}
        {fromBoard?.sharedTurnId ? <p className="dt-hint">{t('board.joinHint')} · {t('local.inherited')}</p>
          : <Handoff source={resumeSource} value={handoff} onChange={setHandoff} canShare={canShare} savedOnly={!!fromBoard} />}
      </> : <div className="dt-local-field">
        <label htmlFor={`${folderList}-path`}>{t('local.project')}</label>
        <div className="dt-folder-select">
          <Input id={`${folderList}-path`} list={folderList} value={cwd} maxLength={4096} onChange={changeCwd} />
          {folders && <Button variant="outline" disabled={pick.busy || !!listing}
            onClick={browseFolders}>{t('local.browse')}</Button>}
        </div>
        <datalist id={folderList}>{folders?.paths.map(path => <option key={path} value={path} />)}</datalist>
        {listing && <div className="dt-local-field">
          <div className="dt-actions">{listing.crumbs.map(crumb => <ItemButton size="sm" key={crumb.path} disabled={pick.busy}
            item={crumb.path} onAction={browsePath}>{crumb.name}</ItemButton>)}</div>
          <div className="dt-session-options">{listing.entries.filter(entry => !entry.hidden).map(entry =>
            <ItemButton key={entry.path} size="sm" disabled={pick.busy} item={entry.path} onAction={browsePath}>{entry.name}</ItemButton>)}</div>
          {listing.truncated && <p className="dt-hint">{t('local.folderLimit')}</p>}
          <div className="dt-actions">
            <Button variant="outline" disabled={pick.busy} onClick={chooseFolder}>
              {t('local.useFolder')}</Button>
            <Button disabled={pick.busy} onClick={closePicker}>{t('cancel')}</Button>
          </div>
        </div>}
        {folders && !listing && <div className="dt-actions">{folders.paths.slice(0, 4).map(path => <ItemButton size="sm" key={path} title={path}
          item={path} onAction={setCwd}>{projectName(path)}</ItemButton>)}</div>}
      </div>}
      <label className="dt-local-field"><span>{t('local.permissions')}</span>
        {source === 'agy' ? <span className="dt-hint">{t('local.agyPermissions')}</span> : <select className="dt-select" value={write ? 'write' : 'read'} disabled={handoff === 'shared'}
          onChange={(event) => { setWrite(event.target.value === 'write') }}>
          <option value="read">{t('local.readOnly')}</option>
          <option value="write">{t('local.write')}</option>
        </select>}
      </label>
      <label className="dt-analysis-check">
        <input type="checkbox" checked={includeDiff} onChange={(event) => { setDiff(event.target.checked) }} />
        {t('local.diff')}
      </label>
      <label className="dt-local-field"><span>{t('local.prompt')}</span>
        <textarea className="dt-textarea" value={prompt} maxLength={LOCAL_PROMPT_LIMIT} rows={4}
          onChange={(event) => { setPrompt(event.target.value) }} />
      </label>
      {missing && <p className="dt-hint" role="status">{t(missing)}</p>}
    </form>
  </Modal>
}

const taskName = (task: LocalTask) => task.title && task.title.length <= LOCAL_TITLE_LIMIT
  ? task.title : task.prompt.split(/[\n。！？]|(?<=[.!?])\s/u)[0] || task.prompt

function pendingDecision(taskId: string, view: LocalTaskView) {
  if (view.questions?.some(item => item.taskId === taskId)) return 'board.question'
  if (view.approvals.some(item => item.taskId === taskId)) return 'board.approval'
  return undefined
}

function indexTasks(tasks: readonly LocalTask[]) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const children = Map.groupBy(tasks, task => task.transfer?.parentId ?? task.managed?.parentId)
  const notes = Map.groupBy(tasks.filter(task => task.status === 'forwarded'), task => task.forwardedTo)
  const linked = (roots: readonly string[]) => {
    const found = new Set(roots)
    const results: LocalTask[] = []
    for (const id of found) {
      const item = byId.get(id)
      if (item?.status === 'forwarded') {
        if (item.forwardedTo) found.add(item.forwardedTo)
      } else if (item) results.push(item)
      for (const child of children.get(id) ?? []) found.add(child.id)
    }
    return results
  }
  return { byId, notes, linked }
}

/** Full task receipt, reviewed dispatch and handoff actions. */
export function TaskCard({ task, view, reload, direct, resume, inspect, board = false, linked = false, notes }: {
  board?: boolean
  linked?: boolean
  notes?: readonly LocalTask[]
  task: LocalTask
  view: LocalTaskView
  reload: () => Promise<void>
  direct?: (id: string) => void
  resume: (session: AnalysisSession, prompt?: string) => void
  inspect?: (task: LocalTask, transfer: boolean) => void
}) {
  const { call, notify, t } = usePanel()
  const [review, setReview] = useState(false)
  const [details, setDetails] = useState(false)
  const [prompt, setPrompt] = useState(task.prompt)
  const [destination, setDestination] = useState('')
  const [returnText, setReturnText] = useState<string>()
  const returnId = useRef<{ key: string; id: string }>(undefined)
  const returnToDsh = useAction(async () => {
    if (!returnText?.trim()) return
    await call('POST local/tasks/:id/return', { id: task.id, body: { text: returnText.trim(), requestId: requestKey(returnId, returnText) } })
    setReturnText(undefined)
  })
  const [handoff, setHandoff] = useState<LocalHandoff>()
  const control = view.controls.find(item => item.id === task.id)
  const related = task.status === 'draft' && review ? view.tasks.filter(other => other.status === 'running' && other.cwd === task.cwd &&
    other.target.source === task.target.source && (task.target.kind === 'new' || task.target.id === other.session?.id)) : []
  const candidates = task.includeDiff ? [] : related.filter(other => other.target.access === task.target.access &&
    view.controls.some(item => item.id === other.id && item.canSteer && !item.shared))
  const chooseDestination = related.length > 0 || destination !== ''
  const separate = destination === 'separate'
  const append = destination !== '' && !separate
  const dispatch = useAction(() => append ? call('POST local/tasks/:id/append', { id: task.id, body: { to: destination, prompt } })
    : call('POST local/tasks/:id/dispatch', { id: task.id, body: { prompt, ...(separate ? { separate: true } : handoff && { handoff }) } }), { reload })
  const stop = useAction(() => call('POST local/tasks/:id/stop', { id: task.id }), { reload })
  const release = useAction(() => call('POST local/tasks/:id/release', { id: task.id }), { reload })
  const openCodex = useAction(async () => {
    try { await call('POST local/tasks/:id/open-codex', { id: task.id }) }
    catch (error) { setDetails(true); throw error }
  })
  const copyLink = useAction(async (link: string) => {
    try { await navigator.clipboard.writeText(link) }
    catch { throw new Error(t('local.copyLinkFailed')) }
    notify(t('copied'))
  })
  const session = task.session
  const threadLink = codexThreadLink(task)
  const canOpenCodex = threadLink && view.canOpenCodex
  const canStop = control?.canStop ?? (task.status === 'queued')
  const project = task.managed?.projectName ?? projectName(task.cwd)
  const ready = !!prompt.trim() && (chooseDestination ? separate || candidates.some(item => item.id === destination)
    : task.target.kind === 'new' || handoff !== undefined)
  const sendDraft = async () => { if (await dispatch.run()) setReview(false) }
  const source = t(`analysis.source.${task.target.source}`)
  const response = task.response
  const latest = response?.trim().split(/\n\s*\n/u).at(-1)
  const origin = task.transfer?.from
  const appended = notes ?? view.tasks.filter(other => other.status === 'forwarded' && other.forwardedTo === task.id)
  const compact = !board && !linked && (task.status === 'completed' || task.status === 'stopped' || task.status === 'released')
  const inspectSession = useCallback(() => { inspect?.(task, false) }, [inspect, task])
  const openCodexSession = useCallback(() => { void openCodex.run() }, [openCodex])
  const transferSession = useCallback(() => { inspect?.(task, true) }, [inspect, task])
  const copyThreadLink = useCallback(() => { if (threadLink) void copyLink.run(threadLink) }, [copyLink, threadLink])
  const reviewDraft = useCallback(() => { setPrompt(task.prompt); setDestination(''); setReview(true) }, [task])
  const stopTask = useCallback(() => { void stop.run() }, [stop])
  const prepareReturn = useCallback(() => {
    if (!response || !origin) return
    const files = task.artifacts?.length ? `\n\n${t('local.artifacts')}\n${task.artifacts.join('\n')}` : ''
    const text = (t('local.returnText', { source, result: response.slice(-9000) }) + files).slice(0, LOCAL_PROMPT_LIMIT)
    if (origin.source === 'dsh') setReturnText(text)
    else resume({ ...origin, title: '', project: task.cwd, updatedAt: 0 }, text)
  }, [task, t, source, response, origin, resume])
  const steerTask = useCallback(() => { direct?.(task.id) }, [direct, task])
  const releaseSession = useCallback(() => { void release.run() }, [release])
  const resumeSession = useCallback(() => { if (session) resume(session) }, [resume, session])
  const closeReturn = useCallback(() => { if (!returnToDsh.busy) setReturnText(undefined) }, [returnToDsh])
  const sendReturn = useCallback(() => { void returnToDsh.run() }, [returnToDsh])
  const closeReview = useCallback(() => { if (!dispatch.busy) setReview(false) }, [dispatch])
  const dispatchDraft = useCallback(() => { void sendDraft() }, [sendDraft])
  const sessionActions = <>
    {inspect && session && <Button size="sm" onClick={inspectSession}>{t('local.original', { source })}</Button>}
    {canOpenCodex && <Button size="sm" disabled={openCodex.busy} onClick={openCodexSession}>{t('local.openCodex')}</Button>}
    {inspect && session && task.status !== 'draft' && task.status !== 'forwarded' && <Button size="sm" onClick={transferSession}>{t('local.transfer')}</Button>}
  </>
  const fullDetails = <><p>{task.cwd}</p><p className="dt-local-content">{task.prompt}</p>
    {threadLink ? <div className="dt-actions"><code>{threadLink}</code>
      <Button size="sm" disabled={copyLink.busy} onClick={copyThreadLink}>{t('local.copyCodexLink')}</Button>
    </div> : session && <code>{session.id}</code>}
    {origin && <p>{t('local.transferSource', { source: t(`analysis.source.${origin.source}`), id: origin.id })}</p>}
    {task.separateFrom && <p>{t('local.separateOrigin', { id: task.separateFrom.id })}</p>}
    {task.response && <div className="dt-local-output"><MarkdownLite text={task.response} /></div>}
    {(linked || compact) && session && <div className="dt-actions">{sessionActions}</div>}</>
  const receipt = <>{!board && <div className="dt-local-task-head">
    <strong className="dt-local-task-title" title={taskName(task)}>{taskName(task)}</strong>
    <span className="dt-hint">{t(pendingDecision(task.id, view) ?? `local.status.${task.status}`)}</span>
  </div>}
  <p className="dt-hint dt-local-path" title={task.cwd}>{source} · {project} · {
    t(task.sharedAccess || control?.shared ? 'local.inherited' : task.target.access === 'agy-native' ? 'local.agyAccess' : task.target.access === 'read-only' ? 'local.readOnly' : 'local.write')}</p>
  {!board && task.failure && <p className="dt-error" role="status">{t(`local.error.${task.failure}`)}</p>}
  {latest && !details && <p className="dt-local-task-title">{latest}</p>}
  {!!task.artifacts?.length && <div className="dt-local-fields">{t('local.artifacts')}<ul>{task.artifacts.map(file => <li key={file}><code>{file}</code></li>)}</ul></div>}
  {appended.length > 0 && <details className="dt-local-fields"><summary>{t('local.appendedNotes', { count: appended.length })}</summary>
    <ul>{appended.map(note => <li key={note.id} className="dt-local-content">{note.prompt}</li>)}</ul></details>}
  {board ? fullDetails : <details className="dt-local-fields" open={details} onToggle={(event) => { setDetails(event.currentTarget.open) }}>
    <summary>{t('local.taskDetails')}</summary>{details && fullDetails}</details>}</>
  const result = <>
    {!board && receipt}
    {(!board || task.status === 'draft' || (origin && response && task.status === 'completed') || canOpenCodex || canStop || control?.shared) && <div className="dt-actions">
      {task.status === 'draft' && <>
        <Button size="sm" variant="primary" onClick={reviewDraft}>{t('local.viewPrompt')}</Button>
        <Button size="sm" disabled={stop.busy} onClick={stopTask}>{t('local.dismissDraft')}</Button>
      </>}
      {!linked && !compact && sessionActions}
      {origin && response && task.status === 'completed' && <Button size="sm" onClick={prepareReturn}>{t('local.returnResult')}</Button>}
      {direct && control?.canSteer && <Button size="sm" variant="outline" onClick={steerTask}>{t('local.direct')}</Button>}
      {canStop && <Button size="sm" disabled={stop.busy} onClick={stopTask}>{t(task.status === 'queued' ? 'local.cancelQueued' : 'local.stop')}</Button>}
      {control?.shared && <Button size="sm" disabled={release.busy} onClick={releaseSession}>{t('local.release')}</Button>}
      {!board && session && session.source !== 'dsh' && task.status !== 'running' && task.status !== 'queued' && task.status !== 'draft' && task.status !== 'forwarded' &&
        <Button size="sm" variant="outline" onClick={resumeSession}>{t('local.continueTask')}</Button>}
    </div>}
    {board && task.status !== 'draft' && <details className="dt-local-fields" open={details}
      onToggle={(event) => { setDetails(event.currentTarget.open) }}>
      <summary>{t('local.taskDetails')}</summary>{details && receipt}</details>}
    {returnText !== undefined && origin && <Modal open title={t('local.returnResult')} closeLabel={t('close')}
      description={t('local.returnNotice', { id: origin.id })} onClose={closeReturn}
      footer={<Button variant="primary" disabled={returnToDsh.busy || !returnText.trim()} onClick={sendReturn}>{t('local.send')}</Button>}>
      <label className="dt-local-field">{t('local.prompt')}<textarea className="dt-textarea" rows={6} maxLength={LOCAL_PROMPT_LIMIT}
        value={returnText} onChange={(event) => { setReturnText(event.target.value) }} /></label></Modal>}
    {task.status === 'draft' && !control && <Modal open={review} closeLabel={t('close')}
      onClose={closeReview} title={t('local.viewPrompt')} description={t('local.reviewPrompt')}
      footer={<Button variant="primary" disabled={!ready || dispatch.busy} onClick={dispatchDraft}>
        {t(append ? 'local.append' : separate ? 'local.separate' : 'local.dispatch')}
      </Button>}>
      <div className="dt-local-form">
        <p className="dt-hint dt-local-path">{t(`analysis.source.${task.target.source}`)} · {task.cwd} · {
          t(task.target.access === 'agy-native' ? 'local.agyPermissions' : task.target.access === 'read-only' ? 'local.readOnly' : 'local.write')
        }</p>
        {session && <p className="dt-hint dt-local-path">{session.title} · {session.id}</p>}
        <label className="dt-local-field">{t('local.prompt')}<textarea className="dt-textarea" value={prompt} rows={5} maxLength={LOCAL_PROMPT_LIMIT}
          onChange={(event) => { setPrompt(event.target.value) }} /></label>
        {chooseDestination && <label className="dt-local-field">{t('local.related')}<select className="dt-select" value={destination}
          onChange={(event) => { setDestination(event.target.value) }}><option value="">{t('local.chooseDestination')}</option>
          {candidates.map(other => <option key={other.id} value={other.id}>{t('local.appendTo', { title: taskName(other) })}</option>)}
          <option value="separate">{t('local.separate')}</option>
          {append && !candidates.some(item => item.id === destination) && <option value={destination}>{t('local.error.staleTurn')}</option>}
        </select></label>}
        {separate && <p className="dt-hint">{t('local.separateNotice')}</p>}
        {task.includeDiff && <p className="dt-hint">{t('local.diff')}</p>}
        {!chooseDestination && task.target.kind === 'resume' && <Handoff source={task.target.source} value={handoff} onChange={setHandoff} canShare={view.canShareCodex} />}
      </div>
    </Modal>}
  </>
  return board ? result : <li className="dt-local-task">{result}</li>
}

function QuestionForm({ request, task, reload }: { request: LocalQuestion; task?: LocalTask | undefined; reload: () => Promise<void> }) {
  const { t, call } = usePanel()
  const [replies, setReplies] = useState<Record<string, string>>({})
  const reply = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.currentTarget
    setReplies(previous => ({ ...previous, [name]: value }))
  }, [])
  const submit = useAction(() => call('POST local/questions/:id', { id: request.id, body: { replies } }), { reload })
  return <form className="dt-local-form dt-card" onSubmit={(event) => {
    event.preventDefault(); if (request.questions.every(item => replies[item.id]?.trim())) void submit.run()
  }}>
    {task?.managed && <p className="dt-hint dt-local-path" title={task.cwd}>{task.managed.projectName} · {taskName(task)}</p>}
    {request.questions.map(question => <label key={question.id} className="dt-local-field">{question.question}
      <Input list={question.options?.length ? `dt-answers-${request.id}-${question.id}` : undefined}
        value={replies[question.id] ?? ''} maxLength={LOCAL_PROMPT_LIMIT}
        name={question.id} onChange={reply} />
      {!!question.options?.length && <datalist id={`dt-answers-${request.id}-${question.id}`}>
        {question.options.map(option => <option key={option} value={option} />)}</datalist>}
    </label>)}
    <Button variant="primary" type="submit" disabled={submit.busy || request.questions.some(item => !replies[item.id]?.trim())}>{t('board.answer')}</Button>
  </form>
}

/** Pending decisions for the selected task, or every task on the conversation page. */
export function Approvals({ view, reload, taskId }: { view: LocalTaskView; reload: () => Promise<void>; taskId?: string }) {
  const { t, call } = usePanel()
  const answer = useAction((id: string, accepted: boolean) => call('POST local/approvals/:id', { id, body: { accepted } }), { reload })
  const questions = view.questions?.filter(item => !taskId || item.taskId === taskId)
  const approvals = view.approvals.filter(item => !taskId || item.taskId === taskId)
  const approve = useCallback((id: string) => { void answer.run(id, true) }, [answer])
  const deny = useCallback((id: string) => { void answer.run(id, false) }, [answer])
  return <>{questions?.map(request => <QuestionForm key={request.id} request={request} reload={reload}
    task={taskId ? undefined : view.tasks.find(task => task.id === request.taskId)} />)}{approvals.map((approval) => {
    const task = view.tasks.find(item => item.id === approval.taskId)
    const label = approval.action === 'command' || approval.action === 'file' ? t(`local.approval.${approval.action}`) : approval.action
    return <div key={approval.id} className="dt-card dt-local-approval">
      <h3 className="dt-block-title">{t('local.approval', { action: label })}</h3>
      {task && <p className="dt-hint dt-local-path" title={task.cwd}>{t(`analysis.source.${task.target.source}`)} · {task.managed?.projectName ?? task.cwd}
        {task.managed && !taskId && <> · {taskName(task)}</>}</p>}
      <pre className="dt-local-content dt-local-output">{approval.detail}</pre>
      <div className="dt-actions">
        <ItemButton variant="primary" size="sm" disabled={answer.busy} item={approval.id} onAction={approve}>{t('local.approve')}</ItemButton>
        <ItemButton variant="outline" size="sm" disabled={answer.busy} item={approval.id} onAction={deny}>{t('local.deny')}</ItemButton>
      </div>
    </div>
  })}</>
}

/**
 * Show local chat and tasks without requiring a GitHub deployment.
 * @param props - Instructions retained while the panel switches pages.
 * @returns The chat, task list, and their actions.
 */
export function WorkbenchPage({ instructions, folders }: { instructions: InstructionDrafts; folders: ProjectFolders }): ReactElement {
  const { call, t, openSession } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET local'), [call], 1000)
  const [recipient, setRecipient] = useState('')
  const draft = instructions(recipient ? { taskId: recipient } : 'supervisor')
  const [newTask, setTask] = useState<{ session?: AnalysisSession; prompt?: string }>()
  const [original, setOriginal] = useState<{ task: LocalTask; transfer: boolean }>()
  const conversation = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const composer = useRef<HTMLTextAreaElement>(null)
  const composingUntil = useRef(0)
  const latest = data?.messages.at(-1)
  useLayoutEffect(() => {
    const region = conversation.current
    if (region && followLatest.current) region.scrollTop = region.scrollHeight
  }, [latest?.id, latest?.text])
  const send = useAction(() => draft.send(call), { reload })
  const stop = useAction(() => call('POST local/stop'), { reload })
  const managed = useAction(async (enabled: boolean) => {
    try { await call('PUT local/codex/settings', { body: { enabled } }) }
    finally { await reload() }
  })
  const native = useAction((id: string) => openSession(id))
  const choose = useCallback((id: string) => { setRecipient(id); composer.current?.focus() }, [])
  const tasks = data?.tasks ?? []
  const { byId, linked, notes } = useMemo(() => indexTasks(data?.tasks ?? []), [data?.tasks])
  const active = data?.controls.filter(control => control.canSteer) ?? []
  const recipientTask = byId.get(recipient)
  const recipientClosed = recipient.length > 0 && !active.some(control => control.id === recipient)
  const canSend = !!data && !!draft.text.trim() && !draft.sending && !send.busy && !recipientClosed
    && (!!recipient || (!managed.busy && !error))
  const directLabel = recipientTask ? t('local.addInstruction', { source: t(`analysis.source.${recipientTask.target.source}`), title: taskName(recipientTask) }) : t('local.placeholder')
  const destination = (task: LocalTask) => `${t('local.directTo', { provider: t(`analysis.source.${task.target.source}`) })} · ${taskName(task)}`
  const renderTask = (task: LocalTask, inChat: boolean) => data && <TaskCard key={task.id} task={task} view={data}
    direct={choose} reload={reload} linked={inChat} notes={notes.get(task.id) ?? []}
    resume={resumeTask}
    inspect={inspectTask} />
  const group = (task: LocalTask) => task.status === 'draft' || task.status === 'unknown' || task.status === 'failed' ||
    (data && pendingDecision(task.id, data)) ? 'attention' : task.status === 'running' || task.status === 'queued' ? 'working' : 'finished'
  const grouped = Map.groupBy(tasks.filter(task => task.status !== 'forwarded'), group)
  const renderMessage = (message: LocalMessage) => {
    const items = linked(message.taskIds ?? [])
    const finished = items.filter(task => task.status === 'completed')
    const attention = items.filter(task => group(task) === 'attention')
    const working = items.filter(task => group(task) === 'working')
    return <Fragment key={message.id}><div className="dt-local-message" data-role={message.role}>
      {message.role !== 'status' && <span className="dt-hint">{message.role === 'user' ? t('local.me') : t('title')}</span>}
      {message.role === 'assistant' ? <MarkdownLite text={message.text} /> : <p className="dt-local-content">{message.text}</p>}
    </div>
    {items.length > 2 && <section className="dt-local-batch">
      <span>{t('local.batch', { total: items.length, completed: finished.length, working: working.length, attention: attention.length })}</span>
      <progress aria-label={t('local.linkedTasks')} max={items.length} value={finished.length} />
    </section>}
    {items.length > 0 && <ul className="dt-local-linked" aria-label={t('local.linkedTasks')}>
      {items.filter(task => items.length <= 2 || task.status !== 'completed').map(task => renderTask(task, true))}
      {items.length > 2 && finished.length > 0 && <li><details className="dt-local-fold">
        <summary>{t('local.finishedReceipts', { count: finished.length })}</summary>
        <ul className="dt-local-group">{finished.map(task => renderTask(task, true))}</ul>
      </details></li>}
    </ul>}</Fragment>
  }
  const blocks: { receipts: boolean; messages: LocalMessage[] }[] = []
  for (const message of data?.messages ?? []) {
    const receipt = message.receiptId && byId.get(message.receiptId)
    const receipts = !!data && !!receipt && receipt.status === 'completed' && !receipt.failure && !pendingDecision(receipt.id, data)
    const last = blocks.at(-1)
    if (receipts && last?.receipts) last.messages.push(message)
    else blocks.push({ receipts, messages: [message] })
  }
  const resumeTask = useCallback<NonNullable<ComponentProps<typeof TaskCard>['resume']>>((session, prompt) => { setTask({ session, ...(prompt && { prompt }) }) }, [])
  const inspectTask = useCallback<NonNullable<ComponentProps<typeof TaskCard>['inspect']>>((item, transfer) => { setOriginal({ task: item, transfer }) }, [])
  const retryWorkbench = useCallback(() => { void reload() }, [reload])
  const openSupervisor = useCallback(() => {
    if (data?.supervisorId) void native.run(data.supervisorId)
  }, [data, native])
  const toggleManaged = useCallback((enabled: boolean) => { void managed.run(enabled) }, [managed])
  const stopChat = useCallback(() => { void stop.run() }, [stop])
  const openTaskForm = useCallback(() => { setTask({}) }, [])
  const closeOriginal = useCallback(() => { setOriginal(undefined) }, [])
  const closeTask = useCallback(() => { setTask(undefined) }, [])
  return <div className="dt-page dt-chat-page">
    <div className="dt-column">
      {error && <div className="dt-actions"><p className="dt-error" role="alert">{error.message}</p>
        <Button size="sm" onClick={retryWorkbench}>{t('analysis.retry')}</Button></div>}
      <main className="dt-local-layout">
        <section className="dt-card dt-local-chat" aria-labelledby="dt-local-chat">
          <div className="dt-local-task-head">
            <h2 className="dt-block-title" id="dt-local-chat">{t('local.chat')}</h2>
            {data?.supervisorId && <Button size="sm" disabled={native.busy} onClick={openSupervisor}>{t('local.openSupervisor')}</Button>}
          </div>
          <div className="dt-local-field">
            <div className="dt-switch-row"><label htmlFor="dt-managed-codex">{t('local.managedCodex')}</label>
              <Switch id="dt-managed-codex" label={t('local.managedCodex')} aria-describedby="dt-managed-codex-hint"
                checked={!!data?.managedCodex} disabled={!data || managed.busy || send.busy || instructions('supervisor').sending}
                onChange={toggleManaged} />
            </div>
            <p className="dt-hint" id="dt-managed-codex-hint">{t('local.managedCodexHint')}</p>
          </div>
          <div ref={conversation} className="dt-local-log" role="log" aria-label={t('local.chat')} aria-live="off" tabIndex={0}
            onScroll={({ currentTarget }) => {
              followLatest.current = currentTarget.scrollHeight - currentTarget.scrollTop <= currentTarget.clientHeight + 32
            }}>
            {!data && !error && <p className="dt-hint" role="status">{t('loading')}</p>}
            {blocks.map(({ messages }) => {
              const latest = messages.at(-1)
              if (!latest || messages.length <= 2) return messages.map(renderMessage)
              return <Fragment key={messages[0]?.id}><details className="dt-local-fold">
                <summary>{t('local.progressReceipts', { count: messages.length - 1 })}</summary>
                {messages.slice(0, -1).map(renderMessage)}
              </details>{renderMessage(latest)}</Fragment>
            })}
            {data?.chatting && <p className="dt-hint" role="status">{t('local.thinking')}</p>}
          </div>
          <form className="dt-local-form" onSubmit={(event) => { event.preventDefault(); if (canSend) void send.run() }}>
            {!recipient && !active.length ? <span className="dt-hint">{t('local.sendTo')} · {t('title')}</span>
              : <label className="dt-local-recipient"><span>{t('local.sendTo')}</span>
                <select className="dt-select" value={recipient} onChange={(event) => { setRecipient(event.target.value) }}>
                  <option value="">{t('title')}</option>
                  {active.map((control) => {
                    const task = byId.get(control.id)
                    return task && <option key={task.id} value={task.id}>{destination(task)}</option>
                  })}
                  {recipientClosed && <option value={recipient}>{recipientTask ? destination(recipientTask) : t('local.session')}</option>}
                </select>
              </label>}
            {recipientClosed && <p role="status" className="dt-hint">{t('local.error.staleTurn')}</p>}
            <textarea ref={composer} className="dt-textarea" aria-label={directLabel} aria-describedby="dt-local-chat-shortcuts"
              placeholder={recipient ? t('board.next') : directLabel}
              value={draft.text} rows={2} maxLength={LOCAL_PROMPT_LIMIT} onChange={(event) => { draft.setText(event.target.value) }}
              onCompositionStart={() => { composingUntil.current = Infinity }}
              onCompositionEnd={() => { composingUntil.current = Date.now() + 10 }}
              onBlur={() => { composingUntil.current = 0 }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.defaultPrevented || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
                // Safari can deliver the confirming Enter just after compositionend.
                if (Date.now() < composingUntil.current || event.nativeEvent.isComposing
                  || Reflect.get(event.nativeEvent, 'keyCode') === 229) return
                event.preventDefault()
                if (!event.repeat && canSend) event.currentTarget.form?.requestSubmit()
              }} />
            <div className="dt-local-send dt-actions">
              <span id="dt-local-chat-shortcuts" className="dt-hint">{t('local.sendShortcuts')}</span>
              {data?.chatting && <Button variant="outline" size="sm" disabled={stop.busy} onClick={stopChat}>{t('local.stopChat')}</Button>}
              <Button type="submit" variant="primary" disabled={!canSend}>{t('local.send')}</Button>
            </div>
          </form>
        </section>
        <section className="dt-card dt-local-tasks" aria-labelledby="dt-local-tasks">
          <div className="dt-local-task-head">
            <h2 className="dt-block-title" id="dt-local-tasks">{t('local.tasks')}</h2>
            <Button variant="outline" size="sm" disabled={!data} onClick={openTaskForm}>{t('local.newTask')}</Button>
          </div>
          {data && <Approvals view={data} reload={reload} />}
          {data && !tasks.length && <p className="dt-hint">{t('local.empty')}</p>}
          <div className="dt-local-task-list">{(['attention', 'working', 'finished'] as const).map((section) => {
            const items = grouped.get(section)
            return items && <section key={section}><h3 className="dt-block-title">{t(`local.group.${section}`)} · {items.length}</h3>
              <ul className="dt-local-group">{items.map(task => renderTask(task, false))}</ul></section>
          })}</div>
        </section>
      </main>
      {original?.task.session && <ReadSession session={original.task.session} parent={original.task} transfer={original.transfer}
        close={closeOriginal} />}
      {newTask && <TaskForm existing={newTask.session} initialPrompt={newTask.prompt} canShare={!!data?.canShareCodex} reload={reload}
        folders={{ ...folders, paths: [...new Set([...tasks.map(task => task.cwd), ...folders.paths])] }}
        close={closeTask} />}
    </div>
  </div>
}
