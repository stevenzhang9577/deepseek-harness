/** Subprocess provider for the shell groups of Superagent's managed presets. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime, SubprocessSpawnSpec, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Access to the Host's process provider and per-Session Superagent environment. */
    superagentProcesses: {
      readonly subprocess: SubprocessRuntime
      environment(sessionId: string): NodeJS.ProcessEnv
    }
  }
}

/** Delegates to the Host provider after binding a managed shell to its Session's execution environment. */
export default class WorkerSubprocess extends Service implements SubprocessRuntime {
  static inject = ['superagentProcesses']
  /** Identifies the isolated provider to the managed Session's shell guard. */
  readonly superagentEnvironment = true

  constructor(ctx: Context) {
    super(ctx, 'subprocess')
  }

  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal) {
    return this.ctx.superagentProcesses.subprocess.resolveExecutable(command, env, signal)
  }

  terminalEnvironment(signal?: AbortSignal) {
    return this.ctx.superagentProcesses.subprocess.terminalEnvironment(signal)
  }

  spawn(spec: SubprocessSpawnSpec) {
    const sessionId = spec.env?.DSH_SESSION_ID
    if (!sessionId) throw new Error('The Superagent shell requires a managed Session.')
    const processes = this.ctx.superagentProcesses
    return processes.subprocess.spawn({ ...spec, env: { ...spec.env, ...processes.environment(sessionId) } })
  }

  spawnTerminal(spec: SubprocessTerminalSpawnSpec) {
    return this.ctx.superagentProcesses.subprocess.spawnTerminal(spec)
  }
}
