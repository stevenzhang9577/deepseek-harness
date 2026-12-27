/** Trigger status view listing Threads filtered by subscription and evaluation activity. */
import { useCallback, useState } from 'react'
import { THREAD_FILTERS, type ThreadFilter } from '../app/api.ts'
import { usePoll } from './api.ts'
import { FilterPill } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { ThreadLine } from './rows.tsx'
import { Hint, LoadMore, LoadState, StatusHead } from './widgets.tsx'

export function TriggerStatus({ filter }: { filter: ThreadFilter }) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error } = usePoll(() => call('GET threads', { query: { filter, limit } }), [filter, limit])
  const go = useCallback((next: ThreadFilter) => {
    setLimit(20)
    navigate({ page: 'trigger', query: next !== 'subscribed' ? { filter: next } : {} }, true)
  }, [navigate])
  const showMore = useCallback(() => { setLimit(limit + 20) }, [limit])
  return <>
    <StatusHead hint={t('triggerIntro')} />
    <div className="dt-filters">
      {THREAD_FILTERS.map(value => <FilterPill key={value} value={value} active={filter === value}
        onSelect={go}>{t(`threadFilter.${value}`)}</FilterPill>)}
    </div>
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(thread => <ThreadLine key={thread.key} thread={thread} />)}</ul>
      : <Hint>{t('threadsNone')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={showMore} />}
  </>
}
