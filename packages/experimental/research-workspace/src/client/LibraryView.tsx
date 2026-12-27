/** Browse one synchronized collection and select papers for research or enrichment. */

import { useCallback, type ChangeEvent, useMemo, useState, type ReactNode } from 'react'
import { Button, Checkbox, FileTypeIcon, IconSearchOutlineRegular, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { CollectionId, LibraryPaper, LibraryView as LibrarySnapshot, PaperId, ZoteroCollection } from '../types.ts'
import type { ResearchT } from './locales.ts'
import { ItemButton } from './ItemButton.tsx'
import css from './ResearchPanel.module.css'

type Filter = 'all' | 'read' | 'unread' | 'needsSummary'
const paperPageSize = 50

/** The current collection, selective enrichment, and research entry points. */
export function LibraryView({
  value, selected, lastPaper, busy, onSelect, onOpen, onResume, onCollections, onSync, onSummary, onTopic, t,
}: {
  value: LibrarySnapshot
  selected: readonly PaperId[]
  lastPaper?: LibraryPaper | undefined
  busy: boolean
  onSelect: (ids: PaperId[]) => void
  onOpen: (id: PaperId) => void
  onResume: () => void
  onCollections: () => Promise<ZoteroCollection[] | undefined>
  onSync: (id: CollectionId) => Promise<boolean>
  onSummary: () => void
  onTopic: () => void
  t: ResearchT
}): ReactNode {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [visibleCount, setVisibleCount] = useState(paperPageSize)
  const [collections, setCollections] = useState<ZoteroCollection[]>()
  const [choose, setChoose] = useState(false)
  const [collectionId, setCollectionId] = useState<CollectionId>()
  const index = useMemo(() => new TextSearchIndex(value.papers, paper => ({
    fuzzy: [paper.title, ...paper.authors], substring: [paper.doi],
  })), [value.papers])
  const papers = useMemo(() => index.search(query).filter((paper) => {
    if (filter === 'read' && paper.read !== true
      || filter === 'unread' && paper.read === true
      || filter === 'needsSummary' && paper.summary !== undefined) return false
    return true
  }), [index, query, filter])
  const selectedIds = useMemo(() => new Set(selected), [selected])
  const toggle = (id: PaperId, enabled: boolean): void => {
    onSelect(enabled ? [...selected, id] : selected.filter(item => item !== id))
  }
  const browse = useCallback((): void => {
    setChoose(true)
    setCollectionId(value.collection?.id)
    void onCollections().then(setCollections)
  }, [value, onCollections])
  const allSelected = papers.length > 0 && papers.every(paper => selectedIds.has(paper.id))
  const syncCollection = useCallback(() => { if (value.collection !== undefined) void onSync(value.collection.id) }, [value, onSync])
  const confirmCollection = useCallback(() => {
    if (collectionId !== undefined) void onSync(collectionId).then((success) => { if (success) setChoose(false) })
  }, [collectionId, onSync])
  const cancelSelection = useCallback(() => { setChoose(false) }, [])
  const searchPapers = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setVisibleCount(paperPageSize)
    setQuery(event.target.value)
  }, [])
  const toggleAll = useCallback((checked: boolean) => {
    const visible = new Set(papers.map(paper => paper.id))
    onSelect(checked ? [...new Set([...selected, ...visible])] : selected.filter(id => !visible.has(id)))
  }, [papers, onSelect, selected])
  const clearSelection = useCallback(() => { onSelect([]) }, [onSelect])
  const showMore = useCallback(() => { setVisibleCount(visibleCount + paperPageSize) }, [visibleCount])
  return <div className={css.content}>
    <div className={css.headingRow}>
      <div>
        <p className={css.eyebrow}>{t('library.collections')}</p>
        <h1>{value.collection?.title ?? t('nav.library')}</h1>
        {value.collection !== undefined && <p className={css.muted}>{t('library.paperCount', { count: value.papers.length })}</p>}
      </div>
      {value.collection !== undefined && <div className={css.actions}>
        {lastPaper !== undefined && <Button variant="outline" onClick={onResume}>{t('library.resumePaper')}</Button>}
        <Button onClick={browse} disabled={busy}>{t('library.loadCollections')}</Button>
        <Button onClick={syncCollection}
          disabled={busy}>{t('library.sync')}</Button>
      </div>}
    </div>
    {(choose || value.collection === undefined) && <div className={css.collectionPicker}>
      {choose ? <>
        <label className={css.field}>
          <span>{t('library.chooseCollection')}</span>
          <select value={collectionId ?? ''} onChange={(event) => { setCollectionId(collections?.find(item => item.id === event.target.value)?.id) }}>
            <option value="">{t('library.collectionRequired')}</option>
            {(collections ?? []).map(item => <option key={item.id} value={item.id}>
              {item.parentId === undefined ? item.title : (collections?.find(parent => parent.id === item.parentId)?.title ?? '') + ' / ' + item.title}
            </option>)}
          </select>
        </label>
        <div className={css.actions}>
          <Button variant="primary" disabled={busy || collectionId === undefined} onClick={confirmCollection}>{t('library.sync')}</Button>
          <Button onClick={cancelSelection}>{t('common.cancel')}</Button>
          {collections === undefined && <Button disabled={busy} onClick={browse}>{t('common.retry')}</Button>}
        </div>
      </> : <>
        <p className={css.muted}>{t('library.empty')}</p>
        <Button variant="primary" disabled={busy} onClick={browse}>{t('library.loadCollections')}</Button>
      </>}
    </div>}
    {value.collection !== undefined && <>
      <div className={css.libraryTools}>
        <Input icon={<IconSearchOutlineRegular size={16} />} type="search" value={query} placeholder={t('library.search')}
          aria-label={t('library.search')} onChange={searchPapers} />
        <select aria-label={t('library.filter')} value={filter} onChange={(event) => {
          const next = event.target.value
          if (next === 'all' || next === 'unread' || next === 'read' || next === 'needsSummary') {
            setVisibleCount(paperPageSize)
            setFilter(next)
          }
        }}>
          <option value="all">{t('library.all')}</option>
          <option value="unread">{t('library.unread')}</option>
          <option value="read">{t('library.read')}</option>
          <option value="needsSummary">{t('library.needsSummary')}</option>
        </select>
      </div>
      {papers.length === 0 ? <p className={css.empty}>{t(value.papers.length === 0 ? 'library.noPapers' : 'library.noMatches')}</p> : <>
        <div className={css.selectionBar}>
          <div className={css.actions}>
            <Checkbox checked={allSelected} label={t('library.selectAll')} onChange={toggleAll} />
            {selected.length > 0 && <span className={css.muted}>{t('library.selected', { count: selected.length })}</span>}
          </div>
          {selected.length > 0 && <div className={css.actions}>
            <Button size="sm" onClick={clearSelection}>{t('library.clearSelection')}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={onTopic}>{t('library.startTopic')}</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={onSummary}>{t('library.summarize')}</Button>
          </div>}
        </div>
        <ul className={css.papers}>
          {papers.slice(0, visibleCount).map(paper => <li key={paper.id} className={css.paperRow}>
            <input type="checkbox" checked={selectedIds.has(paper.id)} aria-label={t('library.selectPaper', { title: paper.title })}
              onChange={(event) => { toggle(paper.id, event.target.checked) }} />
            <div className={css.paperDetails}>
              <ItemButton className={css.paperTitle} icon={<FileTypeIcon kind="pdf" size={16} />} item={paper.id} onAction={onOpen}>
                {paper.title}
              </ItemButton>
              <p className={css.eyebrow}>{[paper.authors.join(', '), paper.year].filter(Boolean).join(' · ')}</p>
              {paper.summary !== undefined && <p className={css.tldr}>{paper.summary.tldr}</p>}
            </div>
            <div className={css.rowMeta}>
              <span><StateDot state={paper.read === true ? 'done' : 'idle'} size={8} /> {t(paper.read === true ? 'library.read' : 'library.unread')}</span>
              <span>{paper.summary === undefined ? t('library.needsSummary') : t(`reader.coverage.${paper.summary.coverage}`)}</span>
              {paper.summary?.versionId !== undefined && paper.currentVersionId !== undefined
                && paper.summary.versionId !== paper.currentVersionId && <span>{t('reader.coverage.changed')}</span>}
            </div>
          </li>)}
        </ul>
        {papers.length > visibleCount && <Button variant="outline" onClick={showMore}>
          {t('library.showMore', { remaining: papers.length - visibleCount })}
        </Button>}
      </>}
    </>}
  </div>
}
