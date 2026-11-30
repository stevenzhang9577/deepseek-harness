/** Register the research panel, native conversation handoff, and the evidence tab. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import remoteDefinition from '@deepseek-ai/dsh-research-workspace/remote'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { EvidenceHandoff, EvidenceSidebar, EvidenceTitle, ResearchNavIcon, type PendingCitation } from './EvidenceSidebar.tsx'
import { ResearchPanel } from './ResearchPanel.tsx'
import { en, NS, zh } from './locales.ts'
import { createResearchNavigation } from './navigation.ts'
import type { ResearchActions } from './view-types.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Retain the conversation while adding a paper citation or asking the Host to use its model. */
    researchWorkspace: unknown
  }
}

const PANEL = brandString<MainPanelId>('research-workspace')
const EVIDENCE_KIND = 'research-evidence'
const EVIDENCE_TAB = '@deepseek-ai/dsh-research-workspace/evidence'

/** Install the Remote before waiting on the feature's UI services. */
export const inject = ['remote']

async function unwrap<T>(result: Promise<RemoteResult<T>>): Promise<T> {
  const settled = await result
  if (!settled.ok) throw settled.error
  return settled.value
}

function mountUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'research workspace: locale')
  const t = ctx.locale.bind(NS)
  const navigation = createResearchNavigation()
  const pendingCitation = createSnapshotStore<PendingCitation | undefined>(undefined)
  const citation = ctx.remote.researchWorkspace
  let defaultSession: Promise<SessionId> | undefined
  let savedPosition = Promise.resolve()

  function sessionId(): Promise<SessionId> {
    const selected = ctx.uiSession.adapter.current.getSnapshot().key
    const active = Object.values(ctx.sessions.list.getSnapshot().byId).find(item => item.id === selected)
    if (active !== undefined) return Promise.resolve(active.id)
    defaultSession ??= ctx.sessions.create().catch((error: unknown) => {
      defaultSession = undefined
      throw error
    })
    return defaultSession
  }

  async function withSession<T>(run: (id: SessionId) => Promise<T>): Promise<T> {
    const id = await sessionId()
    return ctx.sessions.using(id, { source: 'researchWorkspace' }, () => run(id))
  }

  const api: ResearchActions = {
    collections: () => unwrap(citation.collections()),
    library: () => unwrap(citation.library()),
    sync: collectionId => unwrap(citation.sync(collectionId)),
    read: paperId => unwrap(citation.read(paperId)),
    source: (paperId, versionId) => unwrap(citation.source(paperId, versionId)),
    pdf: async (paperId, versionId, signal) => (await unwrap(citation.pdf({ paperId, versionId }, signal))).data,
    loadPdfRenderer: () => ctx.pdfRenderer.load(),
    topics: () => unwrap(citation.topics()),
    createTopic: question => unwrap(citation.createTopic(question)),
    addNote: (topicId, text, evidence) => unwrap(citation.addNote({ topicId, text, ...(evidence === undefined ? {} : { evidence }) })),
    searchRelated: (topicId, query) => unwrap(citation.searchRelated({ topicId, query })),
    saveIdea: (topicId, title, hypothesis, paperIds, expectedVersion) => unwrap(citation.saveIdea({
      topicId, title, hypothesis, paperIds, expectedVersion,
    })),
    editNote: (topicId, noteId, text) => unwrap(citation.editNote({ topicId, noteId, text })),
    position: (position) => {
      const next = savedPosition.then(() => unwrap(citation.position(position)))
      savedPosition = next.catch(() => {})
      return next
    },
    savePaperNote: (paperId, text, evidence, highlight) => unwrap(citation.savePaperNote({
      paperId, text, ...(evidence === undefined ? {} : { evidence }), ...(highlight === undefined ? {} : { highlight }),
    })),
    markRead: (paperId, read) => unwrap(citation.markRead(paperId, read)),
    summarize: (paperIds, force) => withSession(id => unwrap(citation.summarize({
      paperIds, sessionId: id, ...(force === undefined ? {} : { force }),
    }))),
    draft: (topicId, paperIds, expectedVersion, ideaIndex) => withSession(id => unwrap(citation.draft({
      topicId, paperIds, sessionId: id, expectedVersion, ...(ideaIndex === undefined ? {} : { ideaIndex }),
    }))),
    revise: (topicId, proposal, expectedVersion) => unwrap(citation.revise({ topicId, proposal, expectedVersion })),
    jobs: () => unwrap(citation.jobs()),
    pause: jobId => unwrap(citation.pause(jobId)),
    resume: jobId => withSession(id => unwrap(citation.resume(jobId, id))),
    retry: jobId => withSession(id => unwrap(citation.retry(jobId, id))),
    discuss: async (title, evidence) => {
      const id = await sessionId()
      await ctx.sessions.using(id, { source: 'researchWorkspace', facets: { conversation: true } }, (reference) => {
        const label = t('reader.quoteLabel', { title, page: evidence.page })
        const version = evidence.versionId
        const prompt = [label, version, formatQuoteText(evidence.quote)].join('\n\n')
        const input = ctx.conversation.input.for(reference.binding.ctx)
        const inserted = input.insertQuote(prompt, { label, title, detail: version, body: evidence.quote })
        if (!inserted) {
          const prepared = ctx.conversation.input.requestDraftInitialization(reference.binding, { prompt, whenDraftExists: 'append' })
          if (prepared === 'blocked') throw new Error('The conversation could not accept a draft.')
        }
        pendingCitation.set({ sessionId: id, citation: { kind: EVIDENCE_KIND, title, evidence } })
        ctx.uiWorkspace.openSession(id)
      })
    },
  }

  ctx.remoteAccess.whenAccess('researchWorkspace/library', function* () {
    yield ctx.sidebarRightTabs.register({ id: EVIDENCE_TAB, kind: EVIDENCE_KIND, title: () => t('topic.openEvidence') })
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: PANEL, locale: NS, store: navigation, inject: () => ({ api }),
    }, ResearchPanel))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: PANEL, order: 54, locale: NS, label: () => t('nav.research'),
    }, ResearchNavIcon))
    yield ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: EVIDENCE_TAB, locale: NS,
      inject: () => ({
        readSource: api.source, readPdf: api.pdf, loadPdfRenderer: api.loadPdfRenderer,
        openWorkspace: () => { ctx.layout.selectPanel(PANEL) },
      }),
    }, EvidenceSidebar))
    yield ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title', key: EVIDENCE_TAB, locale: NS,
    }, EvidenceTitle))
    yield ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
      name: 'conversation.session.header.actions', id: 'research-evidence.open', locale: NS,
      inject: () => ({
        hooks: { pendingCitation },
        openCitation: (request: PendingCitation) => {
          if (pendingCitation.getSnapshot() !== request || ctx.sidebarRight.mounted.getSnapshot() !== request.sessionId) return false
          try {
            ctx.sidebarRight.openContent(EVIDENCE_KIND, request.citation, { key: request.citation.evidence.paperId })
            pendingCitation.set(undefined)
            return true
          } catch (error) {
            ctx.logger.warn('research evidence tab could not open:', error)
            return false
          }
        },
      }),
    }, EvidenceHandoff))
  })
}

/**
 * Mount the generated client Remote and the web-only extension seats.
 * @param ctx - plugin context.
 * @returns disposer for the UI before its Remote contribution.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(remoteDefinition)
  const ui = ctx.inject([
    'remote.researchWorkspace', 'remoteAccess', 'slots', 'locale', 'layout', 'sessions', 'uiSession', 'uiWorkspace',
    'conversation', 'sidebarRight', 'sidebarRightTabs', 'pdfRenderer',
  ], mountUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmountRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmountRemote()
  }
}
