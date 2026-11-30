/** Export a saved revision with portable references to the exact original quotes. */
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PaperId, ProposalRevision } from '../types.ts'
import type { ResearchT } from './locales.ts'

/**
 * Render the topic heading, saved Markdown, and a source appendix.
 * @param question - researcher-authored question.
 * @param revision - saved draft or edit.
 * @param paperTitle - lookup for a captured Zotero item's title.
 * @param t - labels from the workspace dictionary.
 * @returns a Markdown document suitable for copying or downloading.
 */
export function proposalMarkdown(
  question: string, revision: ProposalRevision, paperTitle: (id: PaperId) => string, t: ResearchT,
): string {
  const parts = ['# ' + question.replace(/\s+/gu, ' '), revision.proposal.trim()]
  if (revision.proposalEvidence.length > 0) {
    parts.push('## ' + t('topic.exportSources'))
    const unique = new Set<string>()
    for (const item of revision.proposalEvidence) {
      const label = t('reader.quoteLabel', { title: paperTitle(item.paperId), page: item.page })
      const quote = formatQuoteText(item.quote)
      const entry = [label, t('topic.exportSourceId', { item: item.paperId, digest: item.versionId }), quote].join('\n\n')
      if (!unique.has(entry)) { unique.add(entry); parts.push(entry) }
    }
  }
  return parts.join('\n\n') + '\n'
}

/**
 * Start a browser download of the provided proposal.
 * @param question - supplies the name when it contains filename-safe characters.
 * @param version - committed revision number.
 * @param text - portable Markdown content.
 */
export function downloadProposal(question: string, version: number, text: string): void {
  const title = question.replace(/[^\p{L}\p{N} _-]+/gu, '-').trim().slice(0, 64)
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${title || 'proposal'}-v${version}.md`
    anchor.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}
