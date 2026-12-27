/** Explicit public searches kept visually distinct from parsed PDF evidence. */
import { useCallback, type ChangeEvent, useState, type ReactNode } from 'react'
import { Button, IconSearchOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RelatedWorkSearch } from '../types.ts'
import type { ResearchT } from './locales.ts'
import css from './ResearchPanel.module.css'

/**
 * Show recent related-work searches under the topic's research question.
 * @param props - the topic's saved searches and an explicit-query action.
 * @returns the query form and provider results.
 */
export function RelatedWork({ records, busy, onSearch, t }: {
  records: readonly RelatedWorkSearch[]
  busy: boolean
  onSearch: (query: string) => Promise<boolean>
  t: ResearchT
}): ReactNode {
  const [query, setQuery] = useState('')
  const changeQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuery(event.target.value) }, [])
  return <details className={css.relatedWork}>
    <summary>{t('topic.related')}</summary>
    <div className={css.topicSection}>
      <form className={css.libraryTools} onSubmit={(event) => {
        event.preventDefault()
        if (query.trim()) void onSearch(query.trim()).then((saved) => { if (saved) setQuery('') })
      }}>
        <Input type="search" icon={<IconSearchOutlineRegular size={16} />} aria-label={t('topic.related.query')}
          placeholder={t('topic.related.query')} maxLength={500} value={query} onChange={changeQuery} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !query.trim()}>{t('topic.related.search')}</Button>
      </form>
      <p className={css.muted}>{t('topic.related.public')}</p>
      {[...records].reverse().map(search => <details key={search.queriedAt + search.query} className={css.relatedSearch}>
        <summary>
          <span>{search.query}</span>
          <span className={css.muted}>{t('topic.related.results', { count: search.results.length })}</span>
        </summary>
        <p className={css.muted}>{search.provider} · {new Date(search.queriedAt).toLocaleString()}</p>
        {search.results.length === 0 ? <p className={css.muted}>{t('topic.related.empty')}</p> : <ul className={css.notes}>
          {search.results.map(item => <li key={item.url}>
            <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title ?? item.url}</a>
            {item.snippet !== undefined && <p>{item.snippet}</p>}
          </li>)}
        </ul>}
      </details>)}
    </div>
  </details>
}
