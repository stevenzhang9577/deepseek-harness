import { matching } from './fixtures/matching.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  GitHubGovernedMergeTransport,
  GovernedMerge,
  type GovernedMergeRecord,
  type GovernedPull,
  type GovernedReview,
} from '../src/app/governed-merge.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { deferred } from './fixtures/async.ts'
import { testDeployment } from './fixtures/deployment.ts'

const HEAD = '1'.repeat(40)
const NEW_HEAD = '2'.repeat(40)
const MERGE = '3'.repeat(40)
const NOW = '2026-11-24T00:00:00.000Z'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'governed-merge-'))
  store = new Store(join(directory, 'db.sqlite'))
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

function reopen() {
  store.close()
  store = new Store(join(directory, 'db.sqlite'))
}

function review(id: number, login: string, overrides: Partial<GovernedReview> = {}): GovernedReview {
  return { id, state: 'APPROVED', commit: HEAD, submittedAt: NOW, user: { login, type: 'User' }, ...overrides }
}

function fixture() {
  const current: GovernedPull = {
    state: 'open',
    draft: false,
    merged: false,
    authorLogin: 'author',
    head: HEAD,
    mergeable: true,
    mergeability: 'clean',
  }
  const transport = {
    repository: 'Example/Repo',
    actorLogin: 'agent',
    pull: vi.fn(async (_number: number, _signal?: AbortSignal): Promise<GovernedPull> => ({ ...current })),
    reviews: vi.fn(async (_number: number, _signal?: AbortSignal): Promise<GovernedReview[]> => []),
    merge: vi.fn(
      async (
        _number: number,
        _head: string,
        _signal?: AbortSignal,
      ): ReturnType<GitHubGovernedMergeTransport['merge']> => ({ merged: true, sha: MERGE }),
    ),
  }
  const authorize = vi.fn((_ticket: string, _number: number) => {})
  const canDispatch = vi.fn(() => true)
  const service = () =>
    new GovernedMerge(store, {
      transport,
      authorize,
      canDispatch,
      reviewers: ['Owner', 'second', 'agent', 'author', 'ci[bot]'],
      now: () => new Date(NOW),
    })
  return { current, transport, authorize, canDispatch, service }
}

it('persists an exact-head proposal without dispatch and resumes that proposal after reopening SQLite', async () => {
  const { service, transport } = fixture()
  const first = service()
  const proposed = await first.request('ticket', 5)
  expect(proposed).toMatchObject({
    state: 'awaiting_review',
    head: HEAD,
    ticketId: 'ticket',
    repository: 'example/repo',
    pullNumber: 5,
  })
  expect(first.reviewers).not.toContain('ci[bot]')
  expect(transport.merge).not.toHaveBeenCalled()

  reopen()
  const restarted = service()
  expect(restarted.pending()).toEqual([proposed])
  expect(await restarted.request('ticket', 5)).toEqual(proposed)
  transport.reviews.mockResolvedValue([review(12, 'owner')])
  transport.merge.mockImplementationOnce(async () => {
    expect(restarted.forTicket('ticket')).toEqual([
      matching.objectContaining({ state: 'in_flight', reviewer: 'owner', reviewId: 12, startedAt: NOW }),
    ])
    return { merged: true, sha: MERGE }
  })
  expect(await restarted.advance(proposed.id)).toMatchObject({
    state: 'merged',
    mergeSha: MERGE,
    reviewer: 'owner',
    reviewId: 12,
  })
  expect(transport.merge.mock.calls).toEqual([[5, HEAD, undefined]])
  expect(await restarted.advance(proposed.id)).toMatchObject({ state: 'merged' })
  expect(transport.merge).toHaveBeenCalledTimes(1)
})

it('requires an independent, configured GitHub user whose latest decisive review approves the exact head', async () => {
  const { service, transport } = fixture()
  const merge = service()
  const proposal = await merge.request('ticket', 3)
  transport.reviews.mockResolvedValue([
    review(1, 'owner', { commit: NEW_HEAD }),
    review(2, 'unlisted'),
    review(3, 'agent'),
    review(4, 'author'),
    review(5, 'ci[bot]'),
    review(6, 'Owner', { user: { login: 'Owner', type: 'Bot' } }),
    review(7, 'second'),
    review(8, 'second', { state: 'DISMISSED' }),
  ])
  expect(await merge.advance(proposal.id)).toMatchObject({ state: 'awaiting_review' })
  transport.reviews.mockResolvedValue([review(10, 'owner'), review(11, 'second', { state: 'CHANGES_REQUESTED' })])
  expect(await merge.advance(proposal.id)).toMatchObject({ state: 'awaiting_review' })
  expect(transport.merge).not.toHaveBeenCalled()
  transport.reviews.mockResolvedValue([
    review(10, 'owner'),
    review(11, 'second', { state: 'CHANGES_REQUESTED' }),
    review(12, 'second'),
  ])
  expect(await merge.advance(proposal.id)).toMatchObject({ state: 'merged', reviewer: 'second' })
})

