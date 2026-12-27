/** Observed progress and owner actions for one exact workbench selection. */
import { useCallback, type ComponentProps, useLayoutEffect, useRef, useState } from 'react'
import type { AnalysisExcerpt, AnalysisSession } from '../analysis/contracts.ts'
import type { BoardRow } from '../local/board-types.ts'
import { LOCAL_PROMPT_LIMIT, type LocalTask, type TaskProgress } from '../local/contracts.ts'
import { ApiError, usePoll } from './api.ts'
import { ReadSession } from './analysis.tsx'
import { Button, Icon } from './controls.tsx'
import { usePanel, useAction } from './provider.tsx'
import { type T, fullTime, projectName } from './text.ts'
import type { InstructionDrafts } from './instructions.ts'
import { Approvals, TaskCard, TaskForm } from './workbench.tsx'

interface TimelineItem { readonly key: string; readonly text: string; readonly at?: number | undefined; readonly tool: boolean }

/**
 * Describe the pending decision or the observed failure.
 * @param t - Panel translator.
 * @param row - Latest observed receipt or native state.
 * @returns The action awaiting the owner, with original diagnostics kept in the receipt.
 */
export function attentionText(t: T, row: BoardRow): string {
  if (row.status === 'draft') return t('board.reviewDraft')
  if (row.status === 'unknown') return t('board.verifyOutcome')
  if (row.status === 'waiting') return t('board.nativeWaiting')
  if (row.status === 'failed') {
    const text = row.latest?.text?.trim() ?? ''
    if (row.source === 'agy' && /^(?:⚠\s*)?Verification Required$/iu.test(text)) return t('board.verifyAgy')
    if (row.source === 'claude' && /^Not logged in\b.*\/login/iu.test(text)) return t('board.loginClaude')
    return row.failure ? t(`local.error.${row.failure}`) : t('board.checkFailure')
  }
  return t(row.latest?.kind === 'question' ? 'board.question' : 'board.approval')
}

/** The text shown for a compact, observed task update. */
export function progressText(t: T, event: TaskProgress): string {
  const label = t(`board.${event.kind}`)
  if (!event.text) return label
  if (event.kind === 'message' || event.kind === 'question') return event.text
  return `${label} · ${event.text}`
}

/**
 * Label the current task or the latest independent native observation.
 * @param t - Panel translator.
 * @param row - Selected board entry.
 * @returns The status shown in the board list and detail.
 */
export function boardStatus(t: T, row: BoardRow): string {
  if (row.status === 'waiting' || (row.status === 'running' && row.group === 'attention')) return t('board.attention')
  return row.status === 'recent' ? t('board.lastObserved') : t(`local.status.${row.status}`)
}

function Timeline({ items }: { items: readonly TimelineItem[] }) {
  const { t } = usePanel()
  if (!items.length) return <p className="dt-hint">{t('board.noProgress')}</p>
  const updates = items.filter(item => !item.tool)
  const logs = items.filter(item => item.tool)
  return <><ol className="dt-board-timeline">{updates.slice(-6).reverse().map((item) => {
    const date = item.at ? new Date(item.at) : undefined
    return <li key={item.key}>
      {date && <time dateTime={date.toISOString()} title={fullTime(date.toISOString(), t('lang'))}>
        {date.toLocaleTimeString(t('lang'), { hour: '2-digit', minute: '2-digit' })}</time>}
      <span>{item.text.length > 420 ? <details><summary>{item.text.slice(0, 230)}…{item.text.slice(-140)}</summary>
        <span className="dt-local-content">{item.text}</span></details> : item.text}</span>
    </li>
  })}</ol>
  {logs.length > 0 && <details className="dt-local-fields"><summary>{t('board.toolLog', { count: logs.length })}</summary>
    {logs.slice().reverse().map(item => <pre className="dt-local-content" key={item.key}>{item.text}</pre>)}</details>}</>
}

