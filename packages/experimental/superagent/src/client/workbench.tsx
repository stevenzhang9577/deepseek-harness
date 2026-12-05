/** Local chat, native handoff, and recent task receipts in the Superagent panel. */
import { Fragment, useEffect, useRef, useState, type ReactElement } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { analysisSources as providers, type AnalysisSession, type ExternalSource } from '../analysis/contracts.ts'
import { handoffSchema, LOCAL_PROMPT_LIMIT, LOCAL_TITLE_LIMIT, type LocalDraft, type LocalHandoff, type LocalQuestion, type LocalTask, type LocalTaskView } from '../local/contracts.ts'
import { usePoll } from './api.ts'
import { Button, Input, Modal } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { MarkdownLite, PanelNav, PanelTitle } from './widgets.tsx'
import { ReadSession } from './analysis.tsx'
type Provider = typeof providers[number]

/** Reuse the request ID while retrying the same owner action. */
function requestKey(reference: { current: { key: string; id: string } | undefined }, key: string): string {
  if (reference.current?.key !== key) reference.current = { key, id: randomUUID() }
  return reference.current.id
}

/** Unsent text and the idempotent delivery receipt for one recipient. */
export interface InstructionDraft { text: string; request?: { key: string; id: string }; sending?: boolean }

/** Keep each editable instruction with its intended recipient across selection changes. */
export function useInstructionDrafts() {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, InstructionDraft>>(() => new Map())
  const edit = (id: string, change: (old: InstructionDraft) => InstructionDraft) => setDrafts((previous) => {
    const next = new Map(previous)
    const draft = change(previous.get(id) ?? { text: '' })
    if (draft.text || draft.sending) next.set(id, draft)
    else next.delete(id)
    return next
  })
  return { drafts, edit }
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
  const { call, t } = usePanel()
  const [filter, setFilter] = useState('')
  const { data, error, reload } = usePoll(() => call('GET analysis/catalog', { query: { source } }), [call, source], 30_000)
  const sessions = data?.sessions.filter(session => `${session.title} ${session.project ?? ''} ${session.id}`.toLowerCase()
    .includes(filter.trim().toLowerCase())) ?? []
  const chosen = data?.sessions.find(session => session.id === selected)
  const options = chosen && !sessions.includes(chosen) ? [chosen, ...sessions] : sessions
  return <div className="dt-local-field">
    <Input type="search" aria-label={t('local.sessionSearch')} placeholder={t('local.sessionSearch')}
      value={filter} onChange={(event) => { setFilter(event.target.value) }} />
    <label className="dt-local-field">
      <span>{t('local.session')}</span>
      <select className="dt-select" value={selected} onChange={(event) => { select(event.target.value) }} disabled={!data}>
        <option value="">{t('local.pickSession')}</option>
        {options.map(session => <option key={session.id} value={session.id}>
          {session.title || session.id}{session.project ? ` · ${session.project}` : ''}
        </option>)}
      </select>
    </label>
    {error ? <div className="dt-actions"><p role="alert" className="dt-error">{error.message}</p>
      <Button size="sm" onClick={() => { void reload() }}>{t('analysis.retry')}</Button></div>
      : !data ? <p role="status" className="dt-hint">{t('loading')}</p>
        : !options.length && <p className="dt-hint">{t('local.noSessions')}</p>}
  </div>
}

