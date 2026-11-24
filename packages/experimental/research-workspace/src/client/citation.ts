/** Local proof and visual grouping for page-scoped text selections. */
import type { EvidenceRef, PaperPage } from '../types.ts'

/** One interval in a source page, after merging overlapping annotations. */
interface HighlightRange {
  start: number
  end: number
}

/** Supported text selection length for one reference. */
export const MAX_QUOTE = 1200

/**
 * Locate the exact quoted passages within their verified page.
 * @param page - a selected version's extracted source page.
 * @param evidence - references already scoped to the selected content version.
 * @returns ordered, merge-disjoint ranges ready for rendering.
 */
export function evidenceRanges(page: PaperPage, evidence: readonly EvidenceRef[]): HighlightRange[] {
  const ranges = evidence.flatMap(({ quote, page: number }): HighlightRange[] => {
    const start = number === page.page && quote !== '' ? page.text.indexOf(quote) : -1
    return start < 0 ? [] : [{ start, end: start + quote.length }]
  }).sort((left, right) => left.start - right.start)
  const merged: HighlightRange[] = []
  for (const range of ranges) {
    const previous = merged.at(-1)
    if (previous !== undefined && range.start <= previous.end) previous.end = Math.max(previous.end, range.end)
    else merged.push(range)
  }
  return merged
}
