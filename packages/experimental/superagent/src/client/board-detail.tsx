/** Observed progress and owner actions for one exact workbench selection. */
import { useLayoutEffect, useRef, useState } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { AnalysisExcerpt, AnalysisSession } from '../analysis/contracts.ts'
import type { BoardRow } from '../local/board-types.ts'
import { LOCAL_PROMPT_LIMIT, type LocalTask, type TaskProgress } from '../local/contracts.ts'
import { ApiError, usePoll } from './api.ts'
import { ReadSession } from './analysis.tsx'
import { Button, Icon } from './controls.tsx'
import { usePanel, useAction } from './provider.tsx'
import { type T, fullTime } from './text.ts'
import { Approvals, TaskCard, TaskForm, type InstructionDraft } from './workbench.tsx'

interface TimelineItem { readonly key: string; readonly text: string; readonly at?: number | undefined }

/** The text shown for a compact, observed task update. */
export function progressText(t: T, event: TaskProgress): string {
  const label = t(`board.${event.kind}`)
  if (!event.text) return label
  if (event.kind === 'message' || event.kind === 'question') return event.text
  return `${label} · ${event.text}`
}

function Timeline({ items }: { items: readonly TimelineItem[] }) {
  const { t } = usePanel()
  if (!items.length) return <p className="dt-hint">{t('board.noProgress')}</p>
  return <ol className="dt-board-timeline">{items.slice(-6).map((item) => {
    const date = item.at ? new Date(item.at) : undefined
    return <li key={item.key}>
      {date && <time dateTime={date.toISOString()} title={fullTime(date.toISOString(), t('lang'))}>
        {date.toLocaleTimeString(t('lang'), { hour: '2-digit', minute: '2-digit' })}</time>}
      <span>{item.text.length > 420 ? `${item.text.slice(0, 419)}…` : item.text}</span>
    </li>
  })}</ol>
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
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [title, expanded])
  return <>
    <h2 className="dt-board-goal" id="dt-board-selected-title" ref={heading} tabIndex={-1} data-expanded={expanded}>{title}</h2>
    {expanded && remainder && <p className="dt-local-content">{remainder}</p>}
    {(clipped || expanded || remainder) && <Button size="sm" className="dt-board-expand" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{t(expanded ? 'board.collapseGoal' : 'board.expandGoal')}</Button>}
  </>
}

function NativeTimeline({ source, history, waitingForHistory }: {
  source: AnalysisSession['source']
  history: ReturnType<typeof usePoll<AnalysisExcerpt>>
  waitingForHistory: boolean
}) {
  const { t } = usePanel()
  const { data, error, reload } = history
  if (waitingForHistory && error instanceof ApiError && (error.details.analysis === 'sessionUnavailable' || error.details.analysis === 'noContent'))
    return <p role="status" className="dt-hint">{t('board.waitingForHistory')}</p>
  const empty = error instanceof ApiError && error.details.analysis === 'noContent'
  return <>{error && !empty && <div className="dt-actions"><p role="alert" className="dt-error">{error.message}</p>
    <Button size="sm" onClick={() => { void reload() }}>{t('analysis.retry')}</Button></div>}
  {data ? <Timeline items={data.entries.filter(item => item.kind !== 'user').map(item =>
    ({ key: item.anchor, text: item.text, at: source === 'codex' ? undefined : item.at }))} /> : empty ? <Timeline items={[]} />
    : !error && <p className="dt-hint" role="status">{t('loading')}</p>}</>
}

interface DetailProps {
  row: BoardRow
  canShare: boolean
  catalogAvailable: boolean
  drafts: ReadonlyMap<string, InstructionDraft>
  edit: (id: string, change: (previous: InstructionDraft) => InstructionDraft) => void
  reload: () => Promise<void>
  restore: (key: string) => void
  back: () => void
}

/**
 * Render a timeline and actions bound to the selected native session or running receipt.
 * @param props - Current selection, filing controls and recipient-owned drafts.
 * @returns The detail pane shared by the home and archive.
 */