/** Owner form for starting or resuming a native task. */
export function TaskForm({ existing, initialPrompt, canShare, close, reload, defaultSource, fromBoard, onSent }: {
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
  const ready = draft.prompt && (resumeSource ? sessionId && handoff : cwd.startsWith('/'))
  const send = useAction(async () => {
    const body = { ...draft, ...(resumeSource && handoff && { handoff }),
      ...(fromBoard?.sharedTurnId && { expectedTurnId: fromBoard.sharedTurnId }) }
    const receipt = await call('POST local/tasks', { body: { ...body, id: requestKey(request, JSON.stringify(body)) } })
    onSent?.(receipt)
  }, { reload })
  const submit = async () => { if (ready && await send.run()) close() }
  const changeSource = (next: Provider) => {
    setSource(next)
    if (next === 'dsh') setResuming(false)
    setSessionId('')
    setHandoff(undefined)
  }
  return <Modal open onClose={() => { if (!send.busy) close() }} title={t(fromBoard?.sharedTurnId ? 'board.join' : fromBoard ? 'board.resume' : locked ? 'local.returnResult' : existing ? 'local.continueTask' : 'local.newTask')}
    closeLabel={t('close')} footer={<Button variant="primary" disabled={!ready || send.busy} onClick={() => { void submit() }}>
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
        <label className="dt-local-field"><span>{t('local.session')}</span>
          <select className="dt-select" value={resuming ? 'resume' : 'new'} disabled={locked} onChange={(event) => {
            setResuming(event.target.value === 'resume'); setHandoff(undefined)
          }}>
            <option value="new">{t('local.new')}</option>
            {source !== 'dsh' && <option value="resume">{t('local.resume')}</option>}
          </select>
        </label>
      </div>
      {resumeSource ? <>
        {locked ? <p className="dt-hint dt-local-path">{existing.title} · {t('local.transferSource', { source: t(`analysis.source.${resumeSource}`), id: sessionId })}</p> : <SessionPicker key={resumeSource} source={resumeSource} selected={sessionId} select={(id) => {
          setSessionId(id); setHandoff(undefined)
        }} />}
        {fromBoard?.sharedTurnId ? <p className="dt-hint">{t('board.joinHint')} · {t('local.inherited')}</p>
          : <Handoff source={resumeSource} value={handoff} onChange={setHandoff} canShare={canShare} savedOnly={!!fromBoard} />}
      </> : <label className="dt-local-field"><span>{t('local.project')}</span>
        <Input value={cwd} onChange={(event) => { setCwd(event.target.value) }} />
      </label>}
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
    </form>
  </Modal>
}

const taskName = (task: LocalTask) => task.title && task.title.length <= LOCAL_TITLE_LIMIT
  ? task.title : task.prompt.split(/[\n。！？]|(?<=[.!?])\s/u)[0] || task.prompt

/** Full task receipt, reviewed dispatch and handoff actions. */
export function TaskCard({ task, view, reload, direct, resume, inspect, board = false }: {
  board?: boolean
  task: LocalTask
  view: LocalTaskView
  reload: () => Promise<void>
  direct?: (id: string) => void
  resume: (session: AnalysisSession, prompt?: string) => void
  inspect?: (task: LocalTask, transfer: boolean) => void
}) {
  const { call, t } = usePanel()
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
  const related = view.tasks.filter(other => other.id !== task.id && other.status === 'running' && other.cwd === task.cwd &&
    other.target.source === task.target.source && (task.target.kind === 'new' || task.target.id === other.session?.id))
  const candidates = task.includeDiff ? [] : related.filter(other => other.target.access === task.target.access &&
    view.controls.some(item => item.id === other.id && item.canSteer && !item.shared))
  const chooseDestination = related.length > 0 || destination !== ''
  const separate = destination === 'separate'
  const append = destination !== '' && !separate
  const dispatch = useAction(() => append ? call('POST local/tasks/:id/append', { id: task.id, body: { to: destination, prompt } })
    : call('POST local/tasks/:id/dispatch', { id: task.id, body: { prompt, ...(separate ? { separate: true } : handoff && { handoff }) } }), { reload })
  const stop = useAction(() => call('POST local/tasks/:id/stop', { id: task.id }), { reload })
  const release = useAction(() => call('POST local/tasks/:id/release', { id: task.id }), { reload })
  const session = task.session
  const ready = !!prompt.trim() && (chooseDestination ? separate || candidates.some(item => item.id === destination)
    : task.target.kind === 'new' || handoff !== undefined)
  const sendDraft = async () => { if (await dispatch.run()) setReview(false) }
  const source = t(`analysis.source.${task.target.source}`)
  const response = task.response
  const latest = response?.trim().split(/\n\s*\n/u).at(-1)
  const origin = task.transfer?.from
  const appended = view.tasks.filter(other => other.status === 'forwarded' && other.forwardedTo === task.id)
  const fullDetails = <><p>{task.cwd}</p><p className="dt-local-content">{task.prompt}</p>{session && <code>{session.id}</code>}
    {origin && <p>{t('local.transferSource', { source: t(`analysis.source.${origin.source}`), id: origin.id })}</p>}
    {task.separateFrom && <p>{t('local.separateOrigin', { id: task.separateFrom.id })}</p>}
    {task.response && <div className="dt-local-output"><MarkdownLite text={task.response} /></div>}</>
  const receipt = <>{!board && <div className="dt-local-task-head">
    <strong className="dt-local-task-title" title={taskName(task)}>{taskName(task)}</strong>
    <span className="dt-hint">{t(`local.status.${task.status}`)}</span>
  </div>}
  <p className="dt-hint dt-local-path" title={task.cwd}>{source} · {task.cwd.split(/[\\/]/u).filter(Boolean).at(-1) || task.cwd} · {
    t(task.sharedAccess || control?.shared ? 'local.inherited' : task.target.access === 'agy-native' ? 'local.agyAccess' : task.target.access === 'read-only' ? 'local.readOnly' : 'local.write')}</p>
  {!board && task.failure && <p className="dt-error" role="status">{t(`local.error.${task.failure}`)}</p>}
  {latest && !details && <p className="dt-local-task-title">{latest}</p>}
  {!!task.artifacts?.length && <div className="dt-local-fields">{t('local.artifacts')}<ul>{task.artifacts.map(file => <li key={file}><code>{file}</code></li>)}</ul></div>}
  {appended.length > 0 && <details className="dt-local-fields"><summary>{t('local.appendedNotes', { count: appended.length })}</summary>
    <ul>{appended.map(note => <li key={note.id} className="dt-local-content">{note.prompt}</li>)}</ul></details>}
  {board ? fullDetails : <details className="dt-local-fields" onToggle={(event) => { setDetails(event.currentTarget.open) }}>
    <summary>{t('local.taskDetails')}</summary>{details && fullDetails}</details>}</>
  const result = <>
    {!board && receipt}
    {(!board || task.status === 'draft' || (origin && response && task.status === 'completed') || control?.canStop || control?.shared) && <div className="dt-actions">
      {task.status === 'draft' && <>
        <Button size="sm" variant="primary" onClick={() => { setPrompt(task.prompt); setDestination(''); setReview(true) }}>{t('local.viewPrompt')}</Button>
        <Button size="sm" disabled={stop.busy} onClick={() => { void stop.run() }}>{t('local.dismissDraft')}</Button>
      </>}
      {inspect && session && <Button size="sm" onClick={() => { inspect(task, false) }}>{t('local.original', { source })}</Button>}
      {inspect && session && task.status !== 'draft' && task.status !== 'forwarded' && <Button size="sm" onClick={() => { inspect(task, true) }}>{t('local.transfer')}</Button>}
      {origin && response && task.status === 'completed' && <Button size="sm" onClick={() => {
        const files = task.artifacts?.length ? `\n\n${t('local.artifacts')}\n${task.artifacts.join('\n')}` : ''
        const text = (t('local.returnText', { source, result: response.slice(-9000) }) + files).slice(0, LOCAL_PROMPT_LIMIT)
        if (origin.source === 'dsh') setReturnText(text)
        else resume({ ...origin, title: '', project: task.cwd, updatedAt: 0 }, text)
      }}>{t('local.returnResult')}</Button>}
      {direct && control?.canSteer && <Button size="sm" variant="outline" onClick={() => { direct(task.id) }}>{t('local.direct')}</Button>}
      {control?.canStop && <Button size="sm" disabled={stop.busy} onClick={() => { void stop.run() }}>{t('local.stop')}</Button>}
      {control?.shared && <Button size="sm" disabled={release.busy} onClick={() => { void release.run() }}>{t('local.release')}</Button>}
      {!board && session && session.source !== 'dsh' && task.status !== 'running' && task.status !== 'draft' && task.status !== 'forwarded' &&
        <Button size="sm" variant="outline" onClick={() => { resume(session) }}>{t('local.continueTask')}</Button>}
    </div>}
    {board && task.status !== 'draft' && <details className="dt-local-fields" onToggle={event => setDetails(event.currentTarget.open)}>
      <summary>{t('local.taskDetails')}</summary>{details && receipt}</details>}
    {returnText !== undefined && origin && <Modal open title={t('local.returnResult')} closeLabel={t('close')}
      description={t('local.returnNotice', { id: origin.id })} onClose={() => { if (!returnToDsh.busy) setReturnText(undefined) }}
      footer={<Button variant="primary" disabled={returnToDsh.busy || !returnText.trim()} onClick={() => { void returnToDsh.run() }}>{t('local.send')}</Button>}>
      <label className="dt-local-field">{t('local.prompt')}<textarea className="dt-textarea" rows={6} maxLength={LOCAL_PROMPT_LIMIT}
        value={returnText} onChange={(event) => { setReturnText(event.target.value) }} /></label></Modal>}
    {task.status === 'draft' && !control && <Modal open={review} closeLabel={t('close')}
      onClose={() => { if (!dispatch.busy) setReview(false) }} title={t('local.viewPrompt')} description={t('local.reviewPrompt')}
      footer={<Button variant="primary" disabled={!ready || dispatch.busy} onClick={() => { void sendDraft() }}>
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

function QuestionForm({ request, reload }: { request: LocalQuestion; reload: () => Promise<void> }) {
  const { t, call } = usePanel()
  const [replies, setReplies] = useState<Record<string, string>>({})
  const submit = useAction(() => call('POST local/questions/:id', { id: request.id, body: { replies } }), { reload })
  return <form className="dt-local-form dt-card" onSubmit={(event) => {
    event.preventDefault(); if (request.questions.every(item => replies[item.id]?.trim())) void submit.run()
  }}>
    {request.questions.map(question => <label key={question.id} className="dt-local-field">{question.question}
      <Input list={`dt-answers-${request.id}-${question.id}`} value={replies[question.id] ?? ''} maxLength={LOCAL_PROMPT_LIMIT}
        onChange={(event) => { setReplies({ ...replies, [question.id]: event.target.value }) }} />
      {question.options && <datalist id={`dt-answers-${request.id}-${question.id}`}>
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
  return <>{questions?.map(request => <QuestionForm key={request.id} request={request} reload={reload} />)}{approvals.map((approval) => {
    const task = view.tasks.find(item => item.id === approval.taskId)
    const label = approval.action === 'command' || approval.action === 'file' ? t(`local.approval.${approval.action}`) : approval.action
    return <div key={approval.id} className="dt-card dt-local-approval">
      <h3 className="dt-block-title">{t('local.approval', { action: label })}</h3>
      {task && <p className="dt-hint dt-local-path">{t(`analysis.source.${task.target.source}`)} · {task.cwd}</p>}
      <pre className="dt-local-content dt-local-output">{approval.detail}</pre>
      <div className="dt-actions">
        <Button variant="primary" size="sm" disabled={answer.busy} onClick={() => { void answer.run(approval.id, true) }}>{t('local.approve')}</Button>
        <Button variant="outline" size="sm" disabled={answer.busy} onClick={() => { void answer.run(approval.id, false) }}>{t('local.deny')}</Button>
      </div>
    </div>
  })}</>
}

/**
 * Default Superagent panel, independent of the GitHub deployment.
 * @param props - Navigation to analysis and repository automation.
 * @returns Owner workbench.
 */
export function WorkbenchPage({ openAnalysis, openAutomation, openBoard }: {
  openAnalysis: () => void
  openAutomation: () => void
  openBoard: () => void
}): ReactElement {
  const { call, t, openSession } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET local'), [call], 1000)
  const [recipient, setRecipient] = useState('')
  const { drafts, edit } = useInstructionDrafts()
  const draft = drafts.get(recipient)
  const text = draft?.text ?? ''
  const [newTask, setTask] = useState<{ session?: AnalysisSession; prompt?: string }>()
  const [original, setOriginal] = useState<{ task: LocalTask; transfer: boolean }>()
  const conversation = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const composingUntil = useRef(0)
  const latest = data?.messages.at(-1)
  useEffect(() => {
    const region = conversation.current
    if (region && region.scrollHeight - region.scrollTop <= region.clientHeight + 160)
      region.scrollTop = region.scrollHeight
  }, [latest?.id, latest?.text])
  const send = useAction(async () => {
    const prompt = text.trim()
    const request = draft?.request?.key === prompt ? draft.request : { key: prompt, id: randomUUID() }
    edit(recipient, current => ({ ...current, request, sending: true }))
    try {
      if (recipient) await call('POST local/tasks/:id/steer', { id: recipient, body: { requestId: request.id, text: prompt } })
      else await call('POST local/message', { body: { id: request.id, text: prompt } })
    } catch (error) {
      edit(recipient, current => ({ ...current, sending: false }))
      throw error
    }
    edit(recipient, current => ({ text: current.text.trim() === prompt ? '' : current.text }))
  }, { reload })
  const stop = useAction(() => call('POST local/stop'), { reload })
  const native = useAction((id: string) => openSession(id))
  const choose = (id: string) => { setRecipient(id); composer.current?.focus() }
  const tasks = data?.tasks ?? []
  const active = data?.controls.filter(control => control.canSteer) ?? []
  const recipientTask = tasks.find(task => task.id === recipient)
  const recipientClosed = recipient.length > 0 && !active.some(control => control.id === recipient)
  const canSend = !!data && !!text.trim() && !send.busy && !recipientClosed
  const directLabel = recipientTask ? t('local.addInstruction', { source: t(`analysis.source.${recipientTask.target.source}`), title: taskName(recipientTask) }) : t('local.placeholder')
  const renderTask = (task: LocalTask) => data && <TaskCard key={task.id} task={task} view={data} direct={choose} reload={reload}
    resume={(session, prompt) => { setTask({ session, ...(prompt && { prompt }) }) }}
    inspect={(item, transfer) => { setOriginal({ task: item, transfer }) }} />
  const linked = (roots: readonly string[]) => {
    const found = new Set(roots)
    for (const id of found) {
      const item = tasks.find(task => task.id === id)
      if (item?.status === 'forwarded' && item.forwardedTo) found.add(item.forwardedTo)
      for (const child of tasks) if (child.transfer?.parentId === id) found.add(child.id)
    }
    return [...found].flatMap(id => tasks.filter(task => task.id === id && task.status !== 'forwarded'))
  }
  const group = (task: LocalTask) => task.status === 'draft' || task.status === 'unknown' || task.status === 'failed' ||
    data?.approvals.some(item => item.taskId === task.id) ? 'attention' : task.status === 'running' ? 'working' : 'finished'
  return <div className="dt-page">
    <div className="dt-column">
      <header className="dt-head">
        <PanelTitle title={t('title')} />
        <PanelNav current="chat" links={{ board: openBoard, analysis: openAnalysis, automation: openAutomation }} />
      </header>
      {error && <div className="dt-actions"><p className="dt-error" role="alert">{error.message}</p>
        <Button size="sm" onClick={() => { void reload() }}>{t('analysis.retry')}</Button></div>}
      <main className="dt-local-layout">
        <section className="dt-card dt-local-chat" aria-labelledby="dt-local-chat">
          <div className="dt-local-task-head">
            <h2 className="dt-block-title" id="dt-local-chat">{t('local.chat')}</h2>
            {data?.supervisorId && <Button size="sm" disabled={native.busy} onClick={() => {
              if (data.supervisorId) void native.run(data.supervisorId)
            }}>{t('local.openSupervisor')}</Button>}
          </div>
          <div ref={conversation} className="dt-local-log" role="log" aria-label={t('local.chat')} aria-live="off" tabIndex={0}>
            {!data && !error && <p className="dt-hint" role="status">{t('loading')}</p>}
            {data?.messages.map(message => <Fragment key={message.id}><div className="dt-local-message" data-role={message.role}>
              {message.role !== 'status' && <span className="dt-hint">{message.role === 'user' ? t('local.me') : t('title')}</span>}
              {message.role === 'assistant' ? <MarkdownLite text={message.text} /> : <p className="dt-local-content">{message.text}</p>}
            </div>
            {!!message.taskIds?.length && <ul className="dt-local-linked" aria-label={t('local.linkedTasks')}>{linked(message.taskIds).map(renderTask)}</ul>}
            </Fragment>)}
            {data?.chatting && <p className="dt-hint" role="status">{t('local.thinking')}</p>}
          </div>
          <form className="dt-local-form" onSubmit={(event) => { event.preventDefault(); if (canSend) void send.run() }}>
            <div className="dt-local-task-head">
              <label className="dt-actions"><span>{t('local.sendTo')}</span>
                <select className="dt-select" value={recipient} onChange={(event) => { setRecipient(event.target.value) }}>
                  <option value="">{t('title')}</option>
                  {active.map((control) => {
                    const task = tasks.find(item => item.id === control.id)
                    return task && <option key={task.id} value={task.id}>{t('local.directTo', {
                      provider: t(`analysis.source.${task.target.source}`),
                    })} · {task.title || task.prompt.slice(0, 36)}</option>
                  })}
                  {recipientClosed && <option value={recipient}>{recipientTask ? t('local.directTo', {
                    provider: t(`analysis.source.${recipientTask.target.source}`),
                  }) : t('local.session')}</option>}
                </select>
              </label>
            </div>
            {recipientClosed && <p className="dt-hint">{t('local.error.staleTurn')}</p>}
            {recipientTask && <p className="dt-hint dt-local-path">{directLabel}</p>}
            <textarea ref={composer} className="dt-textarea" aria-label={directLabel} aria-describedby="dt-local-chat-shortcuts"
              placeholder={directLabel}
              value={text} rows={3} maxLength={LOCAL_PROMPT_LIMIT} onChange={(event) => {
                const value = event.target.value
                edit(recipient, current => ({ ...current, text: value }))
              }}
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
              {data?.chatting && <Button variant="outline" size="sm" disabled={stop.busy} onClick={() => { void stop.run() }}>{t('local.stopChat')}</Button>}
              <Button type="submit" variant="primary" disabled={!canSend}>{t('local.send')}</Button>
            </div>
          </form>
        </section>
        <section className="dt-card dt-local-tasks" aria-labelledby="dt-local-tasks">
          <div className="dt-local-task-head">
            <h2 className="dt-block-title" id="dt-local-tasks">{t('local.tasks')}</h2>
            <Button variant="outline" size="sm" disabled={!data} onClick={() => { setTask({}) }}>{t('local.newTask')}</Button>
          </div>
          {data && <Approvals view={data} reload={reload} />}
          {data && !tasks.length && <p className="dt-hint">{t('local.empty')}</p>}
          <div className="dt-local-task-list">{(['attention', 'working', 'finished'] as const).map((section) => {
            const items = tasks.filter(task => task.status !== 'forwarded' && group(task) === section)
            return items.length > 0 && <section key={section}><h3 className="dt-block-title">{t(`local.group.${section}`)} · {items.length}</h3>
              <ul className="dt-local-group">{items.map(renderTask)}</ul></section>
          })}</div>
        </section>
      </main>
      {original?.task.session && <ReadSession session={original.task.session} parent={original.task} transfer={original.transfer}
        close={() => { setOriginal(undefined) }} />}
      {newTask && <TaskForm existing={newTask.session} initialPrompt={newTask.prompt} canShare={!!data?.canShareCodex} reload={reload}
        close={() => { setTask(undefined) }} />}
    </div>
  </div>
}
