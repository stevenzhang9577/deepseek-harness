import type { WebRuntime } from '@deepseek-ai/dsh-web'
import { describe, expect, it, vi } from 'vitest'
import { searchRelatedWork } from '../src/related-work.ts'

describe('related-work search', () => {
  it('sends only the supplied query and returns bounded, unique source links', async () => {
    const query = 'evaluation conditions for memory retrieval'
    const signal = new AbortController().signal
    const credentialUrl = new URL('https://papers.example/credential')
    credentialUrl.username = 'example-reader'
    credentialUrl.password = 'example-password'
    const search = vi.fn<WebRuntime['search']>().mockResolvedValue({
      content: 'A provider answer is separate from its source results.',
      sources: [
        { url: 'javascript:void(0)', title: 'Invalid scheme' },
        { url: credentialUrl.href },
        { url: 'https://papers.example/paper-a', title: ' Paper A ', snippet: ' result\n  paragraph ' },
        { url: 'https://PAPERS.example/paper-a', title: 'Duplicate citation' },
        { url: 'https://papers.example/paper-b', summary: 'p'.repeat(1200) },
        { url: 'http://papers.example/not-within-limit' },
      ],
      truncated: false,
    })
    const result = await searchRelatedWork({ search }, query, 2, signal)
    expect(search).toHaveBeenCalledExactlyOnceWith({ query, maxResults: 2 }, signal)
    expect(result).toMatchObject({ query, provider: 'dsh-web' })
    expect(result.queriedAt).toBe(new Date(result.queriedAt).toISOString())
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(result.results).toEqual([
      { url: 'https://papers.example/paper-a', title: 'Paper A', snippet: 'result paragraph' },
      { url: 'https://papers.example/paper-b', snippet: 'p'.repeat(999) + '…' },
    ])
  })

  it('keeps an empty search result and supports URL-only provider citations', async () => {
    const signal = new AbortController().signal
    const search = vi.fn<WebRuntime['search']>()
      .mockResolvedValueOnce({ sources: [], truncated: false })
      .mockResolvedValueOnce({ sources: [{ url: 'https://papers.example' }], truncated: false })
    await expect(searchRelatedWork({ search }, 'first', 2, signal)).resolves.toMatchObject({ results: [] })
    await expect(searchRelatedWork({ search }, 'second', 2, signal)).resolves.toMatchObject({
      results: [{ url: 'https://papers.example/' }],
    })
  })

  it('reports provider failures and preserves cancellation', async () => {
    const controller = new AbortController()
    const failure = new Error('Provider unavailable')
    const cancel = new Error('Owner cancelled')
    const search = vi.fn<WebRuntime['search']>()
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(() => {
        controller.abort(cancel)
        return Promise.resolve({ sources: [], truncated: false })
      })
    await expect(searchRelatedWork({ search }, 'papers', 2, controller.signal)).rejects.toMatchObject({
      code: 'RESEARCH_WEB_SEARCH_FAILED', cause: failure,
    })
    await expect(searchRelatedWork({ search }, 'papers', 2, controller.signal)).rejects.toBe(cancel)
  })
})
