/**
 * Deployment settings view shared between the panel Settings tab and the DSH Plugin Manager config page.
 * Edits live machine settings through DSH `ConfigForm` and manages the optional Feishu source separately.
 */
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { useCallback, useState, type ChangeEvent } from 'react'
import { LIMITS } from '../limits.ts'
import { usePoll, type SetupView } from './api.ts'
import { Button, InfoTip, Input, Modal, Switch } from './controls.tsx'
import { SaveBar, useDraft } from './draft.tsx'
import { PanelProvider, useAction, usePanel, usePanelData } from './provider.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { setupText, type T } from './text.ts'
import { CheckSetupButton, Hint, KeyValues, LoadState, Section, SetupMessage } from './widgets.tsx'

export type DeploymentForm = ConfigPageForm | undefined
type Op = Parameters<ConfigPageForm['mutate']>[0][number]

const MACHINE_LIMITS = ['promptMaxChars', 'admissionContextMaxPages', 'admissionContextTimeoutMs'] as const
const MACHINE_INPUTS = [...MACHINE_LIMITS, 'localCodexProjectRoot', 'localCodexIdleMs', 'localClaudeModel'] as const
const CONNECTION = 'localClaudeUseUserConnection'
const MS_PER_MINUTE = 60_000
const MIN_IDLE_MINUTES = 1000 / MS_PER_MINUTE
const MAX_IDLE_MINUTES = 1440
type MachineInput = typeof MACHINE_INPUTS[number]
type MachineDraft = Record<MachineInput, string> & { [CONNECTION]: boolean | null }
const text = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value) : ''
const valueAt = (values: unknown, key: string): unknown => typeof values === 'object' && values !== null && Object.hasOwn(values, key)
  ? (values as Record<string, unknown>)[key] : undefined
function machineDraft(values: unknown): MachineDraft {
  const idle = valueAt(values, 'localCodexIdleMs')
  const fields = Object.fromEntries(MACHINE_INPUTS.map(key => [key, text(valueAt(values, key))])) as Record<MachineInput, string>
  return { ...fields, localCodexIdleMs: typeof idle === 'number' ? String(idle / MS_PER_MINUTE) : '',
    [CONNECTION]: valueAt(values, CONNECTION) === true }
}
function machineChanges(value: MachineDraft, base: MachineDraft): Op[] {
  const ops: Op[] = []
  for (const key of MACHINE_INPUTS) {
    const next = value[key].trim()
    if (next === base[key].trim()) continue
    const configured = key === 'localCodexIdleMs' ? Math.round(Number(next) * MS_PER_MINUTE)
      : key === 'localCodexProjectRoot' || key === 'localClaudeModel' ? next : Number(next)
    ops.push(next ? { op: 'set', path: [key], value: configured } : { op: 'unset', path: [key] })
  }
  const connection = value[CONNECTION]
  if (connection !== base[CONNECTION]) ops.push(connection === null ? { op: 'unset', path: [CONNECTION] }
    : { op: 'set', path: [CONNECTION], value: connection })
  return ops
}

function ResettableSwitch({ id, label, checked, disabled, resetLabel, resetDisabled, onChange, onReset }: {
  id?: string
  label: string
  checked: boolean
  disabled?: boolean
  resetLabel: string
  resetDisabled: boolean
  onChange: (checked: boolean) => void
  onReset: () => void
}) {
  return <div className="dt-actions">
    <Switch id={id} label={label} checked={checked} disabled={disabled} onChange={onChange} />
    <Button size="sm" variant="outline" disabled={disabled || resetDisabled} onClick={onReset}>{resetLabel}</Button>
  </div>
}

interface DeploymentProps {
  setup: SetupView | undefined
  form: DeploymentForm
  accounts?: boolean
}

/**
 * Display deployment settings with editing when the host supports it.
 * @param props - Machine settings, host configuration form and optional account visibility.
 * @returns Machine and Feishu forms with independent save actions.
 */
export function DeploymentPage(props: DeploymentProps) {
  return <div className="dt-form">
    <MachineDeployment {...props} />
    <FeishuDeployment />
  </div>
}

