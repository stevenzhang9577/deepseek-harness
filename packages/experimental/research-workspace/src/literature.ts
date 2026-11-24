/** Read-only Zotero Desktop connector and versioned PDF text extraction. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PDFPageProxy } from 'pdfjs-dist'
import { ResearchError } from './error.ts'
import type { CollectionId, ContentVersionId, Paper, PaperContent, PaperId, PaperPage, ZoteroCollection } from './types.ts'

const ZOTERO_LOCAL_URL = 'http://127.0.0.1:23119/api/'
const API_VERSION = '3'
const PAGE_SIZE = 100
const MAX_JSON_BYTES = 8 * 1024 * 1024
const MAX_FILE_URL_BYTES = 16 * 1024
const KEY = /^[A-Z0-9]{8}$/
const IDENTIFIER = /^([0-9a-f]{64}):([A-Z0-9]{8})$/
const PDF_SIGNATURE = Buffer.from('%PDF-')
const NON_PAPERS = new Set(['attachment', 'note', 'annotation'])

/** Limits for one Zotero adapter; omitted fields take the connector defaults. */
export interface ZoteroSourceOptions {
  /** Deadline per request, including its response body, in milliseconds. */
  requestTimeoutMs?: number
  /** Largest original PDF accepted, in bytes. */
  maxPdfBytes?: number
  /** Maximum number of PDF pages examined. */
  maxPdfPages?: number
  /** Maximum normalized text retained from a PDF, in characters. */
  maxExtractedChars?: number
  /** Maximum number of records returned by one collection synchronization. */
  maxListEntries?: number
  /** Replace network I/O in tests while preserving endpoint and request semantics. */
  fetch?: typeof fetch
}

interface LocalIdentity {
  header: string | null
  namespace: string
  catalogVersion?: string
}

interface ZoteroRow {
  key: string
  version: number
  data: Record<string, unknown>
  meta: Record<string, unknown>
}

/** A connector for the active local personal Zotero library. */
export class ZoteroSource {
  private readonly requestTimeoutMs: number
  private readonly maxPdfBytes: number
  private readonly maxPdfPages: number
  private readonly maxExtractedChars: number
  private readonly maxListEntries: number
  private readonly fetch: typeof fetch

  /** @param options - Connector limits and optional fixture transport. */
  constructor(options: ZoteroSourceOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.maxPdfBytes = options.maxPdfBytes ?? 50 * 1024 * 1024
    this.maxPdfPages = options.maxPdfPages ?? 300
    this.maxExtractedChars = options.maxExtractedChars ?? 750_000
    this.maxListEntries = options.maxListEntries ?? 10_000
    this.fetch = options.fetch ?? globalThis.fetch
  }

  /**
   * List collections, preserving parent identity.
   * @param signal - Cancels outstanding Zotero requests when supplied.
   * @returns Collections from the current local library, including descendants.
   */
  async collections(signal?: AbortSignal): Promise<ZoteroCollection[]> {
    const identity = await this.identity(signal)
    return this.listCollections(identity, signal)
  }

  /**
   * Read the complete current membership of a collection and its descendants.
   * @param collectionId - Namespaced collection identifier from this adapter.
   * @param signal - Cancels outstanding Zotero requests when supplied.
   * @returns One paper per Zotero item with its membership in the selected subtree.
   */
  async papers(collectionId: CollectionId, signal?: AbortSignal): Promise<Paper[]> {
    const identity = await this.identity(signal)
    objectKey(collectionId, identity)
    const collections = await this.listCollections(identity, signal)
    const root = collections.find(collection => collection.id === collectionId)
    if (!root) throw new ResearchError('RESEARCH_ZOTERO_NOT_FOUND', 'The selected Zotero collection no longer exists.')
    const children = new Map<CollectionId, ZoteroCollection[]>()
    for (const collection of collections) {
      if (!collection.parentId) continue
      const siblings = children.get(collection.parentId) ?? []
      siblings.push(collection)
      children.set(collection.parentId, siblings)
    }
    const records = new Map<string, { row: ZoteroRow; membership: CollectionId[] }>()
    const seen = new Set<CollectionId>()
    const pending = [root]
    for (const collection of pending) {
      if (seen.has(collection.id)) throw invalidResponse('Zotero returned a circular collection hierarchy.')
      seen.add(collection.id)
      for (const child of children.get(collection.id) ?? []) pending.push(child)
      const key = objectKey(collection.id, identity)
      const rows = await this.rows(`users/0/collections/${key}/items/top`, identity, signal)
      for (const row of rows) {
        const itemType = requiredText(row.data.itemType)
        if (NON_PAPERS.has(itemType) || row.data.deleted === true || row.data.deleted === 1) continue
        const previous = records.get(row.key)
        if (previous) {
          previous.membership.push(collection.id)
          if (row.version > previous.row.version) previous.row = row
        } else {
          records.set(row.key, { row, membership: [collection.id] })
          if (records.size > this.maxListEntries) throw listLimit()
        }
      }
    }
    return Array.from(records.values(), ({ row, membership }) => toPaper(row, membership, identity))
  }

