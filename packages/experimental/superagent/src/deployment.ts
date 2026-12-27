/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { agentVariables, runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
const deploymentFields = {
  stateDir: absolute(
    'Stores the database, locks, Git configuration, command shims, and default ticket directories. Defaults to the superagent directory inside the Desktop profile. Required for Web profiles.',
  ),
  enableFeishu: s.boolean().default(false).description('Enable the optional Feishu message source.'),
  analysisCodexCli: absolute('Optional Codex executable for local history and turns. Defaults to Codex on PATH or the macOS Homebrew path.'),
  localCodexSocket: absolute('Optional Unix socket of the owner’s shared Codex App Server for live turns.'),
  localCodexProjectRoot: absolute('Parent folder for new managed projects. The Mac Desktop profile registers each folder in Codex before starting its threads.')
    .default(join(homedir(), 'Projects', 'Superagent')).volatile(),
  localCodexIdleMs: s.number().min(1000).max(86_400_000).step(1).default(300_000)
    .description('Time without observed Codex activity before Superagent reviews a managed turn.').volatile(),
  localClaudeCli: absolute('Optional Claude Code executable for local turns. Defaults to Claude on PATH or the macOS Homebrew path.'),
  localClaudeUseUserConnection: s.boolean().default(false)
    .description('Use the Anthropic endpoint and credentials from the local Claude user settings for Superagent turns.').volatile(),
  localClaudeModel: s.string().pattern(/^[A-Za-z0-9][^\s\p{Cc}]*$/u)
    .description('Optional Claude Code model name or provider model ID for Superagent turns.').volatile(),
  localAgyCli: absolute('Optional Antigravity CLI executable supporting agy acp. Defaults to agy on PATH or in ~/.local/bin.'),
  workerPermissionMode: s
    .union(['workspace-write', 'legacy'])
    .default('workspace-write')
    .description('Managed worker filesystem permissions. Legacy restores unrestricted shell access.'),
  governedMergeReviewers: s
    .array(s.string().pattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/))
    .default([])
    .description(
      'GitHub user logins whose exact-commit approval can authorize a ticket-owned pull request merge. Empty disables managed merges.',
    ),
  promptMaxChars: s
    .number()
    .min(LIMITS.promptMaxChars.min)
    .max(LIMITS.promptMaxChars.max)
    .step(1)
    .default(100000)
    .description('Largest saved prompt configuration, in characters.')
    .volatile(),
  admissionContextMaxPages: s
    .number()
    .min(LIMITS.admissionContextMaxPages.min)
    .max(LIMITS.admissionContextMaxPages.max)
    .step(1)
    .default(10)
    .description('Pages of thread context one assessment may read.')
    .volatile(),
  admissionContextTimeoutMs: s
    .number()
    .min(LIMITS.admissionContextTimeoutMs.min)
    .max(LIMITS.admissionContextTimeoutMs.max)
    .step(1)
    .default(15000)
    .description('Time limit of one context read during an assessment, in milliseconds.')
    .volatile(),
}
/** Volatile settings apply at each use. Changing the state directory remounts the plugin. */
export const Config = s.object(deploymentFields)
type Validated = ReturnType<typeof Config>
type OptionalField = 'stateDir' | 'analysisCodexCli' | 'localCodexSocket' | 'localClaudeCli' | 'localAgyCli'
/** The loader omits optional settings without a value and supplies configured defaults. */
export type DeploymentConfig = Pick<Validated, Exclude<keyof typeof deploymentFields, OptionalField>>
  & Partial<Pick<Validated, OptionalField>>
export interface Machine {
  stateDir: string
  enableFeishu?: boolean
  analysisCodexCli?: string
  localCodexSocket?: string
  /** Local macOS Desktop owner uses the app's registered projects for managed assignments. */
  desktopCodexProjects?: true
  localCodexProjectRoot: Volatile<string>
  localCodexIdleMs: Volatile<number>
  localClaudeCli?: string
  localClaudeUseUserConnection: Volatile<boolean>
  localClaudeModel: Volatile<string | undefined>
  localAgyCli?: string
  workerPermissionMode?: 'workspace-write' | 'legacy'
  governedMergeReviewers?: readonly string[]
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source',
  branchPrefix: 'in the prepare command of the Execution settings',
  github: 'on the GitHub Source',
  feishu: 'on the Feishu Source',
  author: 'prompt text',
  repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings',
  blockedCommands: 'in the Execution settings',
}

/**
 * Resolve machine settings and reject unrecognized profile configuration.
 * @param config - Validated configuration for the bundle.
 * @param defaultStateDir - State directory supplied by Desktop when the profile has no override.
 * @returns Machine settings for one runtime.
 */