function MachineDeployment({ setup, form, accounts: showAccounts }: DeploymentProps) {
  const { t, notify } = usePanel()
  const snapshot = form?.state
  const ready = snapshot?.status === 'ready'
  const editable = ready && snapshot.writable && snapshot.revision !== undefined
  const saved = machineDraft(ready ? snapshot.value ?? setup?.machine : setup?.machine ?? snapshot?.value)
  const inherited = machineDraft(snapshot?.base)
  // Pass `revision` only while DSH serves writable values so a draft started before `ready` rebases once writable.
  const draft = useDraft({ saved, revision: editable ? snapshot.revision : undefined,
    reload: async () => {},
    save: async (value, revision, base) => {
      const ops = machineChanges(value, base)
      if (!ops.length) return { revision }
      if (!editable || !form || !await form.mutate(ops, revision)) throw new Error(t('deploymentRefused'))
      notify(t('saved'))
      // ConfigForm has accepted the authoritative snapshot already, even if the write was a no-op.
      return { revision }
    } })
  const accounts = setup?.accounts
  const stateDir = setup?.machine.stateDir ?? text(snapshot?.value?.stateDir)
  const readOnlyHint = !form ? t('deploymentNoForms')
    : snapshot?.status === 'loading' ? t('loading') : snapshot?.status === 'unavailable' ? t('deploymentUnavailable')
      : !editable ? t('deploymentReadOnly') : undefined
  const input = (key: MachineInput) => ({
    value: draft.value[key],
    disabled: !editable,
    onChange: (event: ChangeEvent<HTMLInputElement>) => { draft.edit({ ...draft.value, [key]: event.target.value }) },
  })
  const limit = (key: typeof MACHINE_LIMITS[number], label: string) => <Field label={label}>
    <Input {...input(key)} type="number" min={LIMITS[key].min} max={LIMITS[key].max} step={1} />
  </Field>
  const root = draft.value.localCodexProjectRoot.trim()
  const model = draft.value.localClaudeModel.trim()
  const rootError = root && !root.startsWith('/') ? t('deploymentCodexProjectRootInvalid') : undefined
  const modelError = model && !/^[A-Za-z0-9][^\s\p{Cc}]*$/u.test(model) ? t('deploymentClaudeModelInvalid') : undefined
  const invalid = !!(rootError || modelError)
  const connection = draft.value[CONNECTION]
  const canResetConnection = valueAt(snapshot?.user, CONNECTION) !== undefined || connection !== saved[CONNECTION] || saved[CONNECTION]
  const feishu = accounts?.feishu ? accounts.feishu.name || accounts.feishu.botId
    : setup?.feishuProblem ? setupText(t, setup.feishuProblem) : t('deploymentFeishuNone')
  const changeConnection = useCallback((next: boolean) => { draft.edit({ ...draft.value, [CONNECTION]: next }) }, [draft])
  const resetConnection = useCallback(() => { draft.edit({ ...draft.value, [CONNECTION]: null }) }, [draft])
  return <form className="dt-form" onSubmit={(event) => {
    event.preventDefault()
    if (editable && !invalid) void draft.submit()
  }}>
    <Fields disabled={draft.busy}>
      <Hint>{t('deploymentIntro')}</Hint>
      {setup?.problem && <div className="dt-row-buttons">
        <p className="dt-error" role="status"><SetupMessage problem={setup.problem} lead /></p><CheckSetupButton />
      </div>}
      {showAccounts && setup && <Section title={t('deploymentDerived')} hint={t('deploymentDerivedHint')}>
        <KeyValues rows={[[t('deploymentRepository'), accounts?.repository ?? '—'],
          [t('deploymentAgent'), accounts ? `@${accounts.agent}` : '—'], [t('deploymentFeishu'), feishu]]} />
        <Hint>{t('deploymentAccountsWhere')}</Hint>
      </Section>}
      <Section title={t('deploymentMachine')}>
        {readOnlyHint && <Hint>{readOnlyHint}</Hint>}
        {stateDir && <div className="dt-field">
          <span className="dt-field-head">{t('deploymentStateDir')}<InfoTip text={t('deploymentStateDirHint')} /></span>
          <span className="dt-mono">{stateDir}</span>
        </div>}
        <Field label={t('deploymentCodexProjectRoot')} note={rootError ? <span className="dt-error" role="alert">{rootError}</span>
          : t('deploymentCodexProjectRootHint')}>
          <Input {...input('localCodexProjectRoot')} placeholder={inherited.localCodexProjectRoot || t('deploymentCodexProjectRootDefault')}
            spellCheck={false} aria-invalid={!!rootError} />
        </Field>
        <Field label={t('deploymentCodexIdle')} note={t('deploymentCodexIdleHint')}>
          <Input {...input('localCodexIdleMs')} type="number" min={MIN_IDLE_MINUTES} max={MAX_IDLE_MINUTES} step="any"
            placeholder={inherited.localCodexIdleMs || t('deploymentCodexIdleDefault')} />
        </Field>
        <Field label={t('deploymentClaudeModel')} note={modelError ? <span className="dt-error" role="alert">{modelError}</span>
          : t('deploymentClaudeModelHint')}>
          <Input {...input('localClaudeModel')} placeholder={inherited.localClaudeModel || t('deploymentClaudeModelDefault')}
            spellCheck={false} aria-invalid={!!modelError} />
        </Field>
        <Field label={t('deploymentClaudeConnection')} hint={t('deploymentClaudeConnectionHint')}>
          <ResettableSwitch label={t('deploymentClaudeConnection')} checked={connection ?? (inherited[CONNECTION] === true)}
            disabled={!editable} resetLabel={t('deploymentResetConnection')} resetDisabled={!canResetConnection || connection === null}
            onChange={changeConnection}
            onReset={resetConnection} />
        </Field>
      </Section>
      <Section title={t('deploymentLimits')} hint={t('deploymentLimitsHint')}>
        {limit('promptMaxChars', t('deploymentPromptMaxChars'))}
        {limit('admissionContextMaxPages', t('deploymentContextPages'))}
        {limit('admissionContextTimeoutMs', t('deploymentContextTimeout'))}
      </Section>
    </Fields>
    {editable && <SaveBar {...draft} saveDisabled={invalid} onDiscard={draft.discard} />}
  </form>
}

