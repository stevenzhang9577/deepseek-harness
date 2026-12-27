/** Shared creation and settings dialog for a Workspace's directories. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import type { WorkspaceCreateRequest, WorkspaceDirectory, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DirectoryFlowOwnerProps, WorkspacePickerProps } from './contract/slots.ts'
import css from './WorkspaceForm.module.css'

type Translate = WorkspacePickerProps['t']
type Settings = { title: string; path: string; directories: readonly WorkspaceDirectory[] }
type Failure = { text: string; stale: boolean }

type Props = {
  readonly t: Translate
  readonly canPick: boolean
  readonly renderDirectoryFlow: (owner: DirectoryFlowOwnerProps) => ReactNode
  readonly onSaved: (workspace: WorkspaceView, openSession: boolean) => void
  readonly onClose: () => void
} & (
  | {
    readonly mode: 'create' | 'select'
    readonly initial?: never
    readonly reload?: never
    readonly save: (settings: WorkspaceCreateRequest) => Promise<WorkspaceView>
  }
  | {
    readonly mode: 'edit'
    readonly initial: Settings
    readonly reload?: () => void
    readonly save: (settings: Settings) => Promise<WorkspaceView>
  }
)

function saveFailure(t: Translate, reason: unknown): Failure {
  const error = typeof reason === 'object' && reason !== null && 'rpcError' in reason ? reason.rpcError : undefined
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  const details = typeof error === 'object' && error !== null && 'details' in error ? error.details : undefined
  const path = typeof details === 'object' && details !== null && 'path' in details && typeof details.path === 'string'
    ? details.path : undefined
  switch (code) {
    case 'workspace/configuration-conflict': return { text: t('workspace.form.changed'), stale: true }
    case 'workspace/directory-conflict':
      return { text: path === undefined ? t('workspace.form.directoryConflict') : t('workspace.form.pathConflict', { path }), stale: false }
    case 'workspace/invalid-path':
      return { text: t('workspace.form.invalidPath', { path: path ?? '' }), stale: false }
    case 'workspace/folder-name-invalid': return { text: t('workspace.form.invalidFolderName'), stale: false }
    case 'workspace/folder-exists': return { text: t('workspace.form.folderExists', { path: path ?? '' }), stale: false }
    case 'workspace/folder-create-failed': return { text: t('workspace.form.folderCreateFailed'), stale: false }
    case 'workspace/name-conflict': return { text: t('workspace.form.nameConflict'), stale: false }
    case 'workspace/not-found': return { text: t('workspace.form.missing'), stale: false }
    default: return { text: t('workspace.form.saveError', { message: reason instanceof Error ? reason.message : String(reason) }), stale: false }
  }
}

function directoryName(path: string): string {
  const posix = path.startsWith('/')
  const trimmed = path.replace(posix ? /\/+$/u : /[/\\]+$/u, '')
  if (!posix && /^[A-Za-z]:$/u.test(trimmed)) return path
  return trimmed.split(posix ? '/' : /[/\\]/u).at(-1) || path
}

/**
 * Edit a draft and submit the settings as one operation.
 * @param props - Form mode, initial settings, directory picker and save actions.
 * @returns The Workspace dialog and its composed directory picker.
 */