function GoalHeading({ title, prompt }: { title: string; prompt?: string | undefined }) {
  const { t } = usePanel()
  const instructions = prompt?.trim()
  const remainder = instructions?.split(/\r?\n/u, 1)[0] === title ? instructions.slice(title.length).trimStart() : instructions
  const heading = useRef<HTMLHeadingElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const element = heading.current
    if (!element || expanded) return
    const measure = () => { setClipped(element.scrollHeight > element.clientHeight + 1) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [title, expanded])
  const toggleExpanded = useCallback(() => { setExpanded(!expanded) }, [expanded])
  return <>
    <h2 className="dt-board-goal" id="dt-board-selected-title" ref={heading} tabIndex={-1} data-expanded={expanded}>{title}</h2>
    {expanded && remainder && <p className="dt-local-content">{remainder}</p>}
    {(clipped || expanded || remainder) && <Button size="sm" className="dt-board-expand" aria-expanded={expanded}
      onClick={toggleExpanded}>{t(expanded ? 'board.collapseGoal' : 'board.expandGoal')}</Button>}
  </>
}

function NativeTimeline({ source, history, waitingForHistory }: {
  source: AnalysisSession['source']
  history: ReturnType<typeof usePoll<AnalysisExcerpt>>
  waitingForHistory: boolean
}) {
  const { t } = usePanel()
  const { data, error, reload } = history
  const retryHistory = useCallback(() => { void reload() }, [reload])
  if (waitingForHistory && error instanceof ApiError && (error.details.analysis === 'sessionUnavailable' || error.details.analysis === 'noContent'))
    return <p role="status" className="dt-hint">{t('board.waitingForHistory')}</p>
  const empty = error instanceof ApiError && error.details.analysis === 'noContent'
  return <>{error && !empty && <div className="dt-actions"><p role="alert" className="dt-error">{error.message}</p>
    <Button size="sm" onClick={retryHistory}>{t('analysis.retry')}</Button></div>}
  {data ? <Timeline items={data.entries.filter(item => item.kind !== 'user').map(item =>
    ({ key: item.anchor, text: item.text, tool: item.kind === 'tool', at: source === 'codex' ? undefined : item.at }))} /> : empty ? <Timeline items={[]} />
    : !error && <p className="dt-hint" role="status">{t('loading')}</p>}</>
}

interface DetailProps {
  row: BoardRow
  canShare: boolean
  catalogAvailable: boolean
  instructions: InstructionDrafts
  analyze: (session: AnalysisSession) => void
  reload: () => Promise<void>
  restore: (key: string) => void
  back: () => void
}

/**
 * Render a timeline and actions bound to the selected native session or running receipt.
 * @param props - Current selection, filing controls and recipient-owned drafts.
 * @returns The detail pane shared by the home and archive.
 */
