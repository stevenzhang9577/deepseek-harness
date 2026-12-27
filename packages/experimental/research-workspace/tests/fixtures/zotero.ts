import { expect } from 'vitest'
import { ZoteroSource, type ZoteroSourceOptions } from '../../src/literature.ts'

const collectionKey = 'ROOT0001'
const childKey = 'CHILD001'
const paperKey = 'PAPER001'
const pdfKey = 'ATTACH01'
const secondPaperKey = 'PAPER002'
const secondPdfKey = 'ATTACH02'
const api = '/api/users/0'

function row(key: string, data: Record<string, unknown>, version = 1) {
  return { key, version, data }
}

/** A paginated Local API fixture and mutable attachment reference. */
export function createZoteroFixture(options: Omit<ZoteroSourceOptions, 'fetch'> = {}) {
  let identity = 'zotero-one'
  let mutateCatalog = false
  let fileLocation: string | undefined
  let secondFileLocation: string | undefined
  let requestCount = 0
  const catalog = new Map<string, unknown[]>([
    [`${api}/collections`, [
      row(collectionKey, { name: 'Research', parentCollection: false }),
      row(childKey, { name: 'Comparative studies', parentCollection: collectionKey }),
      row('OTHER001', { name: 'Unrelated', parentCollection: false }),
    ]],
    [`${api}/collections/${collectionKey}/items/top`, [
      row(paperKey, {
        itemType: 'journalArticle',
        title: 'Fixed limits',
        abstractNote: 'Comparative study.',
        creators: [{ firstName: 'Alice', lastName: 'Example', creatorType: 'author' }],
        date: '2021/09/10',
        DOI: '10.1000/example',
      }),
      row('NOTE0001', { itemType: 'note' }),
    ]],
    [`${api}/collections/${childKey}/items/top`, [
      row(paperKey, { itemType: 'journalArticle', title: 'An older snapshot' }, 0),
      row(secondPaperKey, { itemType: 'preprint', title: 'Abstract only' }),
    ]],
    [`${api}/items/${paperKey}/children`, [
      row(pdfKey, { itemType: 'attachment', contentType: 'application/pdf', parentItem: paperKey }),
      row('ONLINE01', { itemType: 'attachment', contentType: 'application/pdf', linkMode: 'linked_url' }, 2),
    ]],
    [`${api}/items/${secondPaperKey}/children`, []],
  ])
  const request: typeof fetch = async (input, init) => {
    requestCount++
    const url = new URL(input instanceof Request ? input.url : input)
    expect(url.origin).toBe('http://127.0.0.1:23119')
    expect(init?.method).toBe('GET')
    expect(init?.redirect).toBe('manual')
    const headers = new Headers({ 'zotero-api-version': '3', 'zotero-server-id': identity })
    if (url.pathname === '/api/') return new Response('Nothing to see here.', { headers })
    expect(new Headers(init?.headers).get('zotero-server-id')).toBe(identity)
    if ([pdfKey, secondPdfKey].some(key => url.pathname === `${api}/items/${key}/file/view/url`)) {
      const location = url.pathname.includes(secondPdfKey) ? secondFileLocation : fileLocation
      if (!location) throw new Error('No fixture file location was assigned')
      headers.set('location', location)
      return new Response(null, { status: 302, headers })
    }
    const records = catalog.get(url.pathname)
    if (!records) throw new Error(`Unexpected fixture request: ${url.pathname}`)
    const start = Number(url.searchParams.get('start'))
    // Exercise a short page with remaining results, as Zotero can cap a response.
    headers.set('total-results', String(records.length))
    headers.set('last-modified-version', mutateCatalog && !url.pathname.endsWith('/collections') ? '2' : '1')
    return Response.json(records.slice(start, start + 1), { headers })
  }
  return {
    source: new ZoteroSource({ ...options, fetch: request }),
    fetch: request,
    switchProfile: () => { identity = 'zotero-two' },
    changeWhileReading: () => { mutateCatalog = true },
    useAttachmentUrl: (value: string) => { fileLocation = value },
    removeAttachment: () => { catalog.set(`${api}/items/${paperKey}/children`, []) },
    useSecondAttachmentUrl: (value: string) => {
      secondFileLocation = value
      catalog.set(`${api}/items/${secondPaperKey}/children`, [
        row(secondPdfKey, { itemType: 'attachment', contentType: 'application/pdf', parentItem: secondPaperKey }),
      ])
      catalog.set(`${api}/collections/${childKey}/items/top`, [
        row(paperKey, { itemType: 'journalArticle', title: 'An older snapshot' }, 0),
        row(secondPaperKey, { itemType: 'preprint', title: 'Fixed input tokens' }),
      ])
    },
    requests: () => requestCount,
  }
}

/** Build a two-page PDF using plain ASCII text and a standard font. */
export function pdfDocument(first: string, second: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...[first, second].map((text) => {
      const literal = text.replace(/[\\()]/g, character => '\\' + character)
      const data = `BT /F1 12 Tf 72 700 Td (${literal}) Tj ET`
      return `<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}\nendstream`
    }),
  ]
  const offsets = [0]
  let body = '%PDF-1.7\n'
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body))
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = Buffer.byteLength(body)
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body)
}