it('rechecks the latest head and policy just before reserving an irreversible write', async () => {
  const { service, transport, current, authorize } = fixture()
  const merge = service()
  const proposed = await merge.request('ticket', 12)
  transport.reviews.mockImplementationOnce(async () => {
    current.head = NEW_HEAD
    return [review(1, 'owner')]
  })
  expect(await merge.advance(proposed.id)).toMatchObject({
    state: 'rejected',
    detail: matching.stringMatching(/head changed/),
  })
  const fresh = await merge.request('ticket', 12)
  expect(fresh).toMatchObject({ state: 'awaiting_review', head: NEW_HEAD })
  expect(fresh.id).not.toBe(proposed.id)
  transport.reviews.mockImplementationOnce(async () => {
    authorize.mockImplementation(() => {
      throw new Error('revoked')
    })
    return [review(2, 'owner', { commit: NEW_HEAD })]
  })
  expect(await merge.advance(fresh.id)).toMatchObject({
    state: 'rejected',
    detail: matching.stringMatching(/no longer/),
  })
  expect(transport.merge).not.toHaveBeenCalled()
})

it('requires a non-draft pull and never dispatches against a different configured repository', async () => {
  const { service, transport, current } = fixture()
  const merge = service()
  current.draft = true
  await expect(merge.request('ticket', 3)).rejects.toThrow('draft')
  expect(merge.pending()).toEqual([])
  current.draft = false
  const proposed = await merge.request('ticket', 3)
  transport.repository = 'Example/Different'
  expect(await merge.advance(proposed.id)).toMatchObject({
    state: 'rejected',
    detail: matching.stringMatching(/repository changed/),
  })
  expect(transport.merge).not.toHaveBeenCalled()
})

it('waits for checks and can retry after a definitive GitHub readiness refusal', async () => {
  const { service, transport, current } = fixture()
  const merge = service()
  const proposed = await merge.request('ticket', 9)
  transport.reviews.mockResolvedValue([review(1, 'owner')])
  for (const readiness of [
    { mergeable: null, mergeability: 'clean' },
    { mergeable: false, mergeability: 'clean' },
    ...['blocked', 'behind', 'dirty', 'unknown', 'draft', 'unstable'].map(mergeability => ({
      mergeable: true,
      mergeability,
    })),
  ]) {
    Object.assign(current, readiness)
    expect(await merge.advance(proposed.id)).toMatchObject({ state: 'awaiting_checks', reviewer: 'owner' })
    expect(transport.merge).not.toHaveBeenCalled()
  }
  Object.assign(current, { mergeable: true, mergeability: 'clean' })
  transport.merge.mockResolvedValueOnce({ merged: false, retry: 'not_ready' })
  expect(await merge.advance(proposed.id)).toMatchObject({ state: 'awaiting_checks', attempts: 1 })
  expect(merge.pending()).toHaveLength(1)
  expect(await merge.advance(proposed.id)).toMatchObject({ state: 'merged', attempts: 2 })
  expect(transport.merge).toHaveBeenCalledTimes(2)
})

it('preserves an approval proposal when dispatch is paused while GitHub reads are running', async () => {
  const { service, transport, canDispatch } = fixture()
  const merge = service()
  const proposed = await merge.request('ticket', 9)
  transport.reviews.mockImplementationOnce(async () => {
    canDispatch.mockReturnValue(false)
    return [review(1, 'owner')]
  })
  expect(await merge.advance(proposed.id)).toEqual(proposed)
  expect(transport.merge).not.toHaveBeenCalled()
  canDispatch.mockReturnValue(true)
  transport.reviews.mockResolvedValue([review(1, 'owner')])
  expect(await merge.advance(proposed.id)).toMatchObject({ state: 'merged' })
})

it('allows concurrent advances to send one merge request after a committed claim', async () => {
  const { service, transport } = fixture()
  const merge = service()
  const proposed = await merge.request('ticket', 9)
  transport.reviews.mockResolvedValue([review(1, 'owner')])
  const hold = deferred<{ merged: boolean; sha?: string }>()
  transport.merge.mockReturnValue(hold.promise)
  const first = merge.advance(proposed.id)
  const second = merge.advance(proposed.id)
  await vi.waitFor(() => { expect(transport.merge).toHaveBeenCalledTimes(1) }, { interval: 2 })
  hold.resolve({ merged: true, sha: MERGE })
  expect((await Promise.all([first, second])).map(item => item.state).sort()).toEqual(['in_flight', 'merged'])
  expect(transport.merge).toHaveBeenCalledTimes(1)
})

