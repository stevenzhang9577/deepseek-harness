/** Evidence, coverage, and draft-stage behavior at the model response boundary. */

import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it, vi } from 'vitest'
import { draftResearch, revisedEvidence, summarize, type CompleteResearch } from '../src/generate.ts'
import type { ContentVersionId, NoteId, Paper, PaperContent, PaperId, ResearchInput } from '../src/types.ts'

const paper: Paper = {
  id: brandString<PaperId>('FIRSTKEY'),
  title: 'An evaluation of fixed lookup budgets',
  abstract: 'Reported evaluation for a retrieval experiment.',
  collectionIds: [],
  authors: [],
}
const secondPaper: Paper = { ...paper, id: brandString<PaperId>('OTHERKEY'), title: 'A token budget comparison' }
const version = brandString<ContentVersionId>('content-v1')
const sourceText = 'The first trial used at most five\n  items.'
const source: PaperContent = {
  paperId: paper.id,
  versionId: version,
  pages: [{ page: 3, text: sourceText }],
  pageCount: 5,
}
const summary = {
  tldr: 'The experiment controlled the maximum number of retrieved items.',
  sections: ['Background', 'Method', 'Experiment', 'Limitations'].map(title => ({
    title, text: 'The report describes only an upper bound.', evidence: [] as { source: string; quote: string }[],
  })),
}
const proposalDesign = {
  hypothesis: '实际 token 长度影响对比', comparison: '同一检索器设两种预算',
  data: '冻结测试划分', controls: '固定任务与总输入长度', metric: '任务成功率',
  falsification: '成功率无差异', resourceEstimate: '一个评测模型', limitations: '仅一个数据集',
}

function fake(output: unknown, maxInputBytes = 16_000) {
  return Object.assign(vi.fn<CompleteResearch>().mockResolvedValue(JSON.stringify(output)), { maxInputBytes })
}