export function WorkspaceForm(props: Props) {
  const { mode, t, initial, canPick, renderDirectoryFlow, onSaved, onClose, reload } = props
  const fieldId = useId()
  const [editedTitle, setEditedTitle] = useState(initial?.title)
  const [folders, setFolders] = useState<readonly WorkspaceDirectory[]>(() => initial === undefined
    ? []
    : [{ path: initial.path, access: 'read-write' }, ...initial.directories])
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [stale, setStale] = useState(false)
  const submitted = useRef(false)
  const firstFolder = folders[0]
  const title = editedTitle ?? (firstFolder === undefined ? '' : directoryName(firstFolder.path))
  const workingFolder = folders.find(folder => folder.access === 'read-write')
  const automaticFolder = mode !== 'edit' && firstFolder === undefined
  const blocked = saving || picking
  const canSave = !blocked && !stale && title.trim() !== '' && (automaticFolder || workingFolder !== undefined)
  useEffect(() => {
    if (!canPick) setPicking(false)
  }, [canPick])

  const picked = (selected: string): void => {
    setPicking(false)
    if (!picking) return
    if (folders.some(folder => folder.path === selected)) {
      setNotice(t('workspace.form.directoryConflict'))
      return
    }
    setFolders([...folders, { path: selected, access: firstFolder === undefined ? 'read-write' : 'read-only' }])
  }

  const submit = useCallback((openSession: boolean): void => {
    if (!canSave || submitted.current) return
    const name = title.trim()
    const request = workingFolder === undefined
      ? props.mode === 'edit' ? undefined : props.save({ title: name })
      : props.save({
        title: name,
        path: workingFolder.path,
        directories: folders.filter(folder => folder !== workingFolder),
      })
    if (request === undefined) return
    submitted.current = true
    setSaving(true)
    setNotice(undefined)
    void request.then((workspace) => {
      onSaved(workspace, openSession)
    }, (reason: unknown) => {
      submitted.current = false
      setSaving(false)
      const failure = saveFailure(t, reason)
      setNotice(failure.text)
      setStale(failure.stale)
    })
  }, [canSave, title, workingFolder, props, folders, onSaved, t])
  const close = useCallback((): void => { if (!blocked && !submitted.current) onClose() }, [blocked, onClose])
  const removeFolder = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const path = event.currentTarget.value
    setFolders(current => current.filter(item => item.path !== path))
    setNotice(undefined)
  }, [])
  const enter = (event: KeyboardEvent<HTMLInputElement>): void => {
    // IME confirmation can report keyCode 229 without isComposing.
    const composing = event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229
    if (event.key !== 'Enter' || composing) return
    event.preventDefault()
    submit(mode === 'select')
  }
  const createAndOpen = useCallback(() => { submit(true) }, [submit])
  const saveWorkspace = useCallback(() => { submit(mode === 'select') }, [submit, mode])
  const pickFolder = useCallback(() => { setNotice(undefined); setPicking(true) }, [])
  return (
    <>
      <Modal open onClose={close} closeLabel={t('close')}
        title={t(mode === 'edit' ? 'workspace.edit' : 'workspace.form.new')}
        className={css.dialog ?? ''} contentClassName={css.content ?? ''}
        footer={(
          <div className={css.actions}>
            <Button className={css.control} variant="outline" disabled={blocked} onClick={close}>{t('cancel')}</Button>
            {mode === 'create' && (
              <Button className={css.control} variant="outline" disabled={!canSave} onClick={createAndOpen}>
                {t('workspace.form.createAndOpen')}
              </Button>
            )}
            <Button className={css.control} variant="primary" disabled={!canSave} onClick={saveWorkspace}>
              {t(saving ? 'workspace.form.saving' : mode === 'edit' ? 'workspace.form.save' : 'workspace.form.create')}
            </Button>
          </div>
        )}
      >
        <div className={css.form}>
          <label className={css.field} htmlFor={fieldId}>
            <span>{t('field.workspaceName')}</span>
            <input id={fieldId} data-modal-autofocus className={css.input} value={title} disabled={blocked}
              onChange={(event) => { setEditedTitle(event.target.value); setNotice(undefined) }}
              onKeyDown={enter} />
          </label>
          <div className={css.group} role="group" aria-label={t('workspace.form.folders')}>
            <div className={css.line}>
              <span>{t('workspace.form.folders')}</span>
              <Button className={css.control} variant="outline" disabled={blocked || !canPick}
                onClick={pickFolder}>
                {t('workspace.form.addFolder')}
              </Button>
            </div>
            {automaticFolder && <p className={css.hint}>{t('workspace.form.automaticFolder')}</p>}
            {!automaticFolder && workingFolder === undefined && <p className={css.hint}>{t('workspace.form.writableFolderRequired')}</p>}
            {folders.length > 0 && (
              <ul className={css.directories}>
                {folders.map(folder => (
                  <li className={css.directory} key={folder.path}>
                    <span className={css.path}>{folder.path}</span>
                    <div className={css.directoryActions}>
                      <select className={css.permission} aria-label={t('workspace.form.access', { path: folder.path })} value={folder.access} disabled={blocked}
                        onChange={(event) => {
                          const access = event.target.value === 'read-write' ? 'read-write' : 'read-only'
                          setFolders(folders.map(item => item === folder ? { ...item, access } : item))
                          setNotice(undefined)
                        }}>
                        <option value="read-only">{t('workspace.form.readOnly')}</option>
                        <option value="read-write">{t('workspace.form.readWrite')}</option>
                      </select>
                      <Button className={css.control} variant="ghost" disabled={blocked}
                        aria-label={t('workspace.form.removeFolderFor', { path: folder.path })}
                        value={folder.path} onClick={removeFolder}>{t('workspace.form.removeFolder')}</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {(notice !== undefined || stale) && (
            <div className={css.group}>
              <p className={css.notice} role="alert">{notice ?? t('workspace.form.changed')}</p>
              {stale && reload !== undefined && (
                <div><Button className={css.control} variant="outline" onClick={reload}>{t('workspace.form.reload')}</Button></div>
              )}
            </div>
          )}
        </div>
      </Modal>
      {renderDirectoryFlow({
        open: picking && canPick,
        busy: false,
        onPicked: picked,
        onCancel: () => { setPicking(false) },
        onError: (message) => { setPicking(false); setNotice(t('workspace.form.pickerError', { message })) },
      })}
    </>
  )
}