  /**
   * Open a paper's local PDF and extract text by page from those exact bytes.
   * @param paperId - Namespaced paper identifier from the active Zotero library.
   * @param signal - Cancels network requests, file reads between chunks and PDF extraction when supplied.
   * @returns PDF bytes and versioned pages, or undefined when Zotero lists no local PDF attachment.
   */
  async read(paperId: PaperId, signal?: AbortSignal): Promise<{ content: PaperContent; pdf: Uint8Array } | undefined> {
    const attachment = await this.attachment(paperId, signal)
    if (!attachment) return undefined
    return { content: await this.extract(paperId, attachment, signal), pdf: attachment.pdf }
  }

  /**
   * Read the original attachment without running the text parser.
   * @param paperId - Namespaced paper identifier from the active Zotero library.
   * @param signal - Cancels the operation when supplied.
   * @returns PDF bytes and their SHA-256 identity, or undefined when no local PDF attachment exists.
   */
  async attachment(paperId: PaperId, signal?: AbortSignal): Promise<{ versionId: ContentVersionId; pdf: Uint8Array } | undefined> {
    const identity = await this.identity(signal)
    const key = objectKey(paperId, identity)
    const rows = await this.rows(`users/0/items/${key}/children`, identity, signal)
    const attachment = rows.filter(row => isPdfAttachment(row, key)).sort(compareAttachments)[0]
    if (!attachment) return undefined
    const response = await this.request(`users/0/items/${attachment.key}/file/view/url`, '', signal, identity, true)
    const location = await attachmentLocation(response, signal)
    const pdf = await readOriginalPdf(location, this.maxPdfBytes, signal)
    const versionId = brandString<ContentVersionId>(createHash('sha256').update(pdf).digest('hex'))
    return { pdf, versionId }
  }

  /**
   * Extract page text after the caller has checked the attachment digest against its cache.
   * @param paperId - The same paper passed to attachment().
   * @param attachment - Unmodified result returned by attachment().
   * @param signal - Cancels PDF extraction when supplied.
   * @returns Extracted text tied to the original PDF version.
   */
  async extract(
    paperId: PaperId, attachment: { versionId: ContentVersionId; pdf: Uint8Array }, signal?: AbortSignal,
  ): Promise<PaperContent> {
    const parsed = await this.extractPdf(attachment.pdf, signal)
    return { paperId, versionId: attachment.versionId, ...parsed }
  }

  private async identity(signal?: AbortSignal): Promise<LocalIdentity> {
    const response = await this.request('', '', signal)
    const header = response.headers.get('Zotero-Server-ID')
    await response.body?.cancel()
    const namespace = createHash('sha256').update(header === null ? 'legacy-local' : `zotero-server:${header}`).digest('hex')
    return { header, namespace }
  }

