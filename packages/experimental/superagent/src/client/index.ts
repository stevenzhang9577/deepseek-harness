/** Browser contributions for the Superagent panel and bundle configuration. */
import { createElement, useCallback, useEffect, useRef } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-client-locale/client'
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
  mutate: ConfigPageForm['mutate']
  hooks: { deployment: HostObservable<ConfigPageForm['state']> }
}

type PanelProps = PropsRuntime<'main'> & PropsLocale<typeof NS> & InjectFace<PanelInjected>

function PanelIcon({ size }: SidebarPanelIconOwnerProps) {
  return createElement(IconBranchOutlineRegular, { size })
}

function Panel({ t, openKnown, mutate, useDeployment }: PanelProps) {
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
  return createElement(App, { t, openSession, deploymentForm: { state, mutate } })
}

function Configuration({ t, view, form }: PropsRuntime<'plugins.row.config'> & PropsLocale<typeof NS>) {
  return createElement(PluginConfig, { t, view, form })
}

/** DSH services that own panel registration, settings, and navigation. */
export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace', 'configForms']

/**
 * Registers the main panel, sidebar navigation, and Plugin Manager row configuration.
 * @param ctx - DSH client context with the declared services.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  const form = ctx.configForms.get<Record<string, unknown>>(ENTRY)
  const face: PanelInjected = {
    openKnown: async (id, signal) => {
      await openKnownSession(ctx.sessions, brandString<SessionId>(id), (target) => { ctx.uiWorkspace.openSession(target) }, signal)
    },
    mutate: (operations, revision) => form.mutate(operations, revision),
    hooks: { deployment: form },
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, locale: NS, inject: () => face }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL, order: 10, label: () => t('panel'), locale: NS,
  }, PanelIcon))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: ROW, locale: NS }, Configuration))
}
