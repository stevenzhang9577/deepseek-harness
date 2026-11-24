import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createZoteroFixture as fixture, pdfDocument } from './fixtures/zotero.ts'

async function catalog(f: ReturnType<typeof fixture>) {
  const collections = await f.source.collections()
  const selected = collections[0]!
  const child = collections[1]!
  const papers = await f.source.papers(selected.id)
  return { selected, child, papers }
}

describe('Zotero personal library connector', () => {
  it('keeps descendant membership and deduplicates repeated items across paginated collections', async () => {
    const f = fixture()
    const { selected, child, papers } = await catalog(f)
    expect(child.parentId).toBe(selected.id)
    expect(papers).toHaveLength(2)
    expect(papers[0]).toMatchObject({
      collectionIds: [selected.id, child.id],
      title: 'Fixed limits',
      authors: ['Alice Example'],
      year: 2021,
      doi: '10.1000/example',
    })
    expect((await f.source.papers(selected.id)).map(paper => paper.id)).toEqual(papers.map(paper => paper.id))
    expect(await f.source.read(papers[1]!.id)).toBeUndefined()
  })

  it('rejects saved collection and item identities after the Zotero profile changes', async () => {
    const f = fixture()
    const { selected, papers } = await catalog(f)
    f.switchProfile()
    const before = f.requests()
    await expect(f.source.papers(selected.id)).rejects.toMatchObject({ code: 'RESEARCH_ZOTERO_NOT_FOUND' })
    await expect(f.source.attachment(papers[0]!.id)).rejects.toMatchObject({ code: 'RESEARCH_ZOTERO_NOT_FOUND' })
    expect(f.requests() - before).toBe(2)
    expect((await f.source.collections())[0]!.id).not.toBe(selected.id)
  })

  it('rejects a collection snapshot assembled across different catalog versions', async () => {
    const f = fixture()
    const { selected } = await catalog(f)
    f.changeWhileReading()
    await expect(f.source.papers(selected.id)).rejects.toMatchObject({ code: 'RESEARCH_ZOTERO_RESPONSE_INVALID' })
  })

  it('extracts physical PDF pages and identifies replacement bytes at the same original path', async () => {
    const f = fixture()
    const { papers } = await catalog(f)
    const paper = papers[0]!
    const dir = await mkdtemp(join(tmpdir(), 'dsh-research-zotero-'))
    try {
      const path = join(dir, 'Paper with spaces.pdf')
      const first = pdfDocument('At most five memories (per call).', 'Each group logs input tokens.')
      await writeFile(path, first)
      f.useAttachmentUrl(pathToFileURL(path).href)
      const reading = await f.source.read(paper.id)
      expect(reading?.content).toEqual({
        paperId: paper.id,
        versionId: createHash('sha256').update(first).digest('hex'),
        pageCount: 2,
        pages: [
          { page: 1, text: 'At most five memories (per call).' },
          { page: 2, text: 'Each group logs input tokens.' },
        ],
      })
      await writeFile(path, pdfDocument('At most ten memories.', 'Each group logs input tokens.'))
      const attachment = await f.source.attachment(paper.id)
      expect(attachment?.versionId).not.toBe(reading?.content.versionId)
      expect(Buffer.from(attachment!.pdf).subarray(0, 5).toString()).toBe('%PDF-')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a network attachment and preserves page coverage when extraction is limited', async () => {
    const f = fixture({ maxPdfPages: 1 })
    const { papers } = await catalog(f)
    const paper = papers[0]!
    f.useAttachmentUrl('https://example.org/paper.pdf')
    await expect(f.source.attachment(paper.id)).rejects.toMatchObject({ code: 'RESEARCH_PDF_UNAVAILABLE' })
    const dir = await mkdtemp(join(tmpdir(), 'dsh-research-coverage-'))
    try {
      const path = join(dir, 'coverage.pdf')
      await writeFile(path, pdfDocument('Abstract and method.', 'Results and limitations.'))
      f.useAttachmentUrl(pathToFileURL(path).href)
      expect((await f.source.read(paper.id))?.content).toMatchObject({
        pageCount: 2,
        pages: [{ page: 1, text: 'Abstract and method.' }],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