  private async request(
    path: string, query: string, signal?: AbortSignal, identity?: LocalIdentity, allowRedirect = false,
  ): Promise<Response> {
    const headers = new Headers({ 'Zotero-API-Version': API_VERSION })
    if (identity?.header) headers.set('Zotero-Server-ID', identity.header)
    const timeout = AbortSignal.timeout(this.requestTimeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response: Response
    try {
      response = await this.fetch(`${ZOTERO_LOCAL_URL}${path}${query}`, { method: 'GET', headers, redirect: 'manual', signal: requestSignal })
    } catch (cause) {
      signal?.throwIfAborted()
      throw new ResearchError('RESEARCH_ZOTERO_UNAVAILABLE', 'Open Zotero Desktop and check that its Local API is enabled.', { cause })
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel()
      throw new ResearchError('RESEARCH_ZOTERO_DENIED', 'Enable access through the Zotero Desktop Local API.')
    }
    if (response.status === 412 || (identity && identity.header !== response.headers.get('Zotero-Server-ID'))) {
      await response.body?.cancel()
      throw new ResearchError('RESEARCH_ZOTERO_NOT_FOUND', 'The active Zotero profile changed. Open the original profile or select a collection again.')
    }
    if (response.status === 404) {
      await response.body?.cancel()
      if (!path) throw new ResearchError('RESEARCH_ZOTERO_UNAVAILABLE', 'Open Zotero Desktop and check that its Local API is enabled.')
      throw new ResearchError('RESEARCH_ZOTERO_NOT_FOUND', 'The Zotero object is no longer available.')
    }
    const redirect = allowRedirect && response.status >= 300 && response.status < 400
    if ((!response.ok && !redirect) || response.headers.get('Zotero-API-Version') !== API_VERSION) {
      await response.body?.cancel()
      throw invalidResponse('Zotero Desktop did not return a supported Local API response.')
    }
    return response
  }

  private async rows(path: string, identity: LocalIdentity, signal?: AbortSignal): Promise<ZoteroRow[]> {
    const rows = new Map<string, ZoteroRow>()
    let start = 0
    while (true) {
      const response = await this.request(path, `?format=json&start=${start}&limit=${PAGE_SIZE}`, signal, identity)
      const version = response.headers.get('Last-Modified-Version')
      if (version !== null) {
        if (identity.catalogVersion !== undefined && version !== identity.catalogVersion) {
          await response.body?.cancel()
          throw invalidResponse('Zotero updated the catalog during synchronization. Sync the collection again.')
        }
        identity.catalogVersion = version
      }
      const raw = await readJson(response, signal)
      if (!Array.isArray(raw)) throw invalidResponse('Zotero returned an invalid catalog page.')
      const totalHeader = response.headers.get('Total-Results')
      const total = totalHeader === null ? null : Number(totalHeader)
      if (total !== null && (!Number.isSafeInteger(total) || total < 0)) throw invalidResponse('Zotero returned an invalid catalog size.')
      if (total !== null && total > this.maxListEntries) throw listLimit()
      for (const value of raw) {
        const row = parseRow(value)
        if (rows.has(row.key)) throw invalidResponse('Zotero repeated a catalog entry. Sync the collection again.')
        rows.set(row.key, row)
        if (rows.size > this.maxListEntries) throw listLimit()
      }
      start += raw.length
      if (total === null ? raw.length < PAGE_SIZE : start >= total) return Array.from(rows.values())
      if (raw.length === 0) throw invalidResponse('Zotero changed the catalog during synchronization. Sync the collection again.')
    }
  }

  private async listCollections(identity: LocalIdentity, signal?: AbortSignal): Promise<ZoteroCollection[]> {
    const rows = await this.rows('users/0/collections', identity, signal)
    return rows.map(({ key, data }) => {
      const title = requiredText(data.name)
      const id = brandString<CollectionId>(`${identity.namespace}:${key}`)
      const parent = data.parentCollection
      if (!parent) return { id, title }
      if (typeof parent !== 'string' || !KEY.test(parent)) throw invalidResponse('Zotero returned an invalid parent collection.')
      const parentId = brandString<CollectionId>(`${identity.namespace}:${parent}`)
      return { id, title, parentId }
    })
  }

  private async extractPdf(pdf: Uint8Array, signal?: AbortSignal): Promise<{ pages: PaperPage[]; pageCount: number }> {
    signal?.throwIfAborted()
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
    signal?.throwIfAborted()
    const loading = getDocument({
      data: pdf.slice(),
      standardFontDataUrl: `${root}${sep}standard_fonts${sep}`,
      cMapUrl: `${root}${sep}cmaps${sep}`,
      disableFontFace: true,
      useSystemFonts: false,
      useWasm: false,
      useWorkerFetch: false,
    })
    let closing: Promise<void> | undefined
    const close = () => closing ??= loading.destroy()
    const abort = () => { void close().catch(() => undefined) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const document = await loading.promise
      const pages: PaperPage[] = []
      let remaining = this.maxExtractedChars
      for (let page = 1; page <= Math.min(document.numPages, this.maxPdfPages); page++) {
        signal?.throwIfAborted()
        const pdfPage = await document.getPage(page)
        const text = await readPageText(pdfPage, remaining, signal)
        if (text === undefined) break
        remaining -= text.length
        if (text) pages.push({ page, text })
      }
      signal?.throwIfAborted()
      return { pages, pageCount: document.numPages }
    } catch (cause) {
      signal?.throwIfAborted()
      throw new ResearchError('RESEARCH_PDF_INVALID', 'The Zotero attachment could not be parsed as PDF.', { cause })
    } finally {
      signal?.removeEventListener('abort', abort)
      await close()
    }
  }
}

async function readPageText(page: PDFPageProxy, budget: number, signal?: AbortSignal): Promise<string | undefined> {
  type TextChunk = Awaited<ReturnType<PDFPageProxy['getTextContent']>>
  const stream = page.streamTextContent() as ReadableStream<TextChunk>
  let text = ''
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted()
      for (const item of chunk.items) {
        if (!('str' in item)) continue
        const part = item.str.replace(/[^\S\n]+/g, ' ') + (item.hasEOL ? '\n' : ' ')
        if (text.length + part.length > budget + 1) return undefined
        text += part
      }
    }
    return text.replace(/ *\n */g, '\n').trim()
  } finally {
    page.cleanup()
  }
}