export function BoardDetail({ row, canShare, catalogAvailable, drafts, edit, reload, restore, back }: DetailProps) {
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
    row.status !== 'draft' && row.status !== 'running' && row.status !== 'waiting'
  const compose = !pending && (steer || resume || !!sharedTurnId)
  const recipient = steer ? `steer:${localId}` : sharedTurnId ? `join:${row.key}:${sharedTurnId}` : `resume:${row.key}`
  const draft = drafts.get(recipient)
  const text = draft?.text ?? ''
  const [review, setReview] = useState<{
    session: AnalysisSession
    prompt?: string
    board?: { sharedTurnId?: string; write: boolean }
    recipient?: string
  }>()
  const [original, setOriginal] = useState<{ session: AnalysisSession; task?: LocalTask; transfer: boolean }>()
  const refresh = async () => { await Promise.all([reload(), localId ? local.reload() : undefined]) }
  const place = useAction(async () => {
    await call('PUT local/board/placement', { body: { key: row.key, later: !row.later } })
    await reload()
    if (row.group === 'archive') restore(row.key)
  })
  const open = useAction(async () => { if (session) await openSession(session.id) })
  const attach = useAction(async () => {
    if (!terminal || !session) return
    await call('POST local/board/claude/:id/attach', { id: session.id, body: terminal })
    notify(t('board.terminalOpened'))
  })
  const clearSent = (destination: string, sent: string) => edit(destination, current => ({ text: current.text === sent ? '' : current.text }))
  const send = useAction(async () => {
    const prompt = text.trim()
    if (!prompt || pending || draft?.sending) return
    if (steer && localId) {
      const request = draft?.request?.key === prompt ? draft.request : { key: prompt, id: randomUUID() }
      edit(recipient, current => ({ ...current, request, sending: true }))
      try {
        await call('POST local/tasks/:id/steer', { id: localId, body: { text: prompt, requestId: request.id } })
      } catch (error) {
        edit(recipient, current => ({ ...current, sending: false }))
        throw error
      }
      clearSent(recipient, text)
      notify(t('board.sent'))
      await refresh()
    } else if (session && (resume || sharedTurnId)) {
      setReview({ session, prompt: text, recipient, board: { ...(sharedTurnId && { sharedTurnId }), write: task?.target.access === 'workspace-write' } })
    }
  })
  const events = [...task?.progress ?? []]
  if (row.latest && !events.some(item => item.kind === row.latest?.kind && item.text === row.latest.text && item.at === row.latest.at))
    events.push(row.latest)
  const localItems = events.map((item, index) => ({ key: `${task?.id}:${item.at}:${item.kind}:${index}`, text: progressText(t, item), at: item.at }))
  const label = row.group === 'attention' && row.status === 'running' ? t('board.attention')
    : row.status === 'recent' ? t('board.lastObserved') : row.status === 'waiting' ? t('board.attention') : t(`local.status.${row.status}`)
  const fileLabel = row.group === 'archive' ? 'board.restore' : row.later ? 'board.unsave' : 'board.later'
  const isDraft = row.status === 'draft'
  const history = usePoll(async () => session && call('GET analysis/session', { query: { source: session.source, id: session.id } }),
    [call, session?.source, session?.id, session?.updatedAt], nativeLive ? 15_000 : 90_000, !isDraft && !!session && !localItems.length)
  const waitingForHistory = nativeLive && session?.source === 'claude' && !history.data
  const inspect = (transfer: boolean) => { if (session) setOriginal({ session, ...(task && { task }), transfer }) }
  const taskActions = local.data && task && <TaskCard task={task} view={local.data} board reload={refresh}
    resume={(target, prompt) => setReview({ session: target, ...(prompt && { prompt }) })} />
  return <section className="dt-card dt-board-detail" aria-labelledby="dt-board-selected-title">
    <Button size="sm" className="dt-board-back" icon={<Icon name="chevron-left" />} onClick={back}>{t('board.back')}</Button>
    <header className="dt-board-detail-head">
      <div className="dt-board-status-line">
        <span className="dt-board-status" data-group={row.group}>{row.group === 'archive' ? t(row.nativeArchived ? 'board.nativeArchive' : 'board.localArchive') : label}</span>
        <Button size="sm" icon={<Icon name="bookmark" />} disabled={place.busy} onClick={() => { void place.run() }}>{t(fileLabel)}</Button>
      </div>
      <GoalHeading title={row.title} prompt={task?.prompt} />
      <p className="dt-board-meta">{t(`analysis.source.${row.source}`)}{row.cwd && <> · <span title={row.cwd}>{row.cwd.split(/[\\/]/u).filter(Boolean).at(-1) || row.cwd}</span></>}</p>
    </header>
    {local.error && <div className="dt-actions"><p className="dt-error" role="alert">{local.error.message}</p>
      <Button size="sm" onClick={() => { void local.reload() }}>{t('analysis.retry')}</Button></div>}
    <div className="dt-board-section">
      {task?.failure && <p className="dt-error" role="status">{t(`local.error.${task.failure}`)}</p>}
      {local.data && localId && <Approvals view={local.data} taskId={localId} reload={refresh} />}
      {isDraft && (taskActions || (!local.error && <p role="status" className="dt-hint">{t('loading')}</p>))}
      {nativeLive && catalogAvailable && <p className="dt-hint">{t(canJoin && !shared.data && !shared.error ? 'loading' : terminal ? 'board.terminalHint' : row.status === 'waiting' ? 'board.nativeWaiting'
        : sharedTurnId ? 'board.joinHint' : 'board.nativeRunningElsewhere')}</p>}
      {shared.error && canJoin && <div className="dt-actions"><p role="alert" className="dt-error">{shared.error.message}</p>
        <Button size="sm" onClick={() => { void shared.reload() }}>{t('analysis.retry')}</Button></div>}
      {compose && <form id="dt-board-compose" className="dt-local-form" onSubmit={(event) => { event.preventDefault(); void send.run() }}>
        <h3><label htmlFor="dt-board-instruction">{t('board.next')}</label></h3>
        <textarea id="dt-board-instruction" className="dt-textarea" rows={2} value={text} maxLength={LOCAL_PROMPT_LIMIT}
          placeholder={t('board.placeholder', { agent: t(`analysis.source.${row.source}`) })}
          onChange={(event) => { const value = event.target.value; edit(recipient, current => ({ ...current, text: value })) }} />
      </form>}
      <div className="dt-actions">
        {compose && <Button form="dt-board-compose" type="submit" variant="primary" disabled={!text.trim() || send.busy || draft?.sending}>
          {t(steer ? 'board.steer' : sharedTurnId ? 'board.join' : 'board.resume')}</Button>}
        {terminal && <Button variant="primary" disabled={attach.busy} onClick={() => { void attach.run() }}>{t('board.attachTerminal')}</Button>}
        {session?.source === 'dsh' && !control && !isDraft && <Button variant="primary" disabled={open.busy} onClick={() => { void open.run() }}>{t('board.resume')}</Button>}
        {session && !isDraft && (!localId || task) && <Button variant="outline" disabled={waitingForHistory} onClick={() => inspect(true)}>{t('local.transfer')}</Button>}
      </div>
      {!isDraft && taskActions}
    </div>
    {!isDraft && <section className="dt-board-section" aria-label={t('board.timeline')}>
      <h3>{t('board.timeline')}</h3>
      {localItems.length ? <Timeline items={localItems} /> : session
        ? <NativeTimeline source={session.source} history={history} waitingForHistory={waitingForHistory} />
        : localId && !local.data && !local.error ? <p className="dt-hint" role="status">{t('loading')}</p> : <Timeline items={[]} />}
      {row.at > 0 && <p className="dt-hint">{t('board.lastObserved')} · {fullTime(new Date(row.at).toISOString(), t('lang'))}</p>}
    </section>}
    {session && <div className="dt-actions"><Button size="sm" disabled={waitingForHistory} onClick={() => inspect(false)}>
      {t('local.original', { source: t(`analysis.source.${row.source}`) })}</Button></div>}
    {original && <ReadSession session={original.session} {...original.task && { parent: original.task }} transfer={original.transfer}
      close={() => setOriginal(undefined)} />}
    {review && <TaskForm existing={review.session} initialPrompt={review.prompt} {...review.board && { fromBoard: review.board }}
      canShare={canShare} reload={refresh} close={() => setReview(undefined)} onSent={() => {
        if (review.recipient && review.prompt !== undefined) { clearSent(review.recipient, review.prompt); restore(row.key) }
      }} />}
  </section>
}
