/** Mounts Superagent and its sources in the current DSH Host. */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import type {} from './worker-subprocess.ts'
import { apply as registerGitHub } from './sources/github.ts'
import { apply as registerFeishu } from './sources/feishu.ts'

/** Host entry for the opt-in Superagent bundle. */
export const name = 'dsh-superagent'
/** Runtime services used to create, govern, and observe managed Sessions. */
export const inject = [
  'agents',
  'profileContext',
  'sessionController',
  'modelController',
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

const UNSUPPORTED_PROFILES = new Set(['web', 'headless', 'sdk', 'sdk-minimal', 'acp'])

/**
 * Mount Superagent and its sources in Desktop or a dedicated Web profile.
 * @param ctx - Plugin-owned context and injected Host services.
 * @param config - Local machine settings for this installation.
 */
export function apply(ctx: Context, config: DeploymentConfig): void {
  const { name: profile, dir } = ctx.profileContext
  if (UNSUPPORTED_PROFILES.has(profile))
    throw new Error('Superagent requires Desktop or a dedicated DSH Web profile.')
  const machine = machineOf(config, profile === 'desktop' ? join(dir, 'superagent') : undefined)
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
  ctx.provide('superagentProcesses', {
    subprocess: ctx.subprocess,
    environment: (sessionId: string) => runtime.shellEnvironment(sessionId),
  })
  ctx.effect(() => async () => {
    await runtime.stop()
  })
  registerGitHub(ctx)
  if (machine.enableFeishu) registerFeishu(ctx)
  void runtime.ready.then(() => {
    ctx.logger.info(
      runtime.configured()
        ? 'dsh-superagent ready'
        : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`,
    )
  }, (error: unknown) => {
    ctx.logger.error('dsh-superagent could not start: %s', String(error))
  })
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