function objectKey(id: CollectionId | PaperId, identity: LocalIdentity): string {
  const match = IDENTIFIER.exec(id)
  if (!match || match[1] !== identity.namespace || !match[2]) {
    throw new ResearchError('RESEARCH_ZOTERO_NOT_FOUND', 'This Zotero item belongs to a different profile or is unavailable.')
  }
  return match[2]
}

function invalidResponse(message: string, options?: ErrorOptions): ResearchError {
  return new ResearchError('RESEARCH_ZOTERO_RESPONSE_INVALID', message, options)
}

function listLimit(): ResearchError {
  return new ResearchError('RESEARCH_SOURCE_LIMIT', 'The Zotero collection exceeds the configured item limit.')
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value))
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.trim() || undefined
}

function requiredText(value: unknown): string {
  const text = optionalText(value)
  if (!text) throw invalidResponse('Zotero returned an incomplete catalog entry.')
  return text
}

function parseRow(value: unknown): ZoteroRow {
  const wrapper = record(value)
  const data = record(wrapper?.data)
  const key = wrapper?.key
  if (!data || typeof key !== 'string' || !KEY.test(key)) throw invalidResponse('Zotero returned an invalid catalog entry.')
  const rawVersion = wrapper?.version
  const version = typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) ? rawVersion : 0
  return { key, version, data, meta: record(wrapper?.meta) ?? {} }
}

function toPaper({ key, data, meta }: ZoteroRow, collectionIds: CollectionId[], identity: LocalIdentity): Paper {
  const id = brandString<PaperId>(`${identity.namespace}:${key}`)
  const title = optionalText(data.title) ?? optionalText(data.shortTitle) ?? key
  const yearText = /\b[12]\d{3}\b/.exec(optionalText(meta.parsedDate) ?? optionalText(data.date) ?? '')?.[0]
  const year = yearText === undefined ? undefined : Number(yearText)
  const creators: unknown[] = Array.isArray(data.creators) ? data.creators : []
  const authors = creators.flatMap((value) => {
    const creator = record(value)
    if (!creator || (creator.creatorType !== undefined && creator.creatorType !== 'author')) return []
    const fullName = optionalText(creator.name) ?? [optionalText(creator.firstName), optionalText(creator.lastName)].filter(Boolean).join(' ')
    return fullName ? [fullName] : []
  })
  const doi = optionalText(data.DOI)
  return {
    id, title, collectionIds, authors, abstract: optionalText(data.abstractNote) ?? '',
    ...(year === undefined ? {} : { year }), ...(doi === undefined ? {} : { doi }),
  }
}

