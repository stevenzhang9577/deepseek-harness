import { requireValue } from '../src/core/errors.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { observePull, readPull } from '../src/sources/github-pull.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const head = 'a'.repeat(40)
let host: Host | undefined

afterEach(async () => {
  await host?.stop()
  host = undefined
})

it.each([false, true])('runs the worker-to-ticket merge path with lost response=%s', async (lostResponse) => {
  const app = (host = await startRuntime(undefined, { governedMergeReviewers: ['maintainer'] }))
  const { sessionId, ticket } = await app.acceptedTicket(feishu('merge01', 'Fix the stylesheet'))
  let approved = false
  let mergeable = false
  let merged = false
  const github = vi.mocked(Commands.prototype.gh).mockImplementation(async (args) => {
    switch (args[1]) {
      case 'repos/acme/widgets/pulls/42':
        return {
          state: merged ? 'closed' : 'open',
          draft: false,
          merged,
          merge_commit_sha: merged ? 'b'.repeat(40) : null,
          head: {
            sha: head,
            ref: `agent/${requireValue(ticket.execution).name}`,
            repo: { full_name: 'acme/widgets' },
          },
          user: { login: 'agent-bot' },
          html_url: 'https://github.com/acme/widgets/pull/42',
          mergeable,
          mergeable_state: mergeable ? 'clean' : 'blocked',
        }
      case 'repos/acme/widgets/pulls/42/reviews':
        return [
          approved
            ? [
              {
                id: 13,
                commit_id: head,
                state: 'APPROVED',
                submitted_at: '2026-11-23T12:00:00Z',
                user: { login: 'maintainer', type: 'User' },
              },
            ]
            : [],
        ]
      case 'repos/acme/widgets/pulls/42/merge':
        merged = true
        if (lostResponse) throw new Error('Connection ended before response')
        return { merged: true, sha: 'b'.repeat(40) }
      default:
        return { default_branch: 'master' }
    }
  })
  const writes = () => github.mock.calls.filter(([args]) => args[1] === 'repos/acme/widgets/pulls/42/merge')

  await expect(app.runTool(sessionId, 'orchestrator_request_merge', { pr_number: 42 })).rejects.toThrow(
    'Report the assigned work ready',
  )
  await app.runTool(sessionId, 'orchestrator_report', {
    state: 'ready',
    summary: 'Tests passed. PR ready for review.',
    pr_number: 42,
  })
  await expect(app.runTool(sessionId, 'orchestrator_request_merge', { pr_number: 41 })).rejects.toThrow(
    'owned by this ticket',
  )
  const requested = await app.runTool(sessionId, 'orchestrator_request_merge', { pr_number: 42 })
  expect(requested).toMatchObject({ state: 'awaiting_review', head })
  await app.runtime.idle()
  expect(writes()).toHaveLength(0)
  const page = await app.api('GET', `tickets/${ticket.id}`)
  expect(page.status).toBe(200)
  expect(page.body.governedMerges).toEqual([
    expect.objectContaining({ head, state: 'awaiting_review', reviewers: ['maintainer'] }),
  ])

  const tick = async () => {
    app.runtime.store.db.prepare("UPDATE effect SET due = 0 WHERE kind = 'governedMerge'").run()
    await app.runtime.pump()
    await app.runtime.idle()
  }
  approved = true
  await tick()
  expect(writes()).toHaveLength(0)
  expect(app.runtime.governedMerge.forTicket(ticket.id)).toEqual([
    expect.objectContaining({ state: 'awaiting_checks' }),
  ])

  mergeable = true
  await tick()
  expect(writes()).toEqual([[['api', 'repos/acme/widgets/pulls/42/merge', '--method', 'PUT', '-f', `sha=${head}`]]])
  if (lostResponse) {
    expect(app.runtime.governedMerge.forTicket(ticket.id)[0]?.state).toBe('unknown')
    expect((await app.api('POST', `tickets/${ticket.id}/merges/missing/reconcile`)).status).toBe(404)
    const reconciliation = await app.api('POST', `tickets/${ticket.id}/merges/${requested.id}/reconcile`)
    expect(reconciliation).toEqual({ status: 200, body: { state: 'merged' } })
  }
  expect(app.runtime.governedMerge.forTicket(ticket.id)).toEqual([
    expect.objectContaining({
      state: 'merged',
      reviewer: 'maintainer',
      reviewId: 13,
      head,
      mergeSha: 'b'.repeat(40),
    }),
  ])
  const duplicate = await app.runTool(sessionId, 'orchestrator_request_merge', { pr_number: 42 })
  expect(duplicate).toMatchObject({ id: requested.id, state: 'merged' })
  await tick()
  expect(writes()).toHaveLength(1)
  const githubSource = app.runtime.context({ kind: 'github', health: ['github'] })
  await observePull(githubSource, await readPull(githubSource, 42))
  await app.runtime.idle()
  expect(app.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ outcome: 'merged' })
})
