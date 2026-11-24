/** Public related-work search invoked with an explicit user-entered query. */

import type { WebRuntime } from '@deepseek-ai/dsh-web'
import { ResearchError } from './error.ts'
import type { RelatedWorkResult, RelatedWorkSearch } from './types.ts'

const MAX_URL_CHARS = 4096
const MAX_TITLE_CHARS = 300
const MAX_SNIPPET_CHARS = 1000

function displayText(value: string | undefined, maxChars: number): string | undefined {
  const text = value?.trim().replace(/\s+/g, ' ')
  if (!text) return undefined
  return text.length <= maxChars ? text : text.slice(0, maxChars - 1) + '…'
}

function safeResultUrl(value: string): string | undefined {
  if (value.length > MAX_URL_CHARS) return undefined
  const url = URL.parse(value)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined
  if (url.href.length <= MAX_URL_CHARS) return url.href
}

/**
 * Search the active DSH web provider without fetching documents or sending research notes.
 * @param web - DSH web capability configured by the Host.
 * @param query - Validated search text explicitly entered by the owner.
 * @param maxResults - Maximum number of links to retain.
 * @param signal - Cancels the supplemental search.
 * @returns Search metadata and public links, including an empty list when no usable link is returned.
 */
export async function searchRelatedWork(
  web: Pick<WebRuntime, 'search'>, query: string, maxResults: number, signal: AbortSignal,
): Promise<RelatedWorkSearch> {
  signal.throwIfAborted()
  const queriedAt = new Date().toISOString()
  const start = performance.now()
  try {
    const search = await web.search({ query, maxResults }, signal)
    signal.throwIfAborted()
    const links = new Set<string>()
    const results: RelatedWorkResult[] = []
    for (const source of search.sources) {
      if (results.length >= maxResults) break
      const url = safeResultUrl(source.url)
      if (url === undefined || links.has(url)) continue
      links.add(url)
      const title = displayText(source.title, MAX_TITLE_CHARS)
      const snippet = displayText(source.snippet, MAX_SNIPPET_CHARS) ?? displayText(source.summary, MAX_SNIPPET_CHARS)
      results.push({ url, ...(title === undefined ? {} : { title }), ...(snippet === undefined ? {} : { snippet }) })
    }
    return { query, provider: 'dsh-web', queriedAt, elapsedMs: Math.round(performance.now() - start), results }
  } catch (cause) {
    signal.throwIfAborted()
    throw new ResearchError('RESEARCH_WEB_SEARCH_FAILED', 'Check the configured web search provider and run the related-work search again.', { cause })
  }
}
