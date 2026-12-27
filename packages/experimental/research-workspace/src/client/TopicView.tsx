/** Compare findings, keep source-linked judgments, and revise a topic's plan. */

import { useCallback, type ChangeEvent, useMemo, useState, type ReactNode } from 'react'
import { Button, Checkbox, IconPlusOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  EvidenceRef, LibraryPaper, NoteId, PaperId, ProposalRevision, ResearchNote, ResearchTopic, TopicId,
} from '../types.ts'
import { ProposalBody, References } from './ProposalBody.tsx'
import { ItemButton } from './ItemButton.tsx'
import { RelatedWork } from './RelatedWork.tsx'
import { proposalMarkdown } from './proposal-export.ts'
import type { ResearchT } from './locales.ts'
import css from './ResearchPanel.module.css'

interface TopicProps {
  topics: readonly ResearchTopic[]
  topic?: ResearchTopic | undefined
  papers: readonly LibraryPaper[]
  selection: readonly PaperId[]
  creating: boolean
  busy: boolean
  onCreateMode: (value: boolean) => void
  onSelect: (id: TopicId) => void
  onCreate: (question: string) => Promise<boolean>
  onNote: (text: string, noteId?: NoteId) => Promise<boolean>
  onEvidence: (ref: EvidenceRef) => void
  onCompare: (papers: PaperId[], version: number, ideaIndex?: number) => void
  onRevise: (text: string, version: number) => Promise<boolean>
  onCopy: (text: string) => void
  onDownload: (question: string, version: number, text: string) => void
  onSearch: (query: string) => Promise<boolean>
  onIdea: (title: string, hypothesis: string, papers: PaperId[], expectedVersion: number) => Promise<boolean>
  t: ResearchT
}

type PaperScope = 'selected' | 'topic' | 'collection'

/**
 * Show the topic index or selected topic in the single research work area.
 * @param props - saved topics, papers, and authoring actions.
 * @returns the current topic or its creation form.
 */
export function TopicView(props: TopicProps): ReactNode {
  const { topics, topic, creating, onCreateMode, onSelect, onCreate, busy, t } = props
  const [question, setQuestion] = useState('')
  const startTopic = useCallback(() => { onCreateMode(true) }, [onCreateMode])
  const changeQuestion = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuestion(event.target.value) }, [])
  const cancelTopic = useCallback(() => { onCreateMode(false) }, [onCreateMode])
  return <div className={css.content}>
    <div className={css.headingRow}>
      <div className={css.field}>
        <p className={css.eyebrow}>{t('nav.topics')}</p>
        {topics.length > 0 && <label className={css.field}>
          <span className={css.visuallyHidden}>{t('topic.choose')}</span>
          <select value={topic?.id ?? ''} onChange={(event) => {
            const id = topics.find(item => item.id === event.target.value)?.id
            if (id !== undefined) onSelect(id)
          }}>
            {topics.map(item => <option key={item.id} value={item.id}>{item.question}</option>)}
          </select>
        </label>}
      </div>
      <Button icon={<IconPlusOutlineRegular size={16} />} variant="outline" disabled={creating} onClick={startTopic}>
        {t('topic.create')}
      </Button>
    </div>
    {creating ? <form className={css.editor} onSubmit={(event) => {
      event.preventDefault()
      if (question.trim()) void onCreate(question.trim()).then((success) => { if (success) setQuestion('') })
    }}>
      <h1>{t('topic.newTitle')}</h1>
      <Input aria-label={t('topic.question')} placeholder={t('topic.questionPlaceholder')} value={question} maxLength={1000}
        onChange={changeQuestion} />
      <div className={css.actions}>
        <Button variant="primary" type="submit" disabled={busy || !question.trim()}>{t('topic.save')}</Button>
        <Button onClick={cancelTopic}>{t('common.cancel')}</Button>
      </div>
    </form> : topic === undefined ? <p className={css.empty}>{t('topic.empty')}</p> : <TopicDetail key={topic.id} {...props} topic={topic} />}
  </div>
}

