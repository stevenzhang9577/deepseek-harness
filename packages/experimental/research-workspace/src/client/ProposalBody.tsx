/** Render a saved proposal with source controls beside the exact sections they support. */
import { useId, useMemo, type ReactNode } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ItemButton } from './ItemButton.tsx'
import type { EvidenceRef, PaperId, ProposalRevision, ProposalSection, ResearchTopic } from '../types.ts'
import type { ResearchT } from './locales.ts'
import css from './ResearchPanel.module.css'

/**
 * Show the source passages used by the owning row, idea, or proposal section.
 * @param props - exact quotations and an action that opens their original pages.
 * @returns the expandable evidence list.
 */
export function References({ evidence, onEvidence, t }: {
  evidence: readonly EvidenceRef[]
  onEvidence: (ref: EvidenceRef) => void
  t: ResearchT
}): ReactNode {
  return evidence.length > 0 && <details className={css.references}>
    <summary>{t('topic.openEvidence')} ({evidence.length})</summary>
    <ul>{evidence.map(item => <li key={[item.paperId, item.versionId, item.page, item.quote].join('|')}>
      <blockquote className={css.prose}>{item.quote}</blockquote>
      <ItemButton size="sm" variant="outline" item={item} onAction={onEvidence}>{t('reader.page', { page: item.page })}</ItemButton>
    </li>)}</ul>
  </details>
}

interface TextBlock {
  start: number
  text: string
  section?: ProposalSection | undefined
}

/** Link citations only to unchanged blocks, including after manual revisions. */
function blocksFor(revision: ProposalRevision): readonly TextBlock[] {
  const markdown = revision.proposal
  const matches = (revision.proposalSections ?? []).flatMap((section) => {
    const body = `## ${section.heading}\n\n${section.text}`
    const start = markdown.indexOf(body)
    if (start < 0 || (start > 0 && markdown[start - 1] !== '\n')) return []
    const after = markdown.slice(start + body.length)
    if (after.trim() !== '' && !/^\n{2,}## /u.test(after)) return []
    return [{ start, body, section }]
  }).sort((left, right) => left.start - right.start)
  const blocks: TextBlock[] = []
  let offset = 0
  for (const { start, body, section } of matches) {
    if (start < offset) continue
    const plain = markdown.slice(offset, start)
    if (plain.trim()) blocks.push({ start: offset, text: plain })
    blocks.push({ start, text: body, section })
    offset = start + body.length
  }
  const rest = markdown.slice(offset)
  if (rest.trim()) blocks.push({ start: offset, text: rest })
  return blocks
}

/**
 * Present a proposal and highlight only sections tied to changed inputs.
 * @param props - the displayed revision, current review status, and source navigation.
 * @returns Markdown and its anchored evidence lists.
 */
export function ProposalBody({ revision, changes, onEvidence, paperTitle, t }: {
  revision: ProposalRevision
  changes?: NonNullable<ResearchTopic['review']>['sections']
  onEvidence: (ref: EvidenceRef) => void
  paperTitle: (id: PaperId) => string
  t: ResearchT
}): ReactNode {
  const id = useId()
  const blocks = useMemo(() => blocksFor(revision), [revision])
  const labels = { footnotes: t('common.footnotes'), code: { copyLabel: t('common.copy'), copiedLabel: t('common.copied') } }
  const affected = blocks.flatMap((block) => {
    const change = changes?.find(item => item.heading === block.section?.heading)
    return change === undefined ? [] : [{ ...change, start: block.start }]
  })
  return <>
    {affected.length > 0 && <aside className={css.reviewNotice} aria-label={t('topic.reviewSections')}>
      <p>{t('topic.reviewSections')}</p>
      <ul>{affected.map(item => <li key={item.start}>
        <a href={`#${id}-${item.start}`}>{item.heading}</a>
      </li>)}</ul>
    </aside>}
    {blocks.map((block) => {
      const change = affected.find(item => item.start === block.start)
      const anchor = `${id}-${block.start}`
      return <section key={block.start} id={anchor} className={css.proposalBlock} data-review={change !== undefined}>
        <MarkdownText text={block.text} labels={labels} />
        {change !== undefined && <p className={css.notice}>
          {t('topic.reviewSection')}
          {change.noteIds.length > 0 && <span>{t('topic.reviewNotes', { count: change.noteIds.length })}</span>}
          {change.paperIds.length > 0 && <span>{t('topic.reviewPapers', { titles: change.paperIds.map(paperTitle).join(', ') })}</span>}
        </p>}
        {block.section !== undefined && <References evidence={block.section.evidence} t={t} onEvidence={onEvidence} />}
      </section>
    })}
  </>
}