export function BoardDetail({ row, canShare, catalogAvailable, instructions, reload, restore, back, analyze }: DetailProps) {
  const { t, call, notify, openSession } = usePanel()
  const localId = row.taskId
  const local = usePoll(async () => localId ? call('GET local/board/tasks/:id', { id: localId }) : undefined,
    [call, localId], 1800, !!localId)
  const task = local.data?.tasks.find(item => item.id === localId)
  const control = local.data?.controls.find(item => item.id === localId)
  const pending = !!localId && (local.data?.approvals.some(item => item.taskId === localId) ||
    local.data?.questions?.some(item => item.taskId === localId))
  const session = row.session
  const nativeLive = !localId && (row.status === 'running' || row.status === 'waiting')
  const steer = !!localId && !!control?.canSteer
  const canJoin = nativeLive && row.status === 'running' && canShare && catalogAvailable && session?.source === 'codex'
  const shared = usePoll(async () => session && call('GET local/board/codex/:id/turn', { id: session.id }),
    [call, session?.id], 15_000, canJoin)
  const sharedTurnId = canJoin && !shared.error && shared.data?.turnId
  const terminal = nativeLive && catalogAvailable && session?.source === 'claude' && row.terminal
  const resume = !!session && session.source !== 'dsh' && (!localId || !!task) && !control &&
    row.status !== 'draft' && row.status !== 'queued' && row.status !== 'running' && row.status !== 'waiting'
  const compose = !pending && (steer || resume || !!sharedTurnId)
  const draft = instructions(steer && localId ? { taskId: localId } : { session: row.key, ...(sharedTurnId && { turn: sharedTurnId }) })
  const [review, setReview] = useState<{
    session: AnalysisSession
    prompt?: string
    board?: { sharedTurnId?: string; write: boolean }
    clearSent?: () => void
  }>()
  const [original, setOriginal] = useState<{ session: AnalysisSession; task?: LocalTask; transfer: boolean }>()
  const refresh = useCallback(async () => { await Promise.all([reload(), localId ? local.reload() : undefined]) }, [reload, localId, local])
  const place = useAction(async () => {
    await call('PUT local/board/placement', { body: { key: row.key, later: !row.later } })
    await reload()
    if (row.group === 'archive') restore(row.key)
  })
  const open = useAction(async () => { if (session) await openSession(session.id) })
  const attach = useAction(async () => {
    if (!terminal) return
    await call('POST local/board/claude/:id/attach', { id: session.id, body: terminal })
    notify(t('board.terminalOpened'))
  })
  const send = useAction(async () => {
    if (!draft.text.trim() || pending || draft.sending) return
    if (steer && localId) {
      await draft.send(call)
      notify(t('board.sent'))
      await refresh()
    } else if (session && (resume || sharedTurnId)) {
      setReview({ session, prompt: draft.text, clearSent: draft.clearSent,
        board: { ...(sharedTurnId && { sharedTurnId }), write: task?.target.access === 'workspace-write' } })
    }
  })
  const events = [...task?.progress ?? []]
  if (row.latest && !events.some(item => item.kind === row.latest?.kind && item.text === row.latest.text && item.at === row.latest.at))
    events.push(row.latest)
  const localItems = events.map((item, index) => ({ key: `${task?.id}:${item.at}:${item.kind}:${index}`,
    text: progressText(t, item), at: item.at, tool: item.kind === 'command' }))
  const label = boardStatus(t, row)
  const fileLabel = row.group === 'archive' ? 'board.restore' : row.later ? 'board.unsave' : 'board.later'
  const isDraft = row.status === 'draft'
  const hasHistory = !!session && !isDraft && row.status !== 'queued'
  const history = usePoll(async () => session && call('GET analysis/session', { query: { source: session.source, id: session.id } }),
    [call, session?.source, session?.id, session?.updatedAt], nativeLive ? 15_000 : 90_000, hasHistory && !localItems.length)
  const waitingForHistory = nativeLive && session?.source === 'claude' && !history.data
  const inspect = useCallback((transfer: boolean) => {
    if (session) setOriginal({ session, ...(task && { task }), transfer })
  }, [session, task])
  const resumeTask = useCallback<NonNullable<ComponentProps<typeof TaskCard>['resume']>>((target, prompt) => { setReview({ session: target, ...(prompt && { prompt }) }) }, [])
  const taskActions = local.data && task && <TaskCard task={task} view={local.data} board reload={refresh}
    resume={resumeTask} />
  const placeTask = useCallback(() => { void place.run() }, [place])
  const reloadLocal = useCallback(() => { void local.reload() }, [local])
  const reloadShared = useCallback(() => { void shared.reload() }, [shared])
  const attachSession = useCallback(() => { void attach.run() }, [attach])
  const openNative = useCallback(() => { void open.run() }, [open])
  const transferSession = useCallback(() => { inspect(true) }, [inspect])
  const inspectSession = useCallback(() => { inspect(false) }, [inspect])
  const analyzeSession = useCallback(() => { if (session) analyze(session) }, [analyze, session])
  const closeOriginal = useCallback(() => { setOriginal(undefined) }, [])
  const closeReview = useCallback(() => { setReview(undefined) }, [])
  const taskSent = useCallback(() => {
    if (review?.clearSent) { review.clearSent(); restore(row.key) }
  }, [review, restore, row])
  return <section className="dt-card dt-board-detail" aria-labelledby="dt-board-selected-title">
    <Button size="sm" className="dt-board-back" icon={<Icon name="chevron-left" />} onClick={back}>{t('board.back')}</Button>
    <header className="dt-board-detail-head">
      <div className="dt-board-status-line">
        <span className="dt-board-status" data-group={row.group}>{row.group === 'archive' ? t(row.nativeArchived ? 'board.nativeArchive' : 'board.localArchive') : label}</span>
        <Button size="sm" icon={<Icon name="bookmark" />} disabled={place.busy} onClick={placeTask}>{t(fileLabel)}</Button>
      </div>
      <GoalHeading title={row.title} prompt={task?.prompt} />
      <p className="dt-board-meta">{t(`analysis.source.${row.source}`)}{row.cwd && <> · <span title={row.cwd}>{row.projectName ?? projectName(row.cwd)}</span></>}</p>
      {row.group === 'attention' && !pending && <p className="dt-banner">{attentionText(t, row)}</p>}
      {row.status === 'completed' && <p className="dt-hint">{t('board.turnEnded')}</p>}
    </header>
    {local.error && <div className="dt-actions"><p className="dt-error" role="alert">{local.error.message}</p>
      <Button size="sm" onClick={reloadLocal}>{t('analysis.retry')}</Button></div>}
    <div className="dt-board-section">
      {task?.failure && row.group !== 'attention' && <p className="dt-error" role="status">{t(`local.error.${task.failure}`)}</p>}
      {local.data && localId && <Approvals view={local.data} taskId={localId} reload={refresh} />}
      {isDraft && (taskActions || (!local.error && <p role="status" className="dt-hint">{t('loading')}</p>))}
      {nativeLive && catalogAvailable && <p className="dt-hint">{t(canJoin && !shared.data && !shared.error ? 'loading' : terminal ? 'board.terminalHint' : row.status === 'waiting' ? 'board.nativeWaiting'
        : sharedTurnId ? 'board.joinHint' : 'board.nativeRunningElsewhere')}</p>}
      {shared.error && canJoin && <div className="dt-actions"><p role="alert" className="dt-error">{shared.error.message}</p>
        <Button size="sm" onClick={reloadShared}>{t('analysis.retry')}</Button></div>}
      {compose && <form id="dt-board-compose" className="dt-local-form" onSubmit={(event) => { event.preventDefault(); void send.run() }}>
        <h3><label htmlFor="dt-board-instruction">{t('board.next')}</label></h3>
        <textarea id="dt-board-instruction" className="dt-textarea" rows={2} value={draft.text} maxLength={LOCAL_PROMPT_LIMIT}
          placeholder={t('board.placeholder', { agent: t(`analysis.source.${row.source}`) })}
          onChange={(event) => { draft.setText(event.target.value) }} />
      </form>}
      <div className="dt-actions">
        {compose && <Button form="dt-board-compose" type="submit" variant="primary" disabled={!draft.text.trim() || send.busy || draft.sending}>
          {t(steer ? 'board.steer' : sharedTurnId ? 'board.join' : 'board.resume')}</Button>}
        {terminal && <Button variant="primary" disabled={attach.busy} onClick={attachSession}>{t('board.attachTerminal')}</Button>}
        {session?.source === 'dsh' && !control && !isDraft && <Button variant="primary" disabled={open.busy} onClick={openNative}>{t('board.resume')}</Button>}
        {session && !isDraft && (!localId || task) && <Button variant="outline" disabled={waitingForHistory} onClick={transferSession}>{t('local.transfer')}</Button>}
      </div>
      {!isDraft && taskActions}
    </div>
    {!isDraft && <section className="dt-board-section" aria-label={t('board.timeline')}>
      <h3>{t('board.timeline')}</h3>
      {localItems.length ? <Timeline items={localItems} /> : hasHistory
        ? <NativeTimeline source={session.source} history={history} waitingForHistory={waitingForHistory} />
        : localId && !local.data && !local.error ? <p className="dt-hint" role="status">{t('loading')}</p> : <Timeline items={[]} />}
      {row.at > 0 && <p className="dt-hint">{t('board.lastObserved')} · {fullTime(new Date(row.at).toISOString(), t('lang'))}</p>}
    </section>}
    {session && <div className="dt-actions"><Button size="sm" disabled={waitingForHistory} onClick={inspectSession}>
      {t('local.original', { source: t(`analysis.source.${row.source}`) })}</Button>
    {hasHistory && <Button size="sm" disabled={waitingForHistory} onClick={analyzeSession}>{t('board.analyze')}</Button>}</div>}
    {original && <ReadSession session={original.session} {...original.task && { parent: original.task }} transfer={original.transfer}
      close={closeOriginal} />}
    {review && <TaskForm existing={review.session} initialPrompt={review.prompt} {...review.board && { fromBoard: review.board }}
      canShare={canShare} reload={refresh} close={closeReview} onSent={taskSent} />}
  </section>
}
