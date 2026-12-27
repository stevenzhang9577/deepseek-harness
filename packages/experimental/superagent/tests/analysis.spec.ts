/** Transcript adapters and owner-reviewed model requests for local analysis. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveRetryPolicy, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { claudeEntries } from '../src/analysis/claude.ts'
import { codexEntries } from '../src/analysis/codex.ts'
import { previewRequestSchema, type AnalysisRequest, type AnalysisSource } from '../src/analysis/contracts.ts'
import { LocalAnalysis } from '../src/analysis/engine.ts'
import type { HistorySource, Transcript } from '../src/analysis/sources.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'

const route = { provider: 'fixture', model: 'reviewer' }
const request: AnalysisRequest = {
  model: route, locale: 'zh', question: 'Which call failed?', includeTools: true,
  sessions: [{ source: 'dsh', id: 'native' }, { source: 'codex', id: 'external' }],
}

function fixture(answer: unknown, transcript?: Transcript) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-session-analysis-'))
  const file = join(directory, 'db.sqlite')
  const store = new Store(file)
  const signal = new AbortController()
  onTestFinished(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const read = (source: AnalysisSource): HistorySource => ({
    list: async () => ({ sessions: [], hasMore: false }),
    session: async id => ({ source, id, title: `${source} work`, project: '/private/fictional-project', updatedAt: 1 }),
    read: async (id): Promise<Transcript> => transcript ?? ({
      session: { source, id, title: `${source} work`, project: '/private/fictional-project', updatedAt: 1 },
      entries: [
        { anchor: '1', kind: 'user', text: 'Verify the fixture checker' },
        { anchor: '2', kind: 'tool', text: 'checker: Failed (VERIFY_FAILED)' },
        { anchor: '3', kind: 'assistant', text: 'Last result pending' },
      ],
      partial: false,
    }),
  })
  const stream = vi.fn(async function* (_options: GenerateOptions): AsyncGenerator<StreamChunk> {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(answer) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const prepareCall = vi.fn<Context['llm']['prepareCall']>().mockImplementation(async config => ({
    config, stream, adapterDefaults: {}, retryPolicy: resolveRetryPolicy(undefined, 'fixture'),
  }))
  const analysis = new LocalAnalysis({
    dsh: () => read('dsh'), codex: () => read('codex'), claude: () => read('claude'), agy: () => read('agy'),
  }, { prepareCall }, store, signal.signal)
  return { analysis, prepareCall, stream, store, signal }
}

it('keeps the outcome, discloses omissions and continues through the original Unicode message by anchor', async () => {
  const session = { source: 'dsh' as const, id: 'test', title: 'Verify', updatedAt: 1 }
  const text = `${'a'.repeat(2999)}🔎${'b'.repeat(900)}verification failed`
  const entries = Array.from({ length: 17 }, (_, index) => ({ kind: 'assistant' as const, text: index === 16 ? text : 'ok', anchor: `${index}` }))
  const { analysis, signal } = fixture({}, { session, entries, partial: false })
  const page = await analysis.page(session, signal.signal)
  expect(page).toMatchObject({ before: '1', partial: true, sourcePartial: false })
  expect(page.entries.at(-1)?.text).toMatch(/verification failed$/u)
  expect(page.entries.at(-1)?.clipped).toBe(true)
  expect((await analysis.page({ ...session, before: '1' }, signal.signal)).entries).toEqual([{ kind: 'assistant', anchor: '0', text: 'ok' }])
  const first = await analysis.page({ ...session, message: { anchor: '16', offset: 0 } }, signal.signal)
  expect(first.entries[0]).toMatchObject({ message: { anchor: '16', offset: 2999 } })
  const last = await analysis.page({ ...session, message: { anchor: '16', offset: 2999 } }, signal.signal)
  expect(first.entries[0]!.text + last.entries[0]!.text).toBe(text)
  await expect(analysis.page({ ...session, before: 'missing' }, signal.signal)).rejects.toMatchObject({ reason: 'sessionUnavailable' })
  const single = fixture({}, { session, entries: [{ kind: 'tool', anchor: 'result', text: 'x'.repeat(900) + ' test failed!' }], partial: false })
  const outcome = await single.analysis.page(session, signal.signal)
  expect(outcome.partial).toBe(true)
  expect(outcome.entries[0]?.text).toContain('test failed!')
})

it('sends the approved evidence once, saves the request, and reopens exact citations', async () => {
  const result = { findings: [{ kind: 'failure', text: 'The fixture checker failed.', tentative: false, evidence: ['E2'] }], nextStep: null }
  const { analysis, prepareCall, stream, store } = fixture(result)
  const preview = await analysis.preview(request)
  expect(preview.excerpts.map(excerpt => excerpt.entries.map(entry => entry.id))).toEqual([['E1', 'E2', 'E3'], ['E4', 'E5', 'E6']])
  expect(prepareCall).not.toHaveBeenCalled()
  expect(analysis.recent()).toEqual([])
  const report = await analysis.analyze(preview.id)
  expect(stream).toHaveBeenCalledTimes(1)
  const sent = stream.mock.calls[0]![0]
  expect(sent.tools).toBeUndefined()
  expect(JSON.stringify(sent.messages)).toContain('checker: Failed (VERIFY_FAILED)')
  expect(JSON.stringify(sent.messages)).not.toContain('/private/fictional-project')
  expect(store.get(KV.analysis.record(preview.id))?.request.messages).toEqual(sent.messages)
  expect(analysis.report(preview.id)).toEqual(report)
  expect(analysis.recent().map(({ id }) => id)).toEqual([preview.id])
  await expect(analysis.analyze(preview.id)).rejects.toMatchObject({ reason: 'previewExpired' })
  expect(stream).toHaveBeenCalledTimes(1)
})

it('honors excluded tools and refuses to save unknown citations', async () => {
  const result = { findings: [{ kind: 'failure', text: 'An unsupported claim.', tentative: false, evidence: ['E99'] }], nextStep: null }
  const { analysis, store, stream } = fixture(result)
  const preview = await analysis.preview({ ...request, includeTools: false })
  expect(preview.excerpts.every(excerpt => excerpt.entries.every(entry => entry.kind !== 'tool'))).toBe(true)
  await expect(analysis.analyze(preview.id)).rejects.toMatchObject({ reason: 'resultInvalid' })
  expect(JSON.stringify(stream.mock.calls[0]![0].messages)).not.toContain('VERIFY_FAILED')
  expect(store.get(KV.analysis.record(preview.id))?.report).toBeUndefined()
  expect(analysis.recent()).toEqual([])
  expect(() => analysis.report(preview.id)).toThrow()
})

it('accepts ordinary session IDs and rejects paths and repeated selections', () => {
  expect(previewRequestSchema.safeParse(request).success).toBe(true)
  expect(previewRequestSchema.safeParse({ ...request, retention: true }).success).toBe(false)
  expect(previewRequestSchema.safeParse({ ...request, sessions: [request.sessions[0], request.sessions[0]] }).success).toBe(false)
  expect(previewRequestSchema.safeParse({ ...request, sessions: [{ source: 'dsh', id: '../outside' }] }).success).toBe(false)
})

it('rejects new retention recommendations and can reopen legacy reports', async () => {
  const finding = { kind: 'open', text: 'Read the task.', tentative: false, evidence: ['E1'] }
  const { analysis, store } = fixture({ findings: [finding], nextStep: null,
    retention: [{ session: 1, verdict: 'archive', text: 'Looks complete.', evidence: ['E1'] }] })
  const preview = await analysis.preview({ ...request, includeTools: false, sessions: [request.sessions[1]!] })
  expect(preview.excerpts[0]?.partial).toBe(true)
  await expect(analysis.analyze(preview.id)).rejects.toMatchObject({ reason: 'resultInvalid' })
  const legacy = { id: preview.id, createdAt: 1, sessions: preview.excerpts.map(excerpt => excerpt.session), preview,
    result: { findings: [], nextStep: null, retention: [{ session: 1, verdict: 'keep' as const, text: 'Previous review', evidence: ['E1'] }] } }
  store.set(KV.analysis.record(preview.id), { ...store.get(KV.analysis.record(preview.id))!, report: legacy })
  expect(analysis.report(preview.id)).toEqual(legacy)
})

it('keeps visible external messages and tool facts while leaving private reasoning out', () => {
  expect(claudeEntries([
    { uuid: 'message', session_id: 'history', type: 'assistant', parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Visible answer' }] } },
    { uuid: 'result', session_id: 'history', type: 'user', parent_tool_use_id: null, parent_agent_id: null,
      message: { content: [{ type: 'tool_result', is_error: true, content: 'failure' }] } },
  ])).toEqual([
    { anchor: 'message:1', kind: 'assistant', text: 'Visible answer' },
    { anchor: 'result:0', kind: 'tool', text: 'Tool failed\nfailure' },
  ])
  expect(codexEntries([{ id: 'turn', status: 'completed', items: [
    { id: 'hidden', type: 'reasoning', text: 'private' },
    { id: 'command', type: 'commandExecution', exitCode: 2, status: 'failed', aggregatedOutput: 'failure' },
  ] }])).toEqual([{ anchor: 'turn:command', kind: 'tool', text: 'Command · failed · exit 2\nfailure' }])
})