function isPdfAttachment(row: ZoteroRow, parent: string): boolean {
  const { data } = row
  if (data.itemType !== 'attachment' || data.linkMode === 'linked_url' || (data.parentItem && data.parentItem !== parent)) return false
  const contentType = optionalText(data.contentType)?.toLowerCase()
  const name = optionalText(data.filename) ?? optionalText(data.title)
  return contentType === 'application/pdf' || (contentType === undefined && name?.toLowerCase().endsWith('.pdf') === true)
}

function compareAttachments(left: ZoteroRow, right: ZoteroRow): number {
  return Number(Boolean(right.data.path)) - Number(Boolean(left.data.path))
    || right.version - left.version || left.key.localeCompare(right.key)
}

async function readText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let bytes = 0
  let output = ''
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) return output + decoder.decode()
      bytes += next.value.byteLength
      if (bytes > maxBytes) throw invalidResponse('The Zotero response exceeds the supported size.')
      output += decoder.decode(next.value, { stream: true })
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined)
    signal?.throwIfAborted()
    if (cause instanceof ResearchError) throw cause
    throw new ResearchError('RESEARCH_ZOTERO_UNAVAILABLE', 'The Zotero response was interrupted. Reopen Zotero and retry.', { cause })
  } finally {
    reader.releaseLock()
  }
}

async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  const text = await readText(response, MAX_JSON_BYTES, signal)
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw invalidResponse('Zotero returned invalid catalog JSON.', { cause })
  }
}

async function attachmentLocation(response: Response, signal?: AbortSignal): Promise<string> {
  const location = response.headers.get('location')
  if (location) {
    await response.body?.cancel()
    return location
  }
  if (response.headers.get('content-type')?.includes('json')) {
    const payload = record(await readJson(response, signal))
    return requiredText(payload?.url)
  }
  return (await readText(response, MAX_FILE_URL_BYTES, signal)).trim().replace(/^"|"$/g, '')
}

async function readOriginalPdf(location: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  try {
    signal?.throwIfAborted()
    const url = new URL(location)
    if (url.protocol !== 'file:' || url.hostname || url.search || url.hash) throw new Error('Zotero returned a nonlocal attachment URL.')
    const path = fileURLToPath(url)
    const pathStat = await lstat(path, { bigint: true })
    if (!pathStat.isFile()) throw new Error('Zotero attachment is not a regular file.')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.ino !== pathStat.ino || before.dev !== pathStat.dev) throw new Error('Attachment changed while opening.')
      if (before.size > BigInt(maxBytes)) throw new ResearchError('RESEARCH_SOURCE_LIMIT', 'The Zotero PDF exceeds the configured size limit.')
      const data = Buffer.alloc(Number(before.size))
      for (let offset = 0; offset < data.byteLength;) {
        signal?.throwIfAborted()
        const { bytesRead } = await file.read(data, offset, Math.min(data.byteLength - offset, 1024 * 1024), offset)
        if (bytesRead === 0) throw new Error('Attachment changed while reading.')
        offset += bytesRead
      }
      const after = await file.stat({ bigint: true })
      if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
        throw new Error('Attachment changed while reading.')
      }
      if (!data.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) {
        throw new ResearchError('RESEARCH_PDF_INVALID', 'The Zotero attachment does not contain a PDF.')
      }
      return Uint8Array.from(data)
    } finally {
      await file.close()
    }
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof ResearchError) throw cause
    throw new ResearchError('RESEARCH_PDF_UNAVAILABLE', 'The original PDF is unavailable. Check the attachment in Zotero Desktop.', { cause })
  }
}
