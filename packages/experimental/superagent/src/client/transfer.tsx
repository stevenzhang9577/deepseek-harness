/** Reviewable cross-agent handoff built locally from visible, cited history. */
import { useRef, useState, type ReactElement } from 'react'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { analysisSources, type AnalysisExcerpt, type AnalysisSource } from '../analysis/contracts.ts'
import { LOCAL_PROMPT_LIMIT, type LocalTask } from '../local/contracts.ts'
import { Button, Input, Modal } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import type { T } from './text.ts'

function transferText(t: T, excerpt: AnalysisExcerpt, task?: LocalTask) {
  const { entries, session } = excerpt
  const cite = (entry: typeof entries[number]) => `[${entry.anchor}] ${entry.text.slice(0, 700)}`
  const goal = entries.find(entry => entry.kind === 'user')
  const evidence = entries.filter(entry => entry.kind === 'tool').slice(-4).map(cite)
  const last = entries.findLast(entry => entry.kind === 'assistant')
  const paths = new Set(task?.artifacts ?? [])
  const fileReference = /(?:^|[\s`"'(])((?:\.{0,2}\/|[\w.-]+\/)[^\s`"'<>()[\]]+\.[\w-]{1,12})/gu
  for (const entry of entries) for (const match of entry.text.matchAll(fileReference)) {
    if (paths.size < 12 && match[1]) paths.add(match[1].slice(0, 320))
  }
  return t('local.transferBody', { source: `${t(`analysis.source.${session.source}`)} · ${session.id}`, goal: task?.prompt.slice(0, 1000) || (goal && cite(goal)) || session.title,
    evidence: evidence.join('\n') || t('local.noEvidence'), files: [...paths].join('\n') || t('local.noEvidence'),
    next: (last && cite(last)) || task?.response?.slice(-700) || t('local.noEvidence') })
}

/**
 * Preview a cross-agent handoff without starting either session.
 * @param props - Selected evidence and optional originating task.
 * @returns Editable instructions, destination and project permissions.
 */
export function TransferEditor({ excerpt, parent, close }: {
  excerpt: AnalysisExcerpt
  parent?: LocalTask | undefined
  close: () => void
}): ReactElement {
  const { t, call, notify } = usePanel()
  const { session } = excerpt
  const providers = analysisSources.filter(source => source !== session.source)
  const [to, setTo] = useState<AnalysisSource>(session.source === 'codex' ? 'claude' : 'codex')
  const [folder, setFolder] = useState(parent?.cwd ?? session.project ?? '')
  const [write, setWrite] = useState(false)
  const [prompt, setPrompt] = useState(() => transferText(t, excerpt, parent))
  const request = useRef<{ body: string; id: string }>(undefined)
  const send = useAction(async () => {
    const title = t('local.transferTitle', { title: (parent?.title || session.title || session.id).slice(0, 70) })
    const access = to === 'agy' ? 'agy-native' as const : write ? 'workspace-write' as const : 'read-only' as const
    const body = { target: { kind: 'new' as const, source: to, cwd: folder.trim(), access },
      title, prompt: prompt.trim(), transfer: { from: { source: session.source, id: session.id }, ...(parent && { parentId: parent.id }) } }
    const fingerprint = JSON.stringify(body)
    if (request.current?.body !== fingerprint) request.current = { body: fingerprint, id: randomUUID() }
    await call('POST local/tasks', { body: { ...body, id: request.current.id } })
    notify(t('local.transferSent'))
    close()
  })
  return <Modal open onClose={() => { if (!send.busy) close() }} title={t('local.transfer')} closeLabel={t('close')}
    description={t('local.transferNotice')} footer={<Button variant="primary" disabled={send.busy || !folder.trim().startsWith('/') || !prompt.trim()}
      onClick={() => { void send.run() }}>{t('local.dispatch')}</Button>}>
    <div className="dt-local-form">
      <label className="dt-local-field">{t('local.provider')}<select className="dt-select" aria-label={t('local.provider')} value={to} onChange={(event) => {
        const source = providers.find(item => item === event.target.value); if (source) setTo(source)
      }}>{providers.map(item => <option key={item} value={item}>{t(`analysis.source.${item}`)}</option>)}</select></label>
      <label className="dt-local-field">{t('local.project')}<Input value={folder} onChange={(event) => { setFolder(event.target.value) }} /></label>
      <label className="dt-local-field">{t('local.permissions')}{to === 'agy' ? <span className="dt-hint">{t('local.agyPermissions')}</span>
        : <select className="dt-select" aria-label={t('local.permissions')} value={write ? 'write' : 'read'} onChange={(event) => { setWrite(event.target.value === 'write') }}>
          <option value="read">{t('local.readOnly')}</option><option value="write">{t('local.write')}</option></select>}</label>
      {excerpt.partial && <p className="dt-hint">{t('analysis.coverage')}</p>}
      <label className="dt-local-field">{t('local.transferSheet')}<textarea className="dt-textarea" rows={11} maxLength={LOCAL_PROMPT_LIMIT} value={prompt}
        onChange={(event) => { setPrompt(event.target.value) }} /></label>
    </div>
  </Modal>
}
