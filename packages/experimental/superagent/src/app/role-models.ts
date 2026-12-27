/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({
    provider: model.provider,
    model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: brandString<ReasoningEffortId>(model.reasoningEffort) } : {}),
  })
  return {
    provider: value.provider,
    model: value.model,
    ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}),
  }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (model === null) return
  const hasSelection = () => {
    if (agent.session.requestHeader() !== undefined) return true
    const snapshot = ctx.get('sessionProjections')?.getProjections(agent.session, ['modelSelection'])
    if (!snapshot?.values.modelSelection || 'error' in snapshot) {
      throw new HarnessError('Cannot read the Session model selection', 'MODEL_SELECTION_UNAVAILABLE', { cause: snapshot?.error })
    }
    return snapshot.values.modelSelection.next !== null
  }
  if (hasSelection()) return
  const selected = await resolveRoleModel(ctx, model)
  if (hasSelection()) return
  agent.model.select(selected)
  await ctx.sessionPersistence.flush()
}
