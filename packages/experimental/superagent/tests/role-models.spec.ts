import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent/src/model-selection.ts'
import { ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { initializeRoleModel } from '../src/app/role-models.ts'
import { testSession } from './fixtures/agent.ts'

async function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const resolve = vi.fn(async (value: LlmCallConfig) => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = await testSession(ctx, SessionId('role-model'))
  const options = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const projection = modelSelectionProjectionDefinition
  const state = () => session.snapshotEvents().reduce(projection.apply, projection.init(session.header, session.inheritedEventCount))
  ctx.reflect.provide('sessionProjections', {
    getProjections: () => ({ values: { modelSelection: { next: state().pending ?? state().lastUsed } } }),
  })
  const model = new AgentModel(state, session, options)
  const unused = (): never => { throw new Error('The role model fixture does not drive an Agent') }
  const agent: Agent = {
    id: session.id, session, ctx, options, model, status: 'idle',
    get inbox() { return unused() },
    cancel: unused, whenIdle: unused, runMaintenance: unused,
    send: unused, followup: unused, steer: unused, inject: unused, wake: unused,
  }
  return { ctx, agent, options, resolve, flush }
}

it('records the role model as a Session selection and preserves the Host default', async () => {
  const { ctx, agent, options, flush } = await fixture()
  const role = { provider: 'worker-provider', model: 'worker-model' }
  await initializeRoleModel(ctx, agent, role)
  expect(agent.model.current()).toEqual(role)
  expect(options).toEqual({ provider: 'host', model: 'default', reasoningEffort: 'high' })
  expect(agent.session.snapshotEvents()).toEqual([expect.objectContaining({ type: 'model/selection', data: role })])
  expect(flush).toHaveBeenCalledOnce()
})

it('preserves a later selection made while the role route is resolving', async () => {
  const { ctx, agent, resolve, flush } = await fixture()
  const pending = Promise.withResolvers<LlmCallConfig>()
  const role = { provider: 'worker', model: 'one' }
  resolve.mockReturnValueOnce(pending.promise)
  const initializing = initializeRoleModel(ctx, agent, role)
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  pending.resolve(role)
  await initializing
  expect(agent.model.current()).toEqual(manual)
  expect(flush).not.toHaveBeenCalled()
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async (kind) => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.model.select(existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(agent.model.current()).toEqual(existing)
  expect(resolve).not.toHaveBeenCalled()
})

it('inherits the Host model when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(agent.model.current()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents()).toEqual([])
})
