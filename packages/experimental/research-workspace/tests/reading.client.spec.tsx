// @vitest-environment jsdom
/** Reader behavior with exact PDF revisions, author notes, and the native-chat draft action. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LibraryView } from '../src/client/LibraryView.tsx'
import { ProposalBody } from '../src/client/ProposalBody.tsx'
import { RelatedWork } from '../src/client/RelatedWork.tsx'
import { PaperReader } from '../src/client/PaperReader.tsx'
import { PdfView } from '../src/client/SourceView.tsx'
import { TopicView } from '../src/client/TopicView.tsx'
import { en, type ResearchT } from '../src/client/locales.ts'
import type { ReadingLocation, ResearchActions } from '../src/client/view-types.ts'
import type { CollectionId, ContentVersionId, EvidenceRef, NoteId, PaperId, PaperReading, ResearchTopic, SummaryId, TopicId } from '../src/types.ts'

const paperId = brandString<PaperId>('paper')
const topicId = brandString<TopicId>('topic')
const now = '2026-01-01T00:00:00Z'
const original = brandString<ContentVersionId>('1'.repeat(64))
const updated = brandString<ContentVersionId>('2'.repeat(64))
const quote = 'Each method may return at most five memories.'
const ref: EvidenceRef = { paperId, versionId: original, page: 4, quote }
const topic: ResearchTopic = { id: topicId, question: 'Were input token budgets matched?', notes: [], versions: [], updatedAt: now }
const reading: PaperReading = {
  paper: { id: paperId, title: 'Memory under a strict cap', authors: ['Researcher'], abstract: '', collectionIds: [] },
  content: { paperId, versionId: updated, pages: [{ page: 1, text: 'New PDF version.' }] },
  summaries: [
    { id: brandString<SummaryId>('first'), paperId, tldr: 'Only the abstract was read.', coverage: 'abstract', createdAt: now, sections: [] },
    { id: brandString<SummaryId>('latest'), paperId, versionId: original, tldr: 'The rule is an upper bound.', coverage: 'partial', createdAt: now,
      coveredPages: [4], totalPages: 5, sections: [{ title: 'Evaluation', text: 'The actual input lengths could vary.', evidence: [ref] }] },
  ],
  notes: [],
}
const t: ResearchT = (key, params) => {
  const template: string = Object.hasOwn(en, key) ? en[key as keyof typeof en] : key
  return template.replace(/\{([^{}]+)\}/gu, (_, name: string) => {
    const value = params?.[name]
    return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  })
}

const prohibited = async (): Promise<never> => { throw new Error('unexpected test action') }

function api(overrides: Partial<ResearchActions> = {}): ResearchActions {
  return {
    collections: prohibited, library: prohibited, sync: prohibited, read: async () => reading,
    source: async () => ({ paperId, versionId: original, pageCount: 5, pages: [{ page: 4, text: 'Evaluation protocol\n' + quote }] }),
    pdf: prohibited, loadPdfRenderer: prohibited, topics: prohibited, createTopic: prohibited,
    addNote: async () => topic, editNote: prohibited, searchRelated: prohibited, saveIdea: prohibited,
    savePaperNote: prohibited, markRead: prohibited, position: prohibited,
    summarize: prohibited, draft: prohibited, revise: prohibited, jobs: prohibited, pause: prohibited,
    resume: prohibited, retry: prohibited, discuss: async () => {},
    ...overrides,
  }
}

function reader(service: ResearchActions, location: ReadingLocation, onPage: (value: ReadingLocation) => void): ReactNode {
  return <PaperReader location={location} generationRevision={0} topics={[topic]} selectedTopic={topicId}
    api={service} onPage={onPage} onPaper={() => {}} onTopic={() => {}} onBack={() => {}}
    onSummary={() => {}} busy={false} t={t} />
}

let root: Root
let container: HTMLElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function show(element: ReactNode): Promise<void> {
  await act(async () => { root.render(element) })
}

async function click(label: string): Promise<void> {
  const target = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === label)
  if (target === undefined) throw new Error('Missing button: ' + label)
  await act(async () => { target.click() })
}

async function changeText(selector: string, value: string): Promise<void> {
  const target = container.querySelector(selector)
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) throw new Error('Missing text control')
  const type = target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(type, 'value')?.set?.call(target, value)
    target.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('research reading', () => {
  it('keeps one PDF open and cancels its old page render when navigating', async () => {
    type Renderer = Awaited<ReturnType<ResearchActions['loadPdfRenderer']>>
    const document = { numPages: 2, getPage: prohibited }
    const dispose = vi.fn(async () => {})
    const openPdf = vi.fn<Renderer['openPdf']>(() => ({ document: Promise.resolve(document), dispose }))
    const renderPdfPage = vi.fn<Renderer['renderPdfPage']>()
      .mockImplementationOnce(async (_document, _page, _canvas, signal) => {
        const pending = Promise.withResolvers<{ width: number; height: number }>()
        signal.addEventListener('abort', () => { pending.reject(signal.reason) }, { once: true })
        return pending.promise
      })
      .mockResolvedValue({ width: 612, height: 792 })
    const loadPdfRenderer = vi.fn<ResearchActions['loadPdfRenderer']>(async () => ({ openPdf, renderPdfPage }))
    const bytes = new Uint8Array([37, 80, 68, 70])
    const readPdf = vi.fn<ResearchActions['pdf']>(async () => bytes)
    const view = (page: number) => <PdfView paperId={paperId} versionId={original}
      readPdf={readPdf} loadPdfRenderer={loadPdfRenderer} page={page} title={reading.paper.title} t={t} />

    await show(view(1))
    const firstPage = renderPdfPage.mock.calls[0]
    expect(firstPage?.[1]).toBe(1)
    expect(container.querySelector('canvas')?.hidden).toBe(true)
    await show(view(2))
    expect(firstPage?.[3].aborted).toBe(true)
    const next = container.querySelector('canvas')
    expect(next).not.toBe(firstPage?.[2])
    expect(next?.hidden).toBe(false)
    expect(next?.getAttribute('aria-label')).toBe('Memory under a strict cap, page 2')
    expect(renderPdfPage.mock.calls[1]?.[1]).toBe(2)
    expect(openPdf.mock.calls[0]?.[0]).toBe(bytes)
    expect(readPdf).toHaveBeenCalledTimes(1)
    await show(null)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('shows the most recent summary and follows its citation to the earlier PDF version', async () => {
    const service = api({ source: vi.fn(api().source) })
    const onPage = vi.fn<(value: ReadingLocation) => void>()
    await show(reader(service, { paperId, page: 1 }, onPage))
    expect(container.textContent).toContain('The rule is an upper bound.')
    expect(container.textContent).toContain('Consulted 1 of 5 pages')
    await click('Page 4')
    expect(onPage).toHaveBeenCalledWith({ paperId, page: 4, evidence: ref })
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: vi.fn(), configurable: true })
    try {
      await show(reader(service, { paperId, page: 4, evidence: ref }, onPage))
    } finally {
      if (originalScroll !== undefined) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
    expect(service.source).toHaveBeenCalledWith(paperId, original)
    expect(container.querySelector('mark')?.textContent).toBe(quote)
    expect(container.textContent).toContain('Earlier PDF version')
  })

  it('sends the exact selected passage to the topic and the conversation', async () => {
    const addNote = vi.fn<ResearchActions['addNote']>(async () => topic)
    const discuss = vi.fn<ResearchActions['discuss']>(async () => {})
    const sourceReading = { ...reading, content: { paperId, versionId: original, pages: [{ page: 4, text: quote }] } }
    const savePaperNote = vi.fn<ResearchActions['savePaperNote']>(async () => ({
      ...sourceReading, content: undefined,
      notes: [{ id: brandString<NoteId>('highlight'), createdAt: now, kind: 'highlight', text: quote, evidence: ref }],
    }))
    const service = api({ read: async () => sourceReading, addNote, discuss, savePaperNote })
    await show(reader(service, { paperId, page: 4 }, () => {}))
    const paragraph = Array.from(container.querySelectorAll('p')).find(item => item.textContent === quote)
    if (paragraph === undefined) throw new Error('Missing source text')
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    selection?.addRange(range)
    await act(async () => { paragraph.dispatchEvent(new MouseEvent('pointerup', { bubbles: true })) })
    await click('Discuss in chat')
    expect(discuss).toHaveBeenCalledWith(reading.paper.title, ref)
    await click('Add to topic')
    await click('Save to topic')
    expect(addNote).toHaveBeenCalledWith(topicId, quote, ref)
    expect(container.textContent).toContain('Saved to Were input token budgets matched?')
    await click('Save highlight')
    expect(savePaperNote).toHaveBeenCalledWith(paperId, quote, ref, true)
    expect(container.querySelector('mark')?.textContent).toBe(quote)
    await click('Notes')
    expect(container.textContent).toContain('Saved highlights')
  })
})


describe('research topic authoring', () => {
  it('saves a researcher hypothesis with no selected input and requests only the entered public search string', async () => {
    const onIdea = vi.fn<Parameters<typeof TopicView>[0]['onIdea']>(async () => true)
    await show(<TopicView topic={topic} topics={[topic]} papers={[]} selection={[]} creating={false} busy={false}
      onCreateMode={() => {}} onSelect={() => {}} onCreate={async () => false} onNote={async () => false}
      onEvidence={() => {}} onCompare={() => {}} onRevise={async () => false} onCopy={() => {}} onDownload={() => {}}
      onSearch={async () => false} onIdea={onIdea} t={t} />)
    await click('Use my own idea')
    await changeText('input[aria-label="Idea title"]', 'Evidence grouping')
    await changeText('textarea[aria-label="What do you predict will happen?"]', 'Grouping may reduce repeated citations.')
    await click('Save idea')
    expect(onIdea).toHaveBeenCalledWith('Evidence grouping', 'Grouping may reduce repeated citations.', [], 0)
    const onSearch = vi.fn<Parameters<typeof RelatedWork>[0]['onSearch']>(async () => true)
    await show(<RelatedWork records={[]} busy={false} onSearch={onSearch} t={t} />)
    const disclosure = container.querySelector('details > summary')
    if (!(disclosure instanceof HTMLElement)) throw new Error('Missing related-work disclosure')
    await act(async () => { disclosure.click() })
    expect(container.textContent).toContain('Only the query is sent to the configured search provider.')
    await changeText('input[type="search"]', 'public input-budget evaluation')
    await click('Search')
    expect(onSearch).toHaveBeenCalledWith('public input-budget evaluation')
  })

  it('jumps to the specific proposal section whose paper version changed', async () => {
    await show(<ProposalBody revision={{
      version: 3, createdAt: now, kind: 'generated', paperIds: [paperId], comparison: [], ideas: [], openQuestions: [],
      proposal: '## Data\n\nFixed evaluation corpus.\n\n## Baseline\n\nBM25 baseline.',
      proposalEvidence: [ref],
      proposalSections: [
        { heading: 'Data', text: 'Fixed evaluation corpus.', evidence: [ref], noteIds: [] },
        { heading: 'Baseline', text: 'BM25 baseline.', evidence: [], noteIds: [] },
      ],
    }} changes={[{ heading: 'Data', noteIds: [], paperIds: [paperId] }]} onEvidence={() => {}}
    paperTitle={() => reading.paper.title} t={t} />)
    const link = container.querySelector('a[href^="#"]')
    if (link === null) throw new Error('Missing section anchor')
    const target = document.getElementById(link.getAttribute('href')?.slice(1) ?? '')
    expect(link.textContent).toBe('Data')
    expect(target?.textContent).toContain('Fixed evaluation corpus.')
    expect(target?.textContent).toContain('PDF updated · Memory under a strict cap')
    expect(container.textContent).toContain('BM25 baseline.')
  })

  it('develops a specific committed idea and keeps edits after a revision conflict', async () => {
    const current: ResearchTopic = {
      ...topic,
      versions: [{
        version: 3, createdAt: now, kind: 'generated', paperIds: [paperId], comparison: [],
        ideas: [{ title: 'Compare matched input', hypothesis: 'Match observed total tokens.', reasoning: 'The limit is an upper bound.',
          uncertainty: 'Actual token usage has not been published.', evidence: [ref] }],
        proposal: 'Use a fixed token budget.', proposalEvidence: [ref], openQuestions: [],
      }],
    }
    const onCompare = vi.fn<Parameters<typeof TopicView>[0]['onCompare']>()
    const onRevise = vi.fn<Parameters<typeof TopicView>[0]['onRevise']>(async () => false)
    const onDownload = vi.fn<Parameters<typeof TopicView>[0]['onDownload']>()
    await show(<TopicView topic={current} topics={[current]} papers={[reading.paper]} selection={[]} creating={false} busy={false}
      onCreateMode={() => {}} onSelect={() => {}} onCreate={async () => false} onNote={async () => false}
      onEvidence={() => {}} onCompare={onCompare} onRevise={onRevise} onCopy={() => {}} onDownload={onDownload}
      onSearch={async () => false} onIdea={async () => false} t={t} />)
    await click('Develop experiment plan')
    expect(onCompare).toHaveBeenCalledWith([paperId], 3, 0)
    await click('Download Markdown')
    expect(onDownload).toHaveBeenCalledWith(current.question, 3, expect.stringContaining(original))
    expect(onDownload).toHaveBeenCalledWith(current.question, 3, expect.stringContaining(quote))
    await click('Edit plan')
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit plan"]')
    if (editor === null) throw new Error('Missing proposal editor')
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
    await act(async () => {
      descriptor?.set?.call(editor, 'Control the total input tokens for all conditions.')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Save revision')
    expect(onRevise).toHaveBeenCalledWith('Control the total input tokens for all conditions.', 3)
    expect(editor.value).toBe('Control the total input tokens for all conditions.')
  })
})


describe('research library', () => {
  it('syncs the selected Zotero collection and selects only the papers matching the search', async () => {
    const collection = { id: brandString<CollectionId>('collection'), title: 'Agent Memory' }
    const other = { ...reading.paper, id: brandString<PaperId>('second'), title: 'Long-running training' }
    const onSync = vi.fn<Parameters<typeof LibraryView>[0]['onSync']>(async () => true)
    const onSelect = vi.fn<Parameters<typeof LibraryView>[0]['onSelect']>()
    const view = (synced: boolean): ReactNode => <LibraryView
      value={synced ? { collection, papers: [reading.paper, other] } : { papers: [] }}
      selected={[]} busy={false} onSelect={onSelect} onOpen={() => {}} onResume={() => {}}
      onCollections={async () => [collection]} onSync={onSync} onSummary={() => {}} onTopic={() => {}} t={t}
    />
    await show(view(false))
    await click('Choose a collection')
    const picker = container.querySelector('select')
    if (picker === null) throw new Error('Missing Zotero picker')
    await act(async () => {
      picker.value = collection.id
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click('Sync')
    expect(onSync).toHaveBeenCalledWith(collection.id)
    await show(view(true))
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')
    if (search === null) throw new Error('Missing paper search')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'strict cap')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain(reading.paper.title)
    expect(container.textContent).not.toContain(other.title)
    const selectAll = container.querySelector<HTMLInputElement>('label input[type="checkbox"]')
    if (selectAll === null) throw new Error('Missing filtered selection control')
    await act(async () => { selectAll.click() })
    expect(onSelect).toHaveBeenCalledWith([paperId])
  })
})
