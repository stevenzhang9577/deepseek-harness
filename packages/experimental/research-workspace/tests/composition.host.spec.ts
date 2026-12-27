/** The shipped plugin loads through Cordis and preserves the reader-to-proposal path across restart. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as Registry from '@deepseek-ai/dsh-typert-registry'
import * as Web from '@deepseek-ai/dsh-web'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import * as Research from '../src/index.ts'
import type { ResearchJob, ResearchJobId } from '../src/types.ts'
import { createZoteroFixture, pdfDocument } from './fixtures/zotero.ts'

const firstPage = 'At most five memories.'
const secondPage = 'Each group logs input tokens.'
const otherProtocol = 'The total input token budget is fixed.'
const excerpt = { source: 's1', quote: firstPage }
const modelInput = z.object({
  idea: z.unknown().optional(),
  question: z.string().optional(),
  notes: z.array(z.unknown()).default([]),
  sources: z.array(z.object({ key: z.string(), text: z.string() })),
})
const textBlocks = z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1)

class FixtureModel extends LlmAdapter {
  calls = 0
  hold = false

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls++
    if (this.hold) {
      const signal = request.signal
      if (signal && !signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
      return
    }
    const [input] = textBlocks.parse(request.messages.at(-1)?.content)
    if (!input) throw new Error('Missing research source')
    const value = modelInput.parse(JSON.parse(input.text))
    const other = value.sources.find(source => source.text === otherProtocol)
    const tokenEvidence = other && { source: other.key, quote: otherProtocol }
    let result: object
    if (value.idea) {
      result = {
        design: {
          hypothesis: 'A budget effect remains after matching tokens.',
          comparison: 'Compare retrieval and no retrieval.', data: 'Fixed tasks and split.',
          controls: 'Use the same model and tokens.', metric: 'Compare task success rates.',
          falsification: 'No improvement under fixed tokens.', resourceEstimate: 'Two small runs.', limitations: 'One task family.',
        },
        evidence: value.sources.length ? [excerpt] : [],
        sectionEvidence: value.notes.length && value.sources.length ? {
          controls: { evidence: [excerpt], noteKeys: ['n1'] },
        } : undefined,
        openQuestions: ['Are token totals reported in the appendix?'],
      }
    } else if (value.question) {
      result = {
        comparison: [
          { paper: 'p1', task: 'Agent memory', method: 'Retrieve memory', baseline: 'No retrieval',
            metric: 'Completion rate', conditions: 'Five retrieval slots at most', evidence: [excerpt] },
          ...(tokenEvidence === undefined ? [] : [{
            paper: 'p2', task: 'Agent memory', method: 'Match input size', baseline: '', metric: '',
            conditions: 'Fixed input token budget', evidence: [tokenEvidence],
          }]),
        ],
        ideas: [{
          title: 'Match input tokens', hypothesis: 'Retrieval still helps under matched input size.',
          reasoning: 'The original only states a retrieval count cap.',
          evidence: tokenEvidence ? [excerpt, tokenEvidence] : [excerpt], uncertainty: 'Original token budget may vary.',
        }],
        openQuestions: ['Was the input token total controlled?'],
      }
    } else {
      result = {
        tldr: 'The study caps the number of retrieved memories.',
        sections: ['背景', '方法', '实验', '局限'].map(title => ({
          title, text: 'Compare memory budgets.', evidence: [tokenEvidence ?? excerpt],
        })),
      }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(result) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function boot(dir: string, configPath: string) {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    const adapter = new FixtureModel()
    ctx.llm.registerAdapter(['research-fixture'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session-persistence-jsonl', Jsonl],
      ['@deepseek-ai/dsh-storage', Storage],
      ['@deepseek-ai/dsh-storage-domain', StorageDomain],
      ['@deepseek-ai/dsh-storage-json', StorageJson],
      ['@deepseek-ai/dsh-typert-registry', Registry],
      ['@deepseek-ai/dsh-web', Web],
      ['@deepseek-ai/dsh-research-workspace', Research],
    ])
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const module = modules.get(specifier)
        if (!module) throw new Error(`Unexpected fixture import: ${specifier}`)
        return module
      },
    } as never
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    const research = ctx.get('researchWorkspace')
    if (!research) throw new Error('Research workspace did not activate')
    return {
      ctx, research, adapter,
      modelSession: (id = 'research-fixture') => harness.create(SessionId(id), {
        provider: 'research-fixture', model: 'fixture',
      }, { cwd: dir }),
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

async function awaitFinished(service: Research.ResearchWorkspace, id: ResearchJobId): Promise<ResearchJob> {
  return vi.waitFor(() => {
    const job = service.job(id)
    expect(job.status, JSON.stringify(job.items)).toBe('completed')
    return job
  }, { timeout: 6000 })
}

it('loads the opt-in bundle and preserves summaries, excerpts, corrected notes and proposal versions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-research-workspace-loader-'))
  let active: Context | undefined
  try {
    const f = createZoteroFixture()
    const path = join(dir, 'paper.pdf')
    const original = pdfDocument(firstPage, secondPage)
    await writeFile(path, original)
    f.useAttachmentUrl(pathToFileURL(path).href)
    const otherPath = join(dir, 'input-budget.pdf')
    await writeFile(otherPath, pdfDocument(otherProtocol, 'The number of retrieved items may vary.'))
    f.useSecondAttachmentUrl(pathToFileURL(otherPath).href)
    vi.stubGlobal('fetch', f.fetch)
    const configPath = join(dir, 'cordis.yml')
    // Load the same plugin row distributed in the installable bundle.
    const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const rows = patch.split('\n').slice(1).map(line => line.slice(4))
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
      '  config:', `    root: ${JSON.stringify(join(dir, 'sessions'))}`, '    compression: none',
      "- name: '@deepseek-ai/dsh-storage'",
      "- name: '@deepseek-ai/dsh-storage-json'",
      '  config:', `    root: ${JSON.stringify(join(dir, 'storage'))}`,
      "- name: '@deepseek-ai/dsh-storage-domain'", '  config:', '    backend: json',
      "- name: '@deepseek-ai/dsh-typert-registry'",
      "- name: '@deepseek-ai/dsh-web'",
      ...rows,
    ].join('\n'))

    const instance = await boot(dir, configPath)
    active = instance.ctx
    const research = instance.research
    const { id: sessionId } = await instance.modelSession()
    const [collection] = await research.collections(new AbortController().signal)
    if (!collection) throw new Error('Fixture returned no Collection')
    const library = await research.sync(collection.id)
    expect(library.papers).toHaveLength(2)
    const paper = library.papers.find(paper => paper.title === 'Fixed limits')
    if (!paper) throw new Error('Synced paper unavailable')
    const read = await research.read(paper.id)
    if (!read.content) throw new Error('Fixture PDF was not parsed')
    const evidence = { paperId: paper.id, versionId: read.content.versionId, page: 1, quote: firstPage }
    expect(await research.pdf(evidence, new AbortController().signal)).toEqual({ data: new Uint8Array(original) })
    await expect(research.savePaperNote({ paperId: paper.id, text: 'Wrong quote', evidence: { ...evidence, quote: 'Exactly five' } }))
      .rejects.toMatchObject({ code: 'RESEARCH_INVALID_EVIDENCE' })
    await research.savePaperNote({ paperId: paper.id, text: firstPage, evidence, highlight: true })
    await research.position({ paperId: paper.id, page: 2 })

    const batch = await research.summarize({ sessionId, paperIds: [paper.id] })
    await awaitFinished(research, batch.id)
    const first = (await research.read(paper.id)).summaries[0]
    expect(first).toMatchObject({ coverage: 'fulltext', sections: [{ evidence: [evidence] }, { evidence: [evidence] }, { evidence: [evidence] }, { evidence: [evidence] }] })
    const skip = await research.summarize({ sessionId, paperIds: [paper.id] })
    expect((await awaitFinished(research, skip.id)).items[0]?.status).toBe('skipped')
    expect(instance.adapter.calls).toBe(1)

    const topic = await research.createTopic('Is the input-token budget controlled?')
    const search = vi.fn(async () => ({
      content: 'An unverified synthesis', sources: [{ url: 'https://example.org/papers/token-budget', title: 'Token budgets' }],
      truncated: false,
    }))
    instance.ctx.web.registerSearchProvider({ id: 'research-fixture', available: () => true, search })
    const researched = await research.searchRelated(
      { topicId: topic.id, query: 'agent memory equal token budget' },
      new AbortController().signal,
    )
    expect(search).toHaveBeenCalledWith(
      { query: 'agent memory equal token budget', maxResults: 8 },
      expect.any(AbortSignal),
    )
    expect(researched.relatedWork?.[0]?.results).toEqual([
      { title: 'Token budgets', url: 'https://example.org/papers/token-budget' },
    ])
    const annotated = await research.addNote({ topicId: topic.id, text: 'The paper controls counts.', evidence })
    const note = annotated.notes[0]
    if (!note) throw new Error('Could not persist annotation')
    const comparison = await research.draft({
      topicId: topic.id, sessionId, paperIds: library.papers.map(paper => paper.id), expectedVersion: 0,
    })
    await awaitFinished(research, comparison.id)
    expect(research.topics()[0]?.versions[0]?.comparison.map(row => [row.conditions, row.evidence[0]?.quote]))
      .toEqual([['Five retrieval slots at most', firstPage], ['Fixed input token budget', otherProtocol]])
    const plan = await research.draft({ topicId: topic.id, sessionId, paperIds: [], expectedVersion: 1, ideaIndex: 0 })
    await awaitFinished(research, plan.id)
    await research.editNote({ topicId: topic.id, noteId: note.id, text: 'Only the maximum count is controlled.' })
    expect(research.topics()[0]?.review?.sections).toEqual([
      { heading: 'Minimal procedure and controls', noteIds: [note.id], paperIds: [] },
    ])
    await research.revise({ topicId: topic.id, expectedVersion: 2, proposal: 'Compare under exactly equal numbers of input tokens.' })

    await writeFile(path, pdfDocument('At most seven memories.', secondPage))
    const newest = await research.read(paper.id)
    expect(newest.content?.versionId).not.toBe(evidence.versionId)
    expect(research.source(paper.id, evidence.versionId).pages[0]?.text).toBe(firstPage)
    await expect(research.pdf(evidence, new AbortController().signal)).rejects.toMatchObject({ code: 'RESEARCH_PDF_UNAVAILABLE' })
    expect(research.topics()[0]?.review).toEqual({ changedNotes: [note.id], changedSources: [paper.id], sections: [] })

    instance.adapter.hold = true
    const interrupted = await research.summarize({ sessionId, paperIds: [paper.id], force: true })
    await vi.waitFor(() => { expect(instance.adapter.calls).toBe(4) }, { timeout: 5000 })
    await active.fiber.dispose()
    active = undefined
    const restarted = await boot(dir, configPath)
    active = restarted.ctx
    const saved = restarted.research.topics()[0]
    expect(saved?.versions.map(value => value.version)).toEqual([1, 2, 3])
    expect(saved?.versions.at(-1)?.proposal).toBe('Compare under exactly equal numbers of input tokens.')
    expect(saved?.notes[0]?.evidence).toEqual(evidence)
    expect(saved?.relatedWork?.[0]?.query).toBe('agent memory equal token budget')
    expect(restarted.research.source(paper.id, evidence.versionId).pages[0]?.text).toBe(firstPage)
    expect(restarted.research.library().papers.some(paper => paper.summary?.id === first?.id)).toBe(true)
    expect(restarted.research.library().lastReading).toEqual({ paperId: paper.id, page: 2 })
    expect((await restarted.research.read(paper.id)).notes).toMatchObject([{ evidence, kind: 'highlight' }])
    expect(restarted.research.job(interrupted.id).status).toBe('interrupted')
    const replacementSession = await restarted.modelSession('research-fixture-resumed')
    // Restore the original accepted version so the fixed model fixture can cite it.
    await writeFile(path, original)
    await restarted.research.resume(interrupted.id, replacementSession.id)
    await awaitFinished(restarted.research, interrupted.id)
    expect((await restarted.research.read(paper.id)).summaries).toHaveLength(2)
    expect(restarted.research.jobs().every(job => job.status === 'completed')).toBe(true)
    const personal = await restarted.research.createTopic('Would an explicit budget improve comparisons?')
    const withIdea = await restarted.research.saveIdea({
      topicId: personal.id, title: 'Match tokens', hypothesis: 'A fixed budget improves comparability.',
      expectedVersion: 0, paperIds: [],
    })
    expect(withIdea.versions[0]?.ideas[0]?.origin).toBe('researcher')
    const ownPlan = await restarted.research.draft({
      topicId: personal.id, sessionId: replacementSession.id, expectedVersion: 1, ideaIndex: 0, paperIds: [],
    })
    await awaitFinished(restarted.research, ownPlan.id)
    expect(restarted.research.topics().find(value => value.id === personal.id)?.versions.at(-1)?.proposal).toContain('## Hypothesis')
    f.removeAttachment()
    const calls = restarted.adapter.calls
    const review = await restarted.research.draft({
      topicId: topic.id, sessionId: replacementSession.id, expectedVersion: 3, ideaIndex: 0, paperIds: [],
    })
    expect(review.status).toBe('paused')
    expect(review.sources).toContainEqual(expect.objectContaining({ paperId: paper.id, kind: 'missing' }))
    expect(restarted.adapter.calls).toBe(calls)
    const jobs = await Promise.all(Array.from({ length: 41 }, () => restarted.research.summarize({
      sessionId: replacementSession.id, paperIds: [library.papers.find(item => item.id !== paper.id)!.id],
    })))
    await vi.waitFor(() => {
      expect(jobs.every(job => restarted.research.job(job.id).status === 'completed')).toBe(true)
    }, { timeout: 6000 })
    expect(restarted.research.jobs().filter(job => job.status === 'completed')).toHaveLength(40)
    expect(restarted.research.jobs()).toContainEqual(review)
    await restarted.research.resume(review.id, replacementSession.id)
    await awaitFinished(restarted.research, review.id)
    expect(restarted.research.topics().find(value => value.id === topic.id)?.versions.at(-1)?.sources)
      .toContainEqual(expect.objectContaining({ kind: 'quotation', versionId: evidence.versionId }))
  } finally {
    vi.unstubAllGlobals()
    await active?.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)
