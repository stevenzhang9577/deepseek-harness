/** Context-aware shared UI widgets: page/section headers, timestamps, Markdown rendering, and confirmation actions. */
import { useCallback, Fragment, useState, type ReactElement, type ReactNode } from 'react'
import { IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SetupProblem } from '../setup.ts'
import { Button, Icon, InfoTip, ItemButton, Modal, StateDot, type DotState, type IconName } from './controls.tsx'
import { inlines, linkify, markdownBlocks, type Inline } from './markdown.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { settingsRoute, type SettingsGroup } from './route.ts'
import { errorText, fullTime, readableMarkers, setupText, when, type T } from './text.ts'

const external = { target: '_blank', rel: 'noopener noreferrer' } as const

const destinations = [
  ['board', 'board.home'], ['chat', 'local.chat'], ['analysis', 'analysis.title'], ['automation', 'analysis.automation'],
] as const
/** Main destinations within the Superagent panel. */
export type PanelPage = typeof destinations[number][0]

/**
 * Keep the title and primary navigation mounted above every destination's scroll region.
 * @param props - Localized copy, current destination, and page selection callback.
 * @returns The shared panel header.
 */
export function PanelHeader({ t, current, onChange }: { t: T; current: PanelPage; onChange: (page: PanelPage) => void }): ReactElement {
  return <header className="dt-panel-header">
    <div className="dt-panel-header-content">
      <h1 className="dt-title">
        <span className="dt-title-icon" aria-hidden="true"><IconBranchOutlineRegular size={22} /></span>
        {t('title')}
      </h1>
      <nav className="dt-panel-nav" aria-label={t('pagesLabel')}>
        {destinations.map(([page, label]) => <ItemButton key={page} size="sm" aria-current={page === current ? 'page' : undefined}
          item={page} onAction={onChange}>{t(label)}</ItemButton>)}
      </nav>
    </div>
  </header>
}

export function When({ at }: { at: string | undefined }) {
  const { t } = usePanel()
  return <time dateTime={at} title={fullTime(at, t('lang'))}>{when(at, t('lang'))}</time>
}
export function SetupMessage({ problem, lead }: { problem: Pick<SetupProblem, 'code' | 'values'>; lead?: boolean }) {
  const { t } = usePanel()
  const text = setupText(t, problem)
  return <>
    {lead ? t('setupProblem', { detail: text }) : text}
    {problem.values.output && <span className="dt-detail dt-mono dt-clamp">{problem.values.output}</span>}
  </>
}
/**
 * Group panel content under a heading with optional context and actions.
 * @param props - Heading, content, accessories, and optional section class.
 * @returns The titled content section.
 */