function TopicDetail({
  topic, papers, selection, busy, onNote, onEvidence, onCompare, onRevise, onCopy, onDownload, onSearch, onIdea, t,
}: TopicProps & { readonly topic: ResearchTopic }): ReactNode {
  const [scope, setScope] = useState<PaperScope>()
  const [version, setVersion] = useState<number>()
  const [editing, setEditing] = useState<{ text: string; version: number }>()
  const [editNote, setEditNote] = useState<ResearchNote>()
  const [note, setNote] = useState('')
  const [ideaForm, setIdeaForm] = useState(false)
  const [ideaTitle, setIdeaTitle] = useState('')
  const [ideaHypothesis, setIdeaHypothesis] = useState('')
  const [includeSelected, setIncludeSelected] = useState(true)
  const latest = topic.versions.at(-1)
  const viewed = topic.versions.find(item => item.version === version) ?? latest
  const outdatedDraft = editing !== undefined && latest !== undefined && editing.version !== latest.version
  const paperMap = useMemo(() => new Map(papers.map(paper => [paper.id, paper])), [papers])
  const paperTitle = useCallback((paperId: PaperId): string => paperMap.get(paperId)?.title
    ?? viewed?.comparison.find(item => item.paperId === paperId)?.title ?? paperId, [paperMap, viewed])
  const proposalText = useCallback(() => viewed === undefined ? '' : proposalMarkdown(topic.question, viewed, paperTitle, t),
    [topic.question, viewed, paperTitle, t])
  const used = scope ?? (selection.length > 0 ? 'selected' : latest === undefined ? 'collection' : 'topic')
  const sourceOptions: readonly { readonly id: PaperScope; readonly papers: readonly PaperId[]; readonly label: string }[] = [
    { id: 'selected', papers: selection, label: t('topic.selectedPapers', { count: selection.length }) },
    { id: 'topic', papers: latest?.paperIds ?? [], label: t('topic.currentTopic', { count: latest?.paperIds.length ?? 0 }) },
    { id: 'collection', papers: papers.map(paper => paper.id), label: t('topic.currentCollection', { count: papers.length }) },
  ]
  const selectedPapers = [...(sourceOptions.find(item => item.id === used)?.papers ?? [])]
  const compareSelection = useCallback(() => {
    setVersion(undefined); onCompare(selectedPapers, latest?.version ?? 0)
  }, [onCompare, selectedPapers, latest])
  const createIdea = useCallback(() => { setIdeaForm(true) }, [])
  const changeIdeaTitle = useCallback((event: ChangeEvent<HTMLInputElement>) => { setIdeaTitle(event.target.value) }, [])
  const cancelIdea = useCallback(() => { setIdeaForm(false) }, [])
  const copyProposal = useCallback(() => { onCopy(proposalText()) }, [onCopy, proposalText])
  const downloadProposal = useCallback(() => {
    if (viewed) onDownload(topic.question, viewed.version, proposalText())
  }, [onDownload, topic, viewed, proposalText])
  const editProposal = useCallback(() => {
    if (viewed) setEditing({ text: viewed.proposal, version: viewed.version })
  }, [viewed])
  const cancelEditing = useCallback(() => { setEditing(undefined) }, [])
  const editLatest = useCallback(() => {
    if (!latest || !editing) return
    setVersion(undefined)
    setEditing({ ...editing, version: latest.version })
  }, [editing, latest])
  const cancelNote = useCallback(() => { setNote(''); setEditNote(undefined) }, [])
  const startNoteEdit = useCallback((item: ResearchNote) => { setNote(item.text); setEditNote(item) }, [])
  const draftIdea = useCallback((index: number) => {
    if (!viewed) return
    setVersion(undefined)
    onCompare(viewed.paperIds, viewed.version, index)
  }, [onCompare, viewed])
  return <>
    <div className={css.topicHero}>
      <h1>{topic.question}</h1>
      <div className={css.actions}>
        <label className={css.field}>
          <span>{t('topic.paperSource')}</span>
          <select value={used} onChange={(event) => {
            const option = sourceOptions.find(item => item.id === event.target.value)
            if (option !== undefined) setScope(option.id)
          }}>
            {sourceOptions.filter(item => item.papers.length > 0 || item.id === used).map(item =>
              <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <Button variant="primary" disabled={busy || selectedPapers.length === 0}
          onClick={compareSelection}>{t('topic.compare')}</Button>
        {ideaForm ? null : <Button variant="outline" disabled={busy || editing !== undefined}
          onClick={createIdea}>{t('topic.ownIdea')}</Button>}
      </div>
      {selectedPapers.length === 0 && <p className={css.muted}>{t('topic.noSources')}</p>}
      {ideaForm && <form className={css.editor} onSubmit={(event) => {
        event.preventDefault()
        if (ideaTitle.trim() && ideaHypothesis.trim()) {
          const source = includeSelected ? [...selection] : []
          void onIdea(ideaTitle.trim(), ideaHypothesis.trim(), source, latest?.version ?? 0).then((saved) => {
            if (saved) { setIdeaTitle(''); setIdeaHypothesis(''); setIdeaForm(false); setVersion(undefined) }
          })
        }
      }}>
        <Input aria-label={t('topic.ideaTitle')} placeholder={t('topic.ideaTitle')} maxLength={240}
          value={ideaTitle} onChange={changeIdeaTitle} />
        <textarea aria-label={t('topic.hypothesis')} placeholder={t('topic.hypothesis')} rows={3} maxLength={2000}
          value={ideaHypothesis} onChange={(event) => { setIdeaHypothesis(event.target.value) }} />
        {selection.length > 0 && <Checkbox label={t('topic.includePapers', { count: selection.length })}
          checked={includeSelected} onChange={setIncludeSelected} />}
        <div className={css.actions}>
          <Button type="submit" size="sm" variant="primary" disabled={busy || !ideaTitle.trim() || !ideaHypothesis.trim()}>
            {t('topic.saveIdea')}
          </Button>
          <Button size="sm" onClick={cancelIdea}>{t('common.cancel')}</Button>
        </div>
      </form>}
      <RelatedWork records={topic.relatedWork ?? []} busy={busy} onSearch={onSearch} t={t} />
    </div>
    <div className={css.topicGrid}>
      <div className={css.flow}>
        {viewed !== undefined && <>
          {!!viewed.sources?.length && <details>
            <summary>{t('source.versions')}</summary>
            {viewed.sources.map(source => <p className={css.muted} key={`${source.paperId}:${source.kind}:${source.versionId}`}>
              {source.title} · {t(`source.${source.kind}`)} {source.versionId}
            </p>)}
          </details>}
          {topic.review !== undefined && viewed.version === latest?.version && topic.review.changedSources.length > 0
            && <p className={css.notice}>{t('topic.sourcesChanged')}</p>}
          {topic.review !== undefined && viewed.version === latest?.version && topic.review.changedNotes.length > 0
            && <p className={css.notice}>{t('topic.notesChanged')}</p>}
          {topic.versions.length > 1 && <label className={css.field}>
            <span>{t('topic.versions')}</span>
            <select disabled={editing !== undefined} value={version ?? ''} onChange={(event) => {
              setVersion(topic.versions.find(item => String(item.version) === event.target.value)?.version)
              setEditing(undefined)
            }}>
              <option value="">{t('topic.latest')}</option>
              {[...topic.versions].reverse().map(item => <option key={item.version} value={item.version}>
                {t('reader.versionLabel', { version: item.version })} · {t(item.kind === 'edited' ? 'topic.edited' : 'topic.generated')}
              </option>)}
            </select>
          </label>}
          {viewed.openQuestions.length > 0 && <section className={css.topicSection}>
            <h2>{t('topic.openQuestions')}</h2>
            <ul className={css.openQuestions}>{viewed.openQuestions.map(question => <li key={question}>{question}</li>)}</ul>
          </section>}
          {viewed.comparison.length > 0 && <section className={css.topicSection}>
            <h2>{t('topic.comparison')}</h2>
            <ComparisonTable revision={viewed} paperMap={paperMap} onEvidence={onEvidence} t={t} />
          </section>}
          {viewed.ideas.length > 0 && <section className={css.topicSection}>
            <h2>{t('topic.ideas')}</h2>
            <div className={css.ideas}>
              {viewed.ideas.map((idea, index) => <article className={css.idea} key={`${idea.title}-${index}`}>
                <h3>{idea.title}</h3>
                <p className={css.prose}>{idea.hypothesis}</p>
                {idea.origin === 'researcher' && <span className={css.eyebrow}>{t('topic.researcherHypothesis')}</span>}
                {idea.reasoning && <p className={css.prose}>{idea.reasoning}</p>}
                {idea.uncertainty && <><p className={css.muted}>{t('topic.uncertainty')}</p>
                  <p className={css.prose}>{idea.uncertainty}</p></>}
                <References evidence={idea.evidence} onEvidence={onEvidence} t={t} />
                {viewed.version === latest?.version && <ItemButton variant="outline" size="sm" disabled={busy}
                  item={index} onAction={draftIdea}>{t('topic.draft')}</ItemButton>}
              </article>)}
            </div>
          </section>}
          {viewed.proposal && <section className={css.topicSection}>
            <div className={css.subHeader}>
              <h2>{t('topic.proposal')}</h2>
              <div className={css.actions}>
                <Button size="sm" onClick={copyProposal}>{t('topic.copyProposal')}</Button>
                <Button size="sm" onClick={downloadProposal}>{t('topic.download')}</Button>
                {viewed.version === latest?.version && editing === undefined && <Button size="sm" variant="outline" onClick={editProposal}>{t('topic.editProposal')}</Button>}
              </div>
            </div>
            {editing !== undefined ? <form className={css.editor} onSubmit={(event) => {
              event.preventDefault()
              if (editing.text.trim()) void onRevise(editing.text.trim(), editing.version).then((success) => {
                if (success) { setEditing(undefined); setVersion(undefined) }
              })
            }}>
              <textarea aria-label={t('topic.editProposal')} value={editing.text} maxLength={64000} rows={15}
                onChange={(event) => { setEditing({ ...editing, text: event.target.value }) }} />
              <div className={css.actions}>
                <Button type="submit" variant="primary" disabled={busy || outdatedDraft || !editing.text.trim()}>{t('topic.saveRevision')}</Button>
                <Button onClick={cancelEditing}>{t('topic.cancelEdit')}</Button>
              </div>
              {outdatedDraft && <div className={css.notice}>
                <span role="status">{t('failure.stale')}</span>
                <details><summary>{t('topic.latest')}</summary><p className={css.prose}>{latest.proposal}</p></details>
                <Button size="sm" variant="outline" onClick={editLatest}>{t('topic.rebaseDraft')}</Button>
              </div>}
            </form> : <ProposalBody revision={viewed} changes={viewed.version === latest?.version ? topic.review?.sections : undefined}
              paperTitle={paperTitle} onEvidence={onEvidence} t={t} />}
            <References evidence={viewed.proposalEvidence} onEvidence={onEvidence} t={t} />
          </section>}
        </>}
      </div>
      <aside className={css.topicNotes}>
        <h2>{t('topic.notes')}</h2>
        <form className={css.editor} onSubmit={(event) => {
          event.preventDefault()
          if (note.trim()) void onNote(note.trim(), editNote?.id).then((success) => {
            if (success) { setNote(''); setEditNote(undefined) }
          })
        }}>
          <textarea rows={3} maxLength={4000} aria-label={t('topic.addQuestion')} value={note}
            placeholder={t('topic.addQuestion')} onChange={(event) => { setNote(event.target.value) }} />
          <div className={css.actions}>
            <Button size="sm" type="submit" variant="outline" disabled={busy || !note.trim()}>
              {t(editNote === undefined ? 'topic.sendNote' : 'topic.saveRevision')}
            </Button>
            {editNote !== undefined && <Button size="sm" onClick={cancelNote}>{t('common.cancel')}</Button>}
          </div>
        </form>
        {topic.notes.length === 0 ? <p className={css.muted}>{t('topic.noNotes')}</p> : <ul className={css.notes}>
          {[...topic.notes].reverse().map(item => <li key={item.id}>
            <p className={css.prose}>{item.text}</p>
            {topic.review?.changedNotes.includes(item.id) === true && <p className={css.muted}>{t('topic.noteChanged')}</p>}
            {item.evidence !== undefined && <References evidence={[item.evidence]} onEvidence={onEvidence} t={t} />}
            <ItemButton size="sm" item={item} onAction={startNoteEdit}>{t('topic.editNote')}</ItemButton>
          </li>)}
        </ul>}
      </aside>
    </div>
  </>
}

function ComparisonTable({ revision, paperMap, onEvidence, t }: {
  revision: ProposalRevision
  paperMap: ReadonlyMap<PaperId, LibraryPaper>
  onEvidence: TopicProps['onEvidence']
  t: ResearchT
}): ReactNode {
  const headings = ['topic.comparisonPaper', 'topic.comparisonTask', 'topic.comparisonMethod', 'topic.comparisonBaseline',
    'topic.comparisonMetric', 'topic.comparisonConditions'] as const
  return <div className={css.tableScroll} tabIndex={0} aria-label={t('topic.comparison')}>
    <table className={css.table}>
      <thead><tr>{headings.map(key => <th key={key} scope="col">{t(key)}</th>)}</tr></thead>
      <tbody>{revision.comparison.map(row => <tr key={row.paperId}>
        <th scope="row">{row.title ?? paperMap.get(row.paperId)?.title ?? row.paperId}
          <References evidence={row.evidence} onEvidence={onEvidence} t={t} />
        </th>
        {[row.task, row.method, row.baseline, row.metric, row.conditions].map((text, index) =>
          <td key={headings[index + 1]}>{text.trim() || <span className={css.muted}>{t('topic.unreported')}</span>}</td>)}
      </tr>)}</tbody>
    </table>
  </div>
}
