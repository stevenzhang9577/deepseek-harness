/** A reading summary records its exact request in the active Session and is read back through the Web protocol. */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { z } from 'zod'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { createZoteroFixture, pdfDocument } from '../../../packages/experimental/research-workspace/tests/fixtures/zotero.ts'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, readPersistedEvents, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'

const directory = fileURLToPath(new URL('../../../snapshots/web/research-reading', import.meta.url))
const bundle = fileURLToPath(new URL('../../../packages/experimental/research-workspace', import.meta.url))
const fixtureName = `session.v${SESSION_FORMAT_VERSION}.jsonl`
const title = 'Fixed limits'
const cap = 'At most five memories.'
const logged = 'Each group logs input tokens.'

const id = z.object({ id: z.string() })
const paper = id.extend({ title: z.string() })
const evidence = z.object({ paperId: z.string(), versionId: z.string(), page: z.number(), quote: z.string() })
const reading = z.object({
  paper,
  summaries: z.array(z.object({
    versionId: z.string(),
    tldr: z.string(),
    coverage: z.string(),
    coveredPages: z.array(z.number()),
    totalPages: z.number(),
    sections: z.array(z.object({ title: z.string(), text: z.string(), evidence: z.array(evidence) })),
  })),
})

async function requestRemote(scaffold: WebScaffold, method: string, args: object): Promise<Response> {
  const response = await scaffold.hostFetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args } }),
  })
  expect(response.status).toBe(200)
  return response
}

async function remote<T>(scaffold: WebScaffold, method: string, args: object, value: z.ZodType<T>): Promise<T> {
  const response = await requestRemote(scaffold, method, args)
  const result = z.object({ result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
  ]) }).parse(await response.json()).result
  if (!result.ok) throw new Error(`${method}: ${result.error.message}`)
  return result.value
}

it.skipIf(webSnapshotMode() === 'record')('keeps Research navigation fixed while restoring a scrolled topic', async () => {
  const web = await launchWebScaffold({ profile: { packages: [{ dir: bundle, enabled: true }], hmr: false } })
  onTestFinished(() => web.close())
  const question = 'How does the navigation behave in a long topic?'
  const topic = await remote(web, 'researchWorkspace/createTopic', { question }, id)
  await remote(web, 'researchWorkspace/addNote', {
    input: { topicId: topic.id, text: 'The note remains available after switching between literature and topics. '.repeat(45) },
  }, id)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1100, height: 600 } })
  await page.goto(web.authenticatedUrl)
  await page.getByRole('button', { name: 'Research', exact: true }).click()
  const tabs = page.getByRole('tablist', { name: 'Research', exact: true })
  const literature = tabs.getByRole('tab', { name: 'Literature', exact: true })
  const topics = tabs.getByRole('tab', { name: 'Topics', exact: true })
  await page.getByRole('tabpanel', { name: 'Literature', exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const positions = () => tabs.getByRole('tab').evaluateAll(elements => elements.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return { x, y, width, height, weight: getComputedStyle(element).fontWeight }
  }))
  const initial = await positions()
  await topics.click()
  const content = page.getByRole('tabpanel', { name: 'Topics', exact: true })
  await content.getByRole('heading', { name: question, exact: true }).waitFor()
  expect(await positions()).toEqual(initial)

  const scroll = (top?: number) => content.evaluate((panel, top) => {
    let scroller = panel.parentElement
    while (scroller !== null && getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement
    if (scroller === null) throw new Error('Research topics have no scroll region')
    if (top !== undefined) scroller.scrollTo({ top, behavior: 'instant' })
    return scroller.scrollTop
  }, top)
  const offset = await scroll(180)
  expect(offset).toBeGreaterThan(0)
  expect(await positions()).toEqual(initial)
  await literature.click()
  await topics.click()
  expect(await scroll()).toBe(offset)
  expect(await positions()).toEqual(initial)
})