function FeishuDeployment() {
  const { call, notify, restart, t } = usePanel()
  const { restarts } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET deployment/feishu'), [call, restarts])
  const [draft, setDraft] = useState<{ enabled: boolean | null; expected: boolean }>()
  const [confirm, setConfirm] = useState(false)
  const editable = !!data?.writable && !error
  const stale = draft !== undefined && data !== undefined && data.enabled !== draft.expected
  const edit = useCallback((enabled: boolean | null) => {
    if (!data) return
    const expected = draft?.expected ?? data.enabled
    setDraft(enabled === expected ? undefined : { enabled, expected })
  }, [data, draft])
  const save = useAction(async () => {
    if (!editable || !draft || stale) return
    try {
      const result = await call('PUT deployment/feishu', { body: draft })
      setConfirm(false)
      setDraft(undefined)
      notify(t(result.restarting ? 'savedRestarting' : 'saved'))
      if (result.restarting) restart()
    } catch (failure) {
      setConfirm(false)
      throw failure
    } finally { await reload() }
  })
  const resetEnabled = useCallback(() => { edit(null) }, [edit])
  const discardDraft = useCallback(() => { setDraft(undefined) }, [])
  const closeConfirm = useCallback(() => { if (!save.busy) setConfirm(false) }, [save])
  const cancelConfirm = useCallback(() => { setConfirm(false) }, [])
  const confirmSave = useCallback(() => { void save.run() }, [save])
  return <form className="dt-form" onSubmit={(event) => {
    event.preventDefault()
    if (editable && draft && !stale && !save.busy) setConfirm(true)
  }}>
    <Section title={t('deploymentFeishuSection')} hint={t('deploymentFeishuHint')}>
      {error ? <Hint>{t('deploymentFeishuUnavailable')}</Hint> : !data ? <Hint>{t('loading')}</Hint>
        : !editable && <Hint>{t('deploymentReadOnly')}</Hint>}
      {data && <Fields disabled={!editable || save.busy || stale}>
        <Field label={t('deploymentFeishuEnabled')}>
          <ResettableSwitch label={t('deploymentFeishuEnabled')} checked={draft?.enabled ?? data.enabled}
            resetLabel={t('deploymentResetFeishu')} resetDisabled={draft?.enabled === null} onChange={edit} onReset={resetEnabled} />
        </Field>
      </Fields>}
      {draft && <div className="dt-savebar">
        {stale ? <p className="dt-error" role="alert">{t('deploymentFeishuChanged')}</p>
          : <p className="dt-hint" aria-live="polite">{t(draft.enabled === null ? 'deploymentResetPending' : 'draftKept')}</p>}
        <Button size="sm" disabled={save.busy} onClick={discardDraft}>{t('discard')}</Button>
        <Button type="submit" size="sm" variant="primary" disabled={!editable || stale || save.busy}>{t('deploymentFeishuSave')}</Button>
      </div>}
    </Section>
    <Modal open={confirm} onClose={closeConfirm} title={t('deploymentFeishuConfirm')}
      closeLabel={t('close')} description={t('deploymentFeishuReload')} footer={<>
        <Button disabled={save.busy} onClick={cancelConfirm}>{t('cancel')}</Button>
        <Button variant="primary" disabled={!editable || stale || save.busy}
          onClick={confirmSave}>{t('confirm')}</Button>
      </>} />
  </form>
}

/** Plugin Manager config page; includes derived repository and accounts because Source settings live in the main panel. */
function PluginPage({ form }: { form: DeploymentForm }) {
  const { state, error } = usePanelData()
  return <div className="dt-embedded">
    <LoadState error={error} loading={!state && !form} />
    {(state || form || error) && <DeploymentPage setup={state?.setup} form={form} accounts />}
  </div>
}
/** DSH Plugin Manager config view entry; renders nothing in `summary` mode because DSH displays the package description. */
export function PluginConfig({ t, view, form }: { t: T; view: 'page' | 'summary'; form: DeploymentForm }) {
  return view === 'page' ? <PanelProvider t={t} interval={10_000}><PluginPage form={form} /></PanelProvider> : null
}