it('keeps an ambiguous dispatch blocked across new heads and reconciles only by reading GitHub', async () => {
  const { service, transport, current } = fixture()
  const merge = service()
  const proposed = await merge.request('ticket', 9)
  transport.reviews.mockResolvedValue([review(1, 'owner')])
  transport.merge.mockRejectedValueOnce(new Error('connection lost'))
  expect(await merge.advance(proposed.id)).toMatchObject({ state: 'unknown' })
  current.head = NEW_HEAD
  expect(await merge.request('ticket', 9)).toMatchObject({ id: proposed.id, state: 'unknown' })
  const previousReads = transport.pull.mock.calls.length
  expect(await merge.reconcileOperation('wrong-ticket', proposed.id)).toBeUndefined()
  expect(await merge.reconcileOperation('ticket', 'missing-operation')).toBeUndefined()
  expect(transport.pull).toHaveBeenCalledTimes(previousReads)
  expect(await merge.reconcileOperation('ticket', proposed.id)).toMatchObject({ state: 'unknown' })
  Object.assign(current, { state: 'closed', merged: true, mergeSha: MERGE })
  expect(await merge.reconcileOperation('ticket', proposed.id)).toMatchObject({ state: 'unknown' })
  current.head = HEAD
  expect(await merge.reconcileOperation('ticket', proposed.id)).toMatchObject({
    state: 'merged',
    mergeSha: MERGE,
    detail: matching.stringMatching(/outcome was unavailable/),
  })
  const reconciledReads = transport.pull.mock.calls.length
  expect(await merge.reconcileOperation('ticket', proposed.id)).toMatchObject({ state: 'merged' })
  expect(transport.pull).toHaveBeenCalledTimes(reconciledReads)
  expect(transport.merge).toHaveBeenCalledTimes(1)
})

it('recovers an intent left in flight by a crashed host without calling merge again', async () => {
  const { service, transport, current } = fixture()
  const merge = service()
  const proposal = await merge.request('ticket', 6)
  // This is the on-disk state if the host dies between claim and remote outcome.
  const interrupted: GovernedMergeRecord = {
    ...proposal,
    state: 'in_flight',
    reviewer: 'owner',
    reviewId: 11,
    approvedAt: NOW,
    startedAt: NOW,
  }
  store.db.prepare('UPDATE governed_merge SET value = ? WHERE id = ?').run(JSON.stringify(interrupted), proposal.id)

  reopen()
  const restarted = service()
  await restarted.recover()
  expect(restarted.forTicket('ticket')).toEqual([matching.objectContaining({ state: 'unknown' })])
  expect(restarted.pending()).toEqual([])
  expect(await restarted.advance(proposal.id)).toMatchObject({ state: 'unknown' })

  reopen()
  Object.assign(current, { state: 'closed', merged: true, mergeSha: MERGE })
  const afterMerge = service()
  await afterMerge.recover()
  expect(afterMerge.forTicket('ticket')).toEqual([matching.objectContaining({ state: 'merged', mergeSha: MERGE })])
  expect(transport.merge).not.toHaveBeenCalled()
})

it('leaves the receipt unknown when a reconciliation read is aborted before it can record the result', async () => {
  const { service, transport, current } = fixture()
  const merge = service()
  const proposal = await merge.request('ticket', 6)
  transport.reviews.mockResolvedValue([review(1, 'owner')])
  transport.merge.mockRejectedValueOnce(new Error('connection lost'))
  expect(await merge.advance(proposal.id)).toMatchObject({ state: 'unknown' })
  const abort = new AbortController()
  transport.pull.mockImplementationOnce(async () => {
    abort.abort()
    return { ...current, state: 'closed', merged: true, mergeSha: MERGE }
  })
  await expect(merge.reconcileOperation('ticket', proposal.id, abort.signal)).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(merge.forTicket('ticket')).toEqual([matching.objectContaining({ state: 'unknown' })])
  expect(transport.merge).toHaveBeenCalledTimes(1)
})

it('dispatches a repository-scoped GitHub PUT with the approved SHA and recognizes a definite head conflict', async () => {
  const signal = new AbortController().signal
  const deployment = testDeployment({ repository: 'Example/Repo' })
  const commands = new Commands(() => deployment, {}, signal)
  const withSignal = vi.spyOn(commands, 'withSignal').mockReturnValue(commands)
  const run = vi.spyOn(commands, 'run').mockResolvedValue(JSON.stringify({ merged: true, sha: MERGE }))
  const transport = new GitHubGovernedMergeTransport(commands)
  expect(await transport.merge(23, HEAD, signal)).toEqual({ merged: true, sha: MERGE })
  expect(withSignal.mock.calls).toEqual([[signal]])
  expect(run.mock.calls).toEqual([[deployment.github.cli, ['api', 'repos/Example/Repo/pulls/23/merge', '--method', 'PUT', '-f', `sha=${HEAD}`]]])
  run.mockRejectedValueOnce(new CliError('Conflict', 409))
  expect(await transport.merge(23, HEAD)).toEqual({ merged: false })
  run.mockRejectedValueOnce(new CliError('Not Allowed', 405))
  expect(await transport.merge(23, HEAD)).toEqual({ merged: false, retry: 'not_ready' })
})
