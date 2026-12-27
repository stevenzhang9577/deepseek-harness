/** Browser contributions for the Superagent panel and bundle configuration. */
import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from './navigation.ts'
import { App } from './app.tsx'
import { AnalysisPage } from './analysis.tsx'
import { WorkbenchPage, type ProjectFolders } from './workbench.tsx'
import { useInstructionDrafts } from './instructions.ts'
import { BoardPage, useBoardNavigation } from './board.tsx'
import type { AnalysisSession } from '../analysis/contracts.ts'
import { PanelHeader, type PanelPage } from './widgets.tsx'
import { PanelProvider } from './provider.tsx'
import { PluginConfig } from './deployment.tsx'
import { en, zh, type DshSuperagentKey } from './locales.ts'
import './client.css'

const NS = 'dshSuperagent'
const ENTRY = 'dsh-superagent'
const PANEL = brandString<MainPanelId>(ENTRY)
const ROW = `@deepseek-ai/dsh-superagent#${ENTRY}`

type ClientContext = Context & { sessions: ISessions }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Copy for the Superagent panel and configuration editor. */
    dshSuperagent: DshSuperagentKey
  }
}

interface PanelInjected {
  openKnown: (id: string, signal: AbortSignal) => Promise<void>
  picker: Omit<ProjectFolders, 'paths'>
  openDraft: (prompt: string) => void
  mutate: ConfigPageForm['mutate']
  hooks: {
    deployment: HostObservable<ConfigPageForm['state']>
    analysisTarget: HostObservable<{ id?: string; revision: number }>
    historyCatalog: HostObservable<SessionListState>
  }
}

type PanelProps = PropsRuntime<'main'> & PropsLocale<typeof NS> & InjectFace<PanelInjected>

function PanelIcon({ size }: SidebarPanelIconOwnerProps) {
  return createElement(IconBranchOutlineRegular, { size })
}

function Panel({ t, openKnown, openDraft, picker, useWorkspaces, mutate, useDeployment, useAnalysisTarget,
  useHistoryCatalog }: PanelProps) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  const openSession = useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    try {
      await openKnown(id, request.signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) {
        throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      }
      throw error
    }
  }, [openKnown, t])
  const state = useDeployment(snapshot => snapshot)
  const target = useAnalysisTarget(snapshot => snapshot)
  const history = useHistoryCatalog(snapshot => snapshot)
  const workspaces = useWorkspaces(snapshot => snapshot.items)
  const paths = workspaces.flatMap(workspace => [workspace.path, ...workspace.directories?.map(item => item.path) ?? []])
  const folders = { ...picker, paths: [...new Set(paths)] }
  const instructions = useInstructionDrafts()
  const navigation = useBoardNavigation()
  const [selection, setSelection] = useState<{ page: PanelPage; revision: number; session?: AnalysisSession }>({ page: 'board', revision: 0 })
  const page = selection.revision === target.revision ? selection.page : 'analysis'
  const analyze = (session: AnalysisSession) => { setSelection({ page: 'analysis', revision: target.revision, session }) }
  const show = (next: PanelPage) => { setSelection({ page: next, revision: target.revision }) }
  const view = page === 'automation'
    ? createElement(App, { t, openSession, deploymentForm: { state, mutate } })
    : createElement(PanelProvider, { t, openSession, pollState: false,
      children: page === 'board' ? createElement(BoardPage, { instructions, navigation, analyze, folders })
        : page === 'chat' ? createElement(WorkbenchPage, { instructions, folders })
          : createElement(AnalysisPage, { key: target.revision, openDraft, history,
            ...(selection.revision === target.revision && selection.session ? { firstSession: selection.session }
              : target.id && { firstSessionId: target.id }) }),
    })
  return createElement('div', { className: 'dt-panel' }, createElement(PanelHeader, { t, current: page, onChange: show }), view)
}

function Configuration({ t, view, form }: PropsRuntime<'plugins.row.config'> & PropsLocale<typeof NS>) {
  return createElement(PluginConfig, { t, view, form })
}

/** DSH services that own panel registration, settings, and navigation. */
export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace', 'configForms', 'layout', 'contextMenus']

/**
 * Registers the main panel, sidebar navigation, and Plugin Manager row configuration.
 * @param ctx - DSH client context with the declared services.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  const form = ctx.configForms.get<Record<string, unknown>>(ENTRY)
  const target = createSnapshotStore<{ id?: string; revision: number }>({ revision: 0 })
  const desktop = (globalThis as typeof globalThis & { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } })
    .__DSH_DIRECTORY_PICKER__
  const face: PanelInjected = {
    picker: {
      async open() {
        if (desktop) return desktop.pick()
        try { return await ctx.uiWorkspace.listDirectory() }
        catch (error) {
          if (error instanceof Error && 'rpcError' in error && error.rpcError && typeof error.rpcError === 'object'
            && 'code' in error.rpcError && error.rpcError.code === 'directory-picker/unavailable') return ctx.uiWorkspace.pickDirectory()
          throw error
        }
      },
      list: path => ctx.uiWorkspace.listDirectory(path),
    },
    openKnown: async (id, signal) => {
      await openKnownSession(ctx.sessions, brandString<SessionId>(id), (target) => { ctx.uiWorkspace.openSession(target) }, signal)
    },
    openDraft: (prompt) => { ctx.uiWorkspace.startSession(undefined, { prompt, whenDraftExists: 'append' }) },
    mutate: (operations, revision) => form.mutate(operations, revision),
    hooks: { deployment: form, analysisTarget: target, historyCatalog: ctx.sessions.list },
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, locale: NS, inject: () => face }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL, order: 5, label: () => t('panel'), locale: NS,
  }, PanelIcon))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: ROW, locale: NS }, Configuration))
  for (const menu of ['session', 'sessionHeader'] as const) {
    ctx.effect(() => ctx.contextMenus.register({
      id: `${ENTRY}.analyze.${menu}`, target: menu, order: 520, observe: () => [ctx.locale],
      resolve: ({ sessionId }) => [{ id: 'analyze', label: t('analysis.fromSession'), run: () => {
        target.set({ id: sessionId, revision: target.getSnapshot().revision + 1 })
        ctx.layout.selectPanel(PANEL)
      } }],
    }), `dsh-superagent: ${menu} analysis`)
  }
}
