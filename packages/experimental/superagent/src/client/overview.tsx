/** Overview page: pending Tickets requiring human action, active system problems, 24-hour flow counts, and Executor load. */
import type { ReactElement, ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePoll, type Problem } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { TicketLine } from './rows.tsx'
import { healthText, localized, reasonLabel, valueLabel, readableMarkers } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, Section, SetupMessage } from './widgets.tsx'

function ProblemLine({ problem, onChanged }: { problem: Problem; onChanged: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const post = useAction((request: () => Promise<unknown>) => request(), { reload: onChanged })
  const row = (title: string, detail: ReactNode, route: Route | undefined, hint?: string, actions?: ReactNode) => <li
    className="dt-row dt-link dt-att dt-att-error">
    <div className="dt-row-main">
      <div className="dt-att-what">{route ? <button type="button" className="dt-open dt-open-wrap"
        onClick={() => { navigate(route) }}>{title}</button> : title}</div>
      {detail}{hint && <Hint>{hint}</Hint>}{actions && <div className="dt-row-meta dt-row-buttons">{actions}</div>}
    </div>
  </li>
  const go = (label: string, route: Route) => <Button variant="outline" size="sm" icon={<Icon name="settings"
    size={14} />} onClick={() => { navigate(route) }}>{label}</Button>
  const raw = (text: string | undefined) => text && <p className="dt-error dt-clamp dt-mono">{text}</p>
  const worded = (text: string) => <p className="dt-error">{text}</p>
  switch (problem.kind) {
    // A failed Feishu bot check pauses only the Feishu Source; other setup problems halt the entire service.
    case 'setup': return row(t(problem.place === 'feishu' ? 'problemSetupFeishu' : 'problemSetup'), <p className="dt-error"><SetupMessage
      problem={problem} /></p>,
    setupPage(problem.place), t(`problemSetupFix.${problem.place}`), <CheckSetupButton />)
    case 'no-source': return row(t('problemNoSource'), undefined, settingsRoute('source'), undefined, go(t('actionOpenSources'),
      settingsRoute('source')))
    case 'no-allowed': return row(t('problemNoAllowed'), undefined, settingsRoute('eval'), undefined, go(t('actionAddAllowed'),
      settingsRoute('eval')))
    case 'executor-paused': return row(t('problemPaused'), undefined, { page: 'execution' }, undefined,
      <ConfirmButton variant="outline" icon="play" label={t('resumeProcessing')} title={t('resumeProcessing')}
        message={t('resumeProcessingConfirm')}
        onConfirm={async () => { await call('POST executor/pause', { body: { paused: false } }); await onChanged() }} />)
    case 'runtime-error': return row(t('problemRuntime', { name: valueLabel(t, 'health', problem.name) }), raw(problem.detail), undefined)
    case 'source-error': {
      const health = problem.source.health
      return row(t('sourceError', { source: localized(t, problem.source.title) }), health.code ? worded(healthText(t, health))
        : raw(health.detail), { page: 'source' }, t('sourceErrorHint'))
    }
    case 'eval-overdue': return row(t('problemEvalOverdue', { thread: readableMarkers(t, problem.thread.title) }), undefined, { page: 'trigger',
      id: problem.thread.key })
    case 'eval-unavailable': return row(t('problemEvalUnavailable', { thread: readableMarkers(t, problem.thread.title) }), raw(reasonLabel(t,
      problem.reason)),
    { page: 'trigger', id: problem.thread.key, query: { trigger: problem.triggerId } }, undefined, <>
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={post.busy}
        onClick={() => { void post.run(() => call('POST triggers/:id/requeue', { id: problem.triggerId })) }}>{t('requeue')}</Button>
      <Button variant="outline" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={post.busy}
        onClick={() => { void post.run(() => call('POST decisions/:id/dismiss', { id: problem.decisionId })) }}>{t('dismiss')}</Button>
    </>)
    case 'outgoing': return row(t('problemReply', { source: valueLabel(t, 'source', problem.outgoing.channel.source),
      attempts: problem.outgoing.attempts }),
    raw(problem.outgoing.error), undefined)
  }
}

type Overview = ApiResponse<'GET overview'>

function problemKey(problem: Problem): string {
  switch (problem.kind) {
    case 'setup': return `${problem.kind}:${problem.place}`
    case 'runtime-error': return `${problem.kind}:${problem.name}`
    case 'source-error': return `${problem.kind}:${problem.source.id}:${problem.source.health.name}`
    case 'eval-overdue': return `${problem.kind}:${problem.thread.key}`
    case 'eval-unavailable': return `${problem.kind}:${problem.decisionId}`
    case 'outgoing': return `${problem.kind}:${problem.outgoing.id}`
    case 'no-source':
    case 'no-allowed':
    case 'executor-paused': return problem.kind
  }
}

function FlowMetric({ label, value, route }: { label: string; value: number; route?: Route | undefined }) {
  const { navigate } = usePanel()
  const reading = <>
    <span className="dt-stat-label">{label}</span>
    <span className="dt-stat-value">{value}</span>
  </>
  return <li className="dt-stat">
    {route ? <button type="button" className="dt-flow-row dt-flow-link" onClick={() => { navigate(route) }}>
      {reading}<Icon name="chevron-right" size={12} />
    </button> : <div className="dt-flow-row">{reading}<span aria-hidden="true" /></div>}
  </li>
}

function OverviewLink({ label, route }: { label: string; route: Route }) {
  const { navigate } = usePanel()
  return <button type="button" className="dt-textlink dt-more-link" onClick={() => { navigate(route) }}>
    {label}<Icon name="chevron-right" size={12} />
  </button>
}

function ExecutorSummary({ executor, waiting }: { executor: Overview['executor']; waiting: boolean }) {
  const { t } = usePanel()
  return <Section className="dt-workbench-card" title={t('term.executor')} icon="queue"
    action={<OverviewLink label={t('overviewOpenQueue')} route={{ page: 'execution' }} />}>
    {waiting ? <Hint>{t('executorWaitingSetup')}</Hint> : <>
      <div className="dt-executor-capacity">
        <span>{t('executingLabel')}</span>
        <span className="dt-executor-value">{executor.running}<span> / {executor.maxWorkers}</span></span>
      </div>
      <meter className="dt-executor-meter" min={0} max={executor.maxWorkers} value={executor.running} aria-label={t('executingLabel')} />
      <dl className="dt-executor-queue">
        <div><dt>{t('queuedLabel')}</dt><dd>{executor.queued}</dd></div>
        <div><dt>{t('idleLabel')}</dt><dd>{executor.idle}</dd></div>
      </dl>
    </>}
  </Section>
}

/**
 * Show work requiring an operator, current executor capacity, and recent source activity.
 * @returns The overview or its loading and recovery actions.
 */
export function OverviewPage(): ReactElement {
  const { t, call } = usePanel()
  const { setup } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET overview'), [call])
  const retry = useAction(reload)
  if (!data && !error) return <div role="status" aria-label={t('loading')} className="dt-overview">
    <div className="dt-workbench-card dt-overview-skeleton" aria-hidden="true" />
    <div className="dt-workbench-card dt-overview-skeleton" aria-hidden="true" />
  </div>
  return <>
    {error && <div className="dt-overview-error">
      <p className="dt-error" role="alert">{error.message}</p>
      <Button variant="outline" icon={<Icon name="refresh" />} disabled={retry.busy}
        onClick={() => { void retry.run() }}>{t('retry')}</Button>
    </div>}
    {data && <div className="dt-overview">
      <div className="dt-overview-column">
        <Section className="dt-workbench-card" title={t('pendingTickets')} count={data.person.length} icon="inbox"
          action={<OverviewLink label={t('overviewOpenTickets')} route={{ page: 'execution', query: { filter: 'open' } }} />}>
          {data.person.length ? <ul className="dt-list dt-cards">{data.person.map(ticket => <TicketLine key={ticket.id}
            ticket={ticket} question onChanged={reload} />)}</ul>
            : <div className="dt-overview-empty"><Icon name="decision" size={20} /><Hint>{t('needsYouNone')}</Hint></div>}
        </Section>
        {data.problems.length > 0 && <Section className="dt-workbench-card" title={t('problems')} count={data.problems.length} icon="alert">
          <ul className="dt-list dt-cards">{data.problems.map(problem => <ProblemLine key={problemKey(problem)} problem={problem}
            onChanged={reload} />)}</ul>
        </Section>}
      </div>
      <div className="dt-overview-column">
        <ExecutorSummary executor={data.executor} waiting={!!setup?.problem} />
        <Section className="dt-workbench-card" title={t('lastDay')} icon="clock"
          action={<OverviewLink label={t('overviewOpenActivity')} route={{ page: 'trigger', query: { filter: 'recent' } }} />}>
          <ul className="dt-overview-flow">
            <FlowMetric label={t('flowReceivedLabel')} value={data.flow.received} />
            <FlowMetric label={t('flowFilteredLabel')} value={data.flow.filtered}
              route={data.flow.filtered > 0 ? { page: 'source' } : undefined} />
            <FlowMetric label={t('flowJudgedLabel')} value={data.flow.judged} />
            <FlowMetric label={t('flowAcceptedLabel')} value={data.flow.accepted} route={{ page: 'eval', query: { window: '24h' } }} />
            {data.flow.dropped > 0 && <FlowMetric label={t('flowDroppedLabel')} value={data.flow.dropped} route={{ page: 'source' }} />}
          </ul>
        </Section>
      </div>
    </div>}
  </>
}