it.skipIf(webSnapshotMode() === 'record')('replays a research summary without adding an assistant turn', async () => {
  const zotero = createZoteroFixture()
  const fetch = globalThis.fetch.bind(globalThis)
  const intercept = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    return url.origin === 'http://127.0.0.1:23119' ? zotero.fetch(input, init) : fetch(input, init)
  })
  let scaffold: WebScaffold | undefined
  try {
    const web = await launchWebScaffold({
      profile: { packages: [{ dir: bundle, enabled: true }], hmr: false },
      replayFixture: join(directory, fixtureName),
      replayOverride: join(directory, 'replay.override.json'),
      compareReplaySession: true,
    })
    scaffold = web
    // The attachment lives outside the scenario workspace just as a normal Zotero original does.
    const pdfPath = join(web.harnessHome, 'original.pdf')
    const originalPdf = pdfDocument(cap, logged)
    await writeFile(pdfPath, originalPdf)
    zotero.useAttachmentUrl(pathToFileURL(pdfPath).href)

    const { sessionId } = await remote(web, 'session/create', {
      request: { cwd: web.workspaceCwd },
    }, z.object({ sessionId: z.string().transform(SessionId) }))
    const active = web.ctx.agents.get(sessionId)
    if (active === undefined) throw new Error('The selected research Session has no Agent.')
    const originalMessages = active.session.deriveMessages()
    const [collection] = await remote(web, 'researchWorkspace/collections', {}, z.array(id))
    if (collection === undefined) throw new Error('The Zotero fixture has no collection.')
    const synced = await remote(web, 'researchWorkspace/sync', { collectionId: collection.id }, z.object({ papers: z.array(paper) }))
    const selected = synced.papers.find(item => item.title === title)
    if (selected === undefined) throw new Error('The synchronized Zotero collection has no selected paper.')
    const job = await remote(web, 'researchWorkspace/summarize', {
      input: { paperIds: [selected.id], sessionId },
    }, id)
    await expect.poll(async () => {
      const status = await remote(web, 'researchWorkspace/job', { jobId: job.id }, z.object({
        status: z.string(), items: z.array(z.object({ errorCode: z.string().optional() })),
      }))
      if (status.status === 'failed') throw new Error(`Research generation failed: ${JSON.stringify(status.items)}`)
      return status.status
    }, { timeout: 15_000 }).toBe('completed')

    const result = await remote(web, 'researchWorkspace/read', { paperId: selected.id }, reading)
    const summary = result.summaries[0]
    if (summary === undefined) throw new Error('The reading view has no summary.')
    expect(summary.coverage).toBe('fulltext')
    expect(summary.coveredPages).toEqual([1, 2])
    const citation = summary.sections[2]?.evidence[0]
    expect(citation).toEqual({ paperId: selected.id, versionId: summary.versionId, page: 2, quote: logged })
    if (citation === undefined) throw new Error('The summary has no citation to open.')
    const original = await remote(web, 'researchWorkspace/source', {
      paperId: citation.paperId, versionId: citation.versionId,
    }, z.object({ pages: z.array(z.object({ page: z.number(), text: z.string() })) }))
    expect(original.pages.find(page => page.page === citation.page)?.text).toBe(citation.quote)
    const response = await requestRemote(web, 'researchWorkspace/pdf', {
      ref: { paperId: citation.paperId, versionId: citation.versionId },
    })
    const pdf = await response.formData()
    const metadata = z.object({
      result: z.object({ ok: z.literal(true), value: z.object({ data: z.null() }) }),
      attachments: z.tuple([z.object({ path: z.tuple([z.literal('data')]), codec: z.literal('bytes'), part: z.string() })]),
    }).parse(JSON.parse(z.string().parse(pdf.get('metadata'))))
    const part = pdf.get(metadata.attachments[0].part)
    if (!(part instanceof Blob)) throw new Error('The PDF response has no binary part.')
    expect(Buffer.from(await part.arrayBuffer())).toEqual(originalPdf)

    const audit = (await readPersistedEvents(web, sessionId)).flatMap((event) => {
      const entry = pluginRecordOf(event)
      return entry?.type.startsWith('plugin:research-workspace/') ? [entry] : []
    })
    expect(audit.map(entry => entry.type)).toEqual(['plugin:research-workspace/request', 'plugin:research-workspace/result'])
    expect(audit[1]?.data).toHaveProperty('requestSeq', audit[0]?.seq)
    expect(active.session.deriveMessages()).toEqual(originalMessages)
    const { versionId: _versionId, ...snapshot } = summary
    await compareOrRefreshGolden(join(directory, 'reading.expected.json'), JSON.stringify({
      paper: result.paper.title,
      ...snapshot,
      sections: summary.sections.map(section => ({
        ...section,
        evidence: section.evidence.map(ref => ({ page: ref.page, quote: ref.quote })),
      })),
    }, null, 2), web.mode)
    zotero.removeAttachment()
    const topic = await remote(web, 'researchWorkspace/createTopic', { question: 'Which papers still have current text?' }, id)
    const review = await remote(web, 'researchWorkspace/draft', {
      input: { topicId: topic.id, expectedVersion: 0, paperIds: [selected.id], sessionId },
    }, z.object({ status: z.string() }))
    expect(review.status).toBe('paused')
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ locale: 'en-US' })
      await page.goto(web.authenticatedUrl)
      await page.getByRole('button', { name: 'Research', exact: true }).click()
      await page.getByText('Generation paused. Review sources in generation activity.', { exact: true }).click()
      await page.getByText(`${title} · Metadata only`, { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Resume', exact: true }).waitFor()
      const shots = process.env.DSH_SUPERAGENT_SCREENSHOT_DIR
      if (shots) await page.screenshot({ path: join(shots, 'research-source-review.png'), animations: 'disabled' })
      expect(active.session.deriveMessages()).toEqual(originalMessages)
    } finally {
      await browser.close()
    }
  } finally {
    try {
      await scaffold?.close()
    } finally {
      intercept.mockRestore()
    }
  }
  if (webSnapshotMode() === 'replay') await assertFixtureInventory(directory, [
    fixtureName, 'reading.expected.json', 'replay.override.json',
  ])
}, 90_000)
