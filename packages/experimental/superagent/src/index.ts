/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { apply as registerGitHub } from './sources/github.ts'
import { apply as registerFeishu } from './sources/feishu.ts'

/** Host entry for the opt-in Superagent bundle. */
export const name = 'dsh-superagent'
/** Runtime services used to create, govern, and observe managed Sessions. */
export const inject = [
  'agents',
  'profileContext',
  'sessionController',
  'sessionPersistence',
  'workspaceRegistry',
  'permissionPresets',
  'approval',
  'sandboxPolicy',
  'tools',
  'systemPrompt',
  'skills',
  'webServer',
  'llm',
  'subprocess',
]
export { Config }

const SHIPPED_PROFILES = new Set(['web', 'desktop', 'headless', 'sdk', 'sdk-minimal', 'acp'])

/**
 * Mount Superagent and its sources in a dedicated Web profile.
 * @param ctx - Plugin-owned context and injected Host services.
 * @param config - Local machine settings for this installation.
 */
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  if (SHIPPED_PROFILES.has(ctx.profileContext.name))
    throw new Error('Superagent requires a dedicated DSH Web profile.')
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber
      .restart()
      .then(() => {
        ctx.get('settings')?.describe()
      })
      .catch((error: unknown) => {
        ctx.logger.error('dsh-superagent restart failed: %s', String(error))
      })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => {
    await runtime.stop()
  })
  registerGitHub(ctx)
  if (machine.enableFeishu) registerFeishu(ctx)
  await runtime.ready
  ctx.logger.info(
    runtime.configured()
      ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel'
      : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`,
  )
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