export function machineOf(config: DeploymentConfig, defaultStateDir?: string): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length)
    throw new Error(
      `dsh-superagent configuration has keys it does not use: ${unknown.map(key => (MOVED[key] ? `${key} (now ${MOVED[key]})` : key)).join(', ')}; see the deployment guide`,
    )
  const {
    stateDir = defaultStateDir,
    enableFeishu,
    analysisCodexCli,
    localCodexSocket,
    localCodexProjectRoot,
    localCodexIdleMs,
    localClaudeCli,
    localClaudeUseUserConnection,
    localClaudeModel,
    localAgyCli,
    workerPermissionMode,
    governedMergeReviewers,
    promptMaxChars,
    admissionContextMaxPages,
    admissionContextTimeoutMs,
  } = config
  if (!stateDir) throw new Error('Set stateDir in the dedicated Superagent Web profile.')
  const desktopHome = join(homedir(), '.codex')
  const desktopDaemon = join(desktopHome, 'app-server-control', 'app-server-control.sock')
  const localDesktop = defaultStateDir && process.platform === 'darwin'
    && (localCodexSocket === undefined || resolve(localCodexSocket) === desktopDaemon)
    && (!process.env.CODEX_HOME || resolve(process.env.CODEX_HOME) === desktopHome)
  return {
    stateDir,
    enableFeishu,
    ...(analysisCodexCli === undefined ? {} : { analysisCodexCli }),
    ...(localCodexSocket === undefined ? {} : { localCodexSocket }),
    ...(localDesktop && { desktopCodexProjects: true as const }),
    localCodexProjectRoot, localCodexIdleMs,
    ...(localClaudeCli === undefined ? {} : { localClaudeCli }),
    localClaudeUseUserConnection,
    localClaudeModel,
    ...(localAgyCli === undefined ? {} : { localAgyCli }),
    workerPermissionMode,
    governedMergeReviewers,
    promptMaxChars,
    admissionContextMaxPages,
    admissionContextTimeoutMs,
  }
}

export const GithubAccountsSchema = z.object({
  repository: z
    .string()
    .trim()
    .regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name')
    .default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: Object.keys(GithubAccountsSchema.shape),
  feishu: Object.keys(FeishuBotSchema.shape),
}

export interface Deployment extends Machine {
  repository: string
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
}
export interface FeishuBot {
  cli: string
  appId: string
  brand: 'feishu' | 'lark'
  botId: string
  name: string
}

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name)
    ? [name]
    : path
      .split(delimiter)
      .filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude)))
      .map(dir => join(dir, name))
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK)
        return candidate
      }
    } catch {
      /* Not an executable file here; try the next PATH directory. */
    }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/**
 * Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches
 * the real binary.
 */
export function workerProbe(
  subprocess: SubprocessRuntime,
  stateDir: string,
  cwd: string,
  signal: AbortSignal,
): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  const env = { ...agentVariables(stateDir), PATH: path }
  return argv =>
    runAsWorker(
      subprocess,
      argv,
      cwd,
      AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      env,
    )
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({
  name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  push: z.boolean().nullable(),
})
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined /* Non-JSON output; the caller surfaces the setup failure. */
  }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(
  machine: Machine,
  github: unknown,
  probe: Probe,
  path = process.env.PATH ?? '',
): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try {
    cli = executable(accounts.cli, path, workerBin(stateDir))
  } catch (error) {
    throw new SetupError('agentCliMissing', { output: reason(error) })
  }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => {
    throw new SetupError('agentCliSignedOut', { output: reason(error) })
  })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(
    RepositoryAccess,
    await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch(
      (error: unknown) => {
        throw new SetupError('repositoryUnreadable', {
          account: agent.login,
          repository: remote,
          output: reason(error),
        })
      },
    ),
  )
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return {
    ...machine,
    repository,
    github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` },
  }
}

const AuthStatus = z.object({
  appId: z.string().regex(/^cli_[A-Za-z0-9]+$/),
  brand: z.enum(['feishu', 'lark']).default('feishu'),
  identities: z.object({ bot: z.object({ status: z.string() }) }),
})
const BotInfo = z.object({
  bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }),
})
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(
  machine: Machine,
  feishu: unknown,
  probe: Probe,
  path = process.env.PATH ?? '',
): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => {
    throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) })
  }
  let cli = ''
  try {
    cli = executable(name, path, workerBin(machine.stateDir))
  } catch (error) {
    fail(error)
  }
  const run = (...args: string[]): Promise<string> =>
    probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(
      fail,
    )
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready')
    fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(
    BotInfo,
    (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '',
  )
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