export function Section({ title, count, children, action, hint, badge, icon, className }: {
  title: string
  count?: number | string
  children: ReactNode
  action?: ReactNode
  hint?: string
  badge?: ReactNode
  icon?: IconName
  className?: string
}): ReactElement {
  return <section className={className ? `dt-section ${className}` : 'dt-section'}>
    <h2 className="dt-section-title">
      {icon && <span className="dt-section-icon"><Icon name={icon} size={14} /></span>}<span className="dt-section-name">{title}</span>
      {count !== undefined && <span className="dt-count">{count}</span>}{hint && <InfoTip text={hint} />}{badge}
      {action && <span style={{ marginLeft: 'auto' }}>{action}</span>}
    </h2>
    {children}
  </section>
}
export function Hint({ children }: { children: ReactNode }) { return <p className="dt-hint">{children}</p> }
export function LabelValue({ label, value }: { label: string; value: ReactNode }) {
  return <span className="dt-lv"><span className="dt-lv-label">{label}</span> <span className="dt-lv-value">{value}</span></span>
}
export function KeyValues({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="dt-kv">{rows.map(([key, value], index) => <div key={index}
    style={{ display: 'contents' }}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
}

function ThreadReference({ id, text }: { id: string; text: string }) {
  const { call, t } = usePanel()
  const open = useAction(() => call('POST local/codex/:id/open', { id }))
  return <button type="button" className="dt-inline-link dt-thread" title={t('local.openCodex')}
    disabled={open.busy} onClick={() => { void open.run() }}>{text}</button>
}

function Inlines({ parts }: { parts: Inline[] }) {
  return <>{parts.map((part, index) => part.kind === 'bold' ? <strong key={index}>{part.text}</strong>
    : part.kind === 'code' ? <code key={index} className="dt-code">{part.text}</code>
      : part.kind === 'thread' ? <ThreadReference key={`${part.id}:${index}`} id={part.id} text={part.text} />
        : part.kind === 'link' ? <a key={index} className="dt-inline-link" href={part.url} title={part.url} {...external}>{part.text}</a>
          : <Fragment key={index}>{part.text}</Fragment>)}</>
}
/** Renders a safe Markdown subset (headings, lists, paragraphs, bold, inline code, links) without interpreting raw HTML. */
export function MarkdownLite({ text }: { text: string }) {
  const { t } = usePanel()
  return <div className="dt-md">{markdownBlocks(readableMarkers(t, text)).map((block, index) => {
    if (block.kind !== 'list') return <p key={index} className={block.kind === 'heading' ? 'dt-md-heading' : undefined}><Inlines
      parts={inlines(block.text)} /></p>
    const items = block.items.map((item, at) => <li key={at}><Inlines parts={inlines(item)} /></li>)
    return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>
  })}</div>
}
function MoreToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = usePanel()
  return <button type="button" className="dt-textlink dt-more" aria-expanded={open} onClick={onToggle}>{open ? t('collapse')
    : t('expand')}</button>
}
export function ClampText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > 480 || text.split('\n').length > 8
  const toggleOpen = useCallback(() => { setOpen(!open) }, [open])
  return <>
    <div className={long && !open ? 'dt-event-text dt-clamp-8' : 'dt-event-text'}><Inlines parts={linkify(text)} /></div>
    {long && <MoreToggle open={open} onToggle={toggleOpen} />}
  </>
}

export function ConfirmButton({ label, title, message, onConfirm, variant = 'ghost', icon }: {
  label: string
  title: string
  message: string
  onConfirm: () => Promise<unknown>
  variant?: 'ghost' | 'outline'
  icon?: IconName
}) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const confirm = useAction(onConfirm)
  const openDialog = useCallback(() => { setOpen(true) }, [])
  const closeDialog = useCallback(() => { setOpen(false) }, [])
  const confirmAction = useCallback(() => { void confirm.run().then((done) => { if (done) setOpen(false) }) }, [confirm])
  return <>
    <Button variant={variant} size="sm" icon={icon && <Icon name={icon} size={14} />} onClick={openDialog}>{label}</Button>
    <Modal open={open} onClose={closeDialog} title={title} closeLabel={t('close')} description={message}
      footer={<>
        <Button variant="ghost" onClick={closeDialog}>{t('cancel')}</Button>
        <Button variant="primary" disabled={confirm.busy}
          onClick={confirmAction}>{t('confirm')}</Button>
      </>} />
  </>
}
export function SessionButton({ sessionId, label,
  variant = 'ghost' }: { sessionId: string; label?: string; variant?: 'ghost' | 'outline' }) {
  const { t, openSession, notify } = usePanel()
  const openLinkedSession = useCallback(() => {
    openSession(sessionId).catch((error: unknown) => { notify(errorText(error)) })
  }, [openSession, sessionId, notify])
  return <Button variant={variant} size="sm" icon={<Icon name="session" size={14} />}
    onClick={openLinkedSession}>{label ?? t('openSession')}</Button>
}
export function ExternalLink({ href, children, icon = 'external' }: { href: string; children: ReactNode; icon?: IconName }) {
  return <a className="dt-inline-link dt-icon-link" href={href} {...external}><Icon name={icon} size={13} />{children}</a>
}
export function ActionLink({ href, children, icon = 'external' }: { href: string; children: ReactNode; icon?: IconName }) {
  return <a className="dt-btn dt-btn-outline dt-btn-sm" href={href} {...external}><span className="dt-btn-icon"><Icon name={icon}
    size={14} /></span>{children}</a>
}
export function StageMark({ state, icon, label }: { state: DotState; icon: IconName; label: string }) {
  return <span className="dt-stage" data-state={state}>{state === 'ongoing' ? <StateDot state="ongoing" /> : <Icon name={icon}
    size={14} />}{label}</span>
}
export function LoadState({ error, loading }: { error?: Error | undefined; loading: boolean }) {
  const { t } = usePanel()
  if (error) return <p className="dt-error" role="alert">{error.message}</p>
  return loading ? <Hint>{t('loading')}</Hint> : null
}
export function LoadMore({ onMore }: { onMore: () => void }) {
  const { t } = usePanel()
  return <Button variant="outline" size="sm" icon={<Icon name="chevron-down" size={14} />} onClick={onMore}>{t('loadMore')}</Button>
}

export function StatusHead({ hint, settings }: { hint: string; settings?: SettingsGroup }) {
  const { t, navigate } = usePanel()
  const openSettings = useCallback(() => { if (settings) navigate(settingsRoute(settings)) }, [navigate, settings])
  return <div className="dt-status-head">
    <h2 className="dt-status-title">{t('statusTitle')}<InfoTip text={hint} /></h2>
    {settings && <Button variant="ghost" size="sm" icon={<Icon name="settings" />}
      onClick={openSettings}>{t('tab.settings')}</Button>}
  </div>
}
export function PageHead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  const { back, backLabel } = usePanel()
  return <div className="dt-page-head">
    <Button variant="ghost" size="sm" icon={<Icon name="chevron-left" />} onClick={back}>{backLabel}</Button>
    <div className="dt-page-title"><h2>{title}</h2>{children && <span className="dt-actions">{children}</span>}</div>
  </div>
}
/** Trigger a host setup re-check and restart, prompting for confirmation when running Assignments would be interrupted. */
export function CheckSetupButton() {
  const { t, call, notify, restart } = usePanel()
  const { running } = usePanelData()
  const check = useCallback(async () => { await call('POST setup/check'); notify(t('setupChecking')); restart() }, [call, notify, t, restart])
  const action = useAction(check)
  const checkSetup = useCallback(() => { void action.run() }, [action])
  if (running > 0) {
    const message = t('setupCheckInterrupts', { count: running })
    return <ConfirmButton variant="outline" icon="refresh" label={t('setupCheck')} title={t('setupCheck')} message={message}
      onConfirm={check} />
  }
  const icon = <Icon name="refresh" size={14} />
  return <Button variant="outline" size="sm" icon={icon} disabled={action.busy}
    onClick={checkSetup}>{t('setupCheck')}</Button>
}