describe('research generation', () => {
  it('returns original page text when an exact citation normalized whitespace', async () => {
    const sections = summary.sections.map(section => ({
      ...section, evidence: [{ source: 's3', quote: 'at most five items.' }],
    }))
    const complete = fake({ ...summary, sections })
    const result = await summarize(paper, source, complete, new AbortController().signal)
    expect(result).toMatchObject({ coverage: 'partial', coveredPages: [3], totalPages: 5 })
    expect(result.sections[0]?.evidence).toEqual([
      { paperId: paper.id, versionId: version, page: 3, quote: 'at most five\n  items.' },
    ])
    expect(complete.mock.calls[0]?.[0].input).toContain('at most five')
  })

  it('labels abstract summaries and refuses invented page references', async () => {
    const signal = new AbortController().signal
    await expect(summarize(paper, undefined, fake(summary), signal)).resolves.toMatchObject({ coverage: 'abstract' })
    const sections = summary.sections.map(section => ({
      ...section, evidence: [{ source: 's3', quote: 'at most five items.' }],
    }))
    await expect(summarize(paper, undefined, fake({ ...summary, sections }), signal))
      .rejects.toMatchObject({ code: 'RESEARCH_INVALID_EVIDENCE' })
  })

  it('reviews the end as well as the start of a long paper before synthesizing the summary', async () => {
    const firstPage = 'first-page evidence ' + '甲'.repeat(800)
    const lastPage = 'last-page evidence ' + '乙'.repeat(800)
    const content: PaperContent = {
      paperId: paper.id, versionId: version,
      pages: [{ page: 1, text: firstPage }, { page: 2, text: lastPage }],
    }
    const complete = fake(summary, 5_000)
      .mockResolvedValueOnce(JSON.stringify({ findings: [
        { finding: 'The method is described.', evidence: { source: 's1', quote: 'first-page evidence' } },
      ] }))
      .mockResolvedValueOnce(JSON.stringify({ findings: [
        { finding: 'The limitation is described.', evidence: { source: 's2', quote: 'last-page evidence' } },
      ] }))
      .mockResolvedValueOnce(JSON.stringify({ ...summary, sections: summary.sections.map(section => ({
        ...section, evidence: [{ source: 'r2.1', quote: 'last-page evidence' }],
      })) }))
    const result = await summarize(paper, content, complete, new AbortController().signal)
    expect(complete).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ coverage: 'fulltext', coveredPages: [1, 2], totalPages: 2 })
    expect(result.sections[0]?.evidence[0]).toMatchObject({ page: 2, quote: 'last-page evidence' })
  })

  it('leaves unreported cells empty and rejects comparison evidence from another paper', async () => {
    const input: ResearchInput = {
      question: 'How was the lookup budget controlled?',
      papers: [paper, secondPaper], contents: [source], notes: [],
    }
    const firstRow = {
      paper: 'p1', task: 'Retrieval', method: 'Lookup', baseline: '', metric: '', conditions: 'An upper bound on item counts.',
      evidence: [{ source: 's1', quote: 'at most five\n  items.' }],
    }
    const output = { comparison: [firstRow], ideas: [], openQuestions: ['Were input token counts matched?'] }
    const signal = new AbortController().signal
    const result = await draftResearch(input, fake(output), signal)
    expect(result.comparison).toMatchObject([
      { paperId: paper.id, evidence: [{ quote: 'at most five\n  items.' }] },
      { paperId: secondPaper.id, conditions: '', evidence: [] },
    ])
    expect(result.proposal).toBe('')
    await expect(draftResearch(input, fake({ ...output, comparison: [{ ...firstRow, paper: 'p2' }] }), signal))
      .rejects.toMatchObject({ code: 'RESEARCH_INVALID_EVIDENCE' })
  })

  it('builds a proposal for the selected idea with its own checked evidence', async () => {
    const oldVersion = brandString<ContentVersionId>('content-v0')
    const oldRef = { paperId: paper.id, versionId: oldVersion, page: 2, quote: 'The earlier cap was ten.' }
    const input: ResearchInput = {
      question: '固定 token 后效果还有吗？', papers: [paper],
      contents: [source, { ...source, versionId: oldVersion, pages: [{ page: 2, text: oldRef.quote + ' The older table was replaced.' }] }],
      notes: [],
      idea: {
        title: '固定输入长度', hypothesis: '实际 token 长度影响对比', reasoning: '相同条数上限允许不同输入长度',
        evidence: [oldRef], uncertainty: '论文没有报告实际长度',
      },
    }
    const complete = fake({
      design: proposalDesign,
      evidence: [{ source: 's1', quote: oldRef.quote }, { source: 's2', quote: 'at most five items.' }],
      openQuestions: ['原始附录是否有等 token 对照？'],
    })
    const result = await draftResearch(input, complete, new AbortController().signal)
    expect(result).toMatchObject({ comparison: [], ideas: [] })
    expect(result.proposalEvidence).toEqual([oldRef, {
      paperId: paper.id, versionId: version, page: 3, quote: 'at most five\n  items.',
    }])
    expect(complete.mock.calls[0]?.[0].input).not.toContain('The older table was replaced.')
    expect(result.proposal).toContain('## 推翻条件\n\n成功率无差异')
    expect(result.proposalSections).toBeUndefined()
    const missing = fake({ design: proposalDesign, evidence: [{ source: 's1', quote: oldRef.quote }], openQuestions: [] })
    const limited = await draftResearch({ ...input, contents: input.contents.slice(1),
      sources: [{ paperId: paper.id, title: paper.title, kind: 'missing' }] }, missing, new AbortController().signal)
    expect(missing.mock.calls[0]?.[0].input).not.toContain('The older table was replaced.')
    expect(limited.sources).toMatchObject([{ kind: 'missing' }, { kind: 'quotation', versionId: oldVersion }])
  })

  it('connects proposal sections to exact citations and researcher notes independently', async () => {
    const noteId = brandString<NoteId>('saved-note')
    const url = 'https://example.test/related-paper'
    const input: ResearchInput = {
      question: '如何区分实际使用和预算？', papers: [paper], contents: [source],
      notes: [{ id: noteId, text: 'Measure actual input length, too.', createdAt: '2026-11-24T04:00:00Z' }],
      idea: { title: 'Two budgets', hypothesis: 'Budgets differ', reasoning: 'Inputs are variable', evidence: [], uncertainty: 'Measure actual length' },
      relatedWork: [{
        query: 'retrieval budgets', provider: 'test', queriedAt: '2026-11-24T04:00:00Z', elapsedMs: 2,
        results: [{ title: 'Earlier title', url, snippet: 'Search snippet claims a ten-item cap.' }],
      }],
    }
    const cited = { source: 's1', quote: 'at most five items.' }
    const base = { design: proposalDesign, evidence: [], openQuestions: ['Check the earlier comparison on the same dataset.'] }
    const response = fake({
      ...base, sectionEvidence: {
        controls: { evidence: [cited], noteKeys: ['n1', 'n1'] },
        metric: { evidence: [], noteKeys: ['n1'] },
      },
    })
    const signal = new AbortController().signal
    const result = await draftResearch(input, response, signal)
    const ref = { paperId: paper.id, versionId: version, page: 3, quote: 'at most five\n  items.' }
    expect(result.proposalEvidence).toEqual([ref])
    const retained = result.proposalSections?.filter(section => section.heading === '指标与判定规则')
    expect(revisedEvidence(result, retained).proposalEvidence).toEqual([])
    expect(revisedEvidence({ ...result, draftEvidence: undefined }, retained).proposalEvidence).toEqual([])
    expect(revisedEvidence({ ...result, draftEvidence: [ref] }, retained).proposalEvidence).toEqual([ref])
    expect(result.proposalEvidence).toEqual([ref])
    expect(result.proposalSections?.slice(3, 5)).toEqual([
      { heading: '最小验证步骤与控制条件', text: proposalDesign.controls, evidence: [ref], noteIds: [noteId] },
      { heading: '指标与判定规则', text: proposalDesign.metric, evidence: [], noteIds: [noteId] },
    ])
    expect(response.mock.calls[0]?.[0].input).toContain('unverified public search metadata')
    expect(response.mock.calls[0]?.[0].input).toContain(url)
    expect(response.mock.calls[0]?.[0].input).toContain('"key":"n1"')
    for (const section of [
      { evidence: [cited], noteKeys: ['n2'] },
      { evidence: [{ source: url, quote: 'Search snippet claims a ten-item cap.' }], noteKeys: [] },
    ]) {
      await expect(draftResearch(input, fake({ ...base, sectionEvidence: { controls: section } }), signal))
        .rejects.toMatchObject({ code: 'RESEARCH_INVALID_EVIDENCE' })
    }
  })

  it('does not resolve citations from a page withheld by the request budget', async () => {
    const large = 'Relevant benchmark. '.repeat(1000)
    const input: ResearchInput = {
      question: 'Compare the retrieval benchmark.',
      papers: [paper],
      contents: [{ ...source, pages: [{ page: 1, text: large }, { page: 2, text: 'A smaller passage.' }] }],
      notes: [],
    }
    const complete = fake({
      comparison: [],
      ideas: [{
        title: 'Try another benchmark', hypothesis: 'Performance changes with corpus size', reasoning: 'The methods are sensitive to budget',
        evidence: [{ source: 's1', quote: 'Relevant benchmark.' }], uncertainty: 'Requires a controlled evaluation',
      }],
      openQuestions: [],
    }, 4000)
    await expect(draftResearch(input, complete, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESEARCH_INVALID_EVIDENCE' })
    const sent = complete.mock.calls[0]?.[0].input
    expect(sent).toContain('A smaller passage.')
    expect(sent).not.toContain('Relevant benchmark.')
  })

  it('rejects oversized metadata before contacting the model', async () => {
    const complete = fake(summary, 1_800)
    const oversized = { ...paper, abstract: '文'.repeat(1_000) }
    await expect(summarize(oversized, undefined, complete, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESEARCH_SOURCE_LIMIT' })
    expect(complete).not.toHaveBeenCalled()
  })
})
