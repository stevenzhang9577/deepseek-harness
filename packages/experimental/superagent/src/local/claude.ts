/** Claude Code continuation, tool decisions, and active-writer detection through native interfaces. */
import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { CanUseTool, HookCallback, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { scrubbedParentEnv, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { externalText, object } from '../analysis/sources.ts'
import type { AnalysisSession } from '../analysis/contracts.ts'
import type { Machine } from '../deployment.ts'
import { terminalProcessSchema, type BoardSession, type TerminalProcess } from './board-types.ts'
import { findLocalCli, LocalError, type NativeResult, type NativeRun } from './native.ts'

const READ_TOOLS = ['Read', 'Grep', 'Glob']
const WRITE_TOOLS = ['Edit', 'Write', 'Bash']
const MAX_REPLY = 32_000
const credential = z.string().regex(/^[^\s\p{Cc}]+$/u).optional()
const userConnection = z.object({ env: z.object({
  ANTHROPIC_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  ANTHROPIC_AUTH_TOKEN: credential,
  ANTHROPIC_API_KEY: credential,
}).refine(env => env.ANTHROPIC_AUTH_TOKEN !== undefined || env.ANTHROPIC_API_KEY !== undefined) })
type ClaudeMachine = Pick<Machine, 'localClaudeCli' | 'localClaudeModel' | 'localClaudeUseUserConnection'>
const activeSessions = z.array(z.object({
  sessionId: z.string().optional(), id: z.string().optional(), fullId: z.string().optional(),
  kind: z.string().optional(), cwd: z.string().optional(), pid: z.number().optional(),
  startedAt: z.number().optional(), name: z.string().optional(),
}))
type AgentProcess = z.infer<typeof activeSessions>[number]
const nativeId = (agent: AgentProcess) => (agent.sessionId ?? agent.fullId ?? agent.id)?.toLowerCase()
const backgroundId = terminalProcessSchema.shape.shortId
const attachScript = `on run argv
  set shellLine to "/bin/sh -c " & quoted form of "/bin/kill -0 \\"$1\\" && cd \\"$2\\" && shift 2 && exec /usr/bin/env \\"$@\\"" & " sh"
  repeat with arg in argv
    set shellLine to shellLine & " " & quoted form of (contents of arg)
  end repeat
  tell application id "com.apple.Terminal"
    do script shellLine
    activate
  end tell
end run`

async function sameProject(left: string | undefined, right: string | undefined): Promise<boolean> {
  if (!left || !right || !isAbsolute(left) || !isAbsolute(right)) return false
  const [first, second] = await Promise.all([left, right].map(path => realpath(path).catch(() => undefined)))
  return first !== undefined && first === second
}

async function background(sessions: readonly AgentProcess[], id: string, cwd: string | undefined): Promise<AgentProcess | undefined> {
  const found = sessions.filter(agent => nativeId(agent) === id.toLowerCase())
  const agent = found[0]
  if (found.length !== 1 || agent?.kind !== 'background' || !backgroundId.safeParse(agent.id).success ||
    sessions.some(other => other !== agent && other.id === agent.id) || !(await sameProject(agent.cwd, cwd))) return
  return agent
}

async function existingPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    if (await lstat(path).catch(() => undefined)) throw error
    return resolve(await existingPath(dirname(path)), relative(dirname(path), path))
  }
}

const writeGuard = (cwd: string): HookCallback => async (input) => {
  if (input.hook_event_name !== 'PreToolUse') return {}
  const path = object(input.tool_input).file_path
  if (typeof path === 'string') {
    const destination = await existingPath(resolve(cwd, path)).catch(() => undefined)
    if (destination !== undefined) {
      const within = relative(cwd, destination)
      if (!isAbsolute(within) && within !== '..' && !within.startsWith('../')) return {}
    }
  }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'Choose a file inside the selected project.' } }
}

async function claudeTurnEnv(useUserConnection: boolean | undefined, signal: AbortSignal) {
  const configDir = process.env.CLAUDE_CONFIG_DIR
  const env: NodeJS.ProcessEnv = { ...scrubbedParentEnv(), CLAUDE_CONFIG_DIR: configDir }
  if (!useUserConnection) return env
  const directory = configDir ? resolve(configDir) : join(homedir(), '.claude')
  let connection: z.infer<typeof userConnection>
  try {
    const text = await readFile(join(directory, 'settings.json'), { encoding: 'utf8', signal })
    connection = userConnection.parse(JSON.parse(text))
  } catch {
    signal.throwIfAborted()
    throw new LocalError('claudeConnection')
  }
  // A configured credential must travel with its own endpoint and headers.
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('ANTHROPIC_')) Reflect.deleteProperty(env, key)
  return { ...env, ...connection.env, CLAUDE_CONFIG_DIR: configDir ? directory : undefined }
}

async function claudeCommand(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, args: readonly string[],
  cwd: string, signal: AbortSignal): Promise<string> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  deadline.throwIfAborted()
  const run = runtime.spawn({
    argv: [executable, ...args], cwd, signal: deadline,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 500,
  })
  const chunks: Buffer[] = []
  let size = 0
  try {
    run.stderr?.resume()
    if (!run.stdout) throw new LocalError('nativeUnavailable')
    for await (const value of run.stdout) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
      size += chunk.length
      if (size > 256_000) throw new LocalError('nativeUnavailable')
      chunks.push(chunk)
    }
    const exit = await run.done
    deadline.throwIfAborted()
    if (exit.exitCode !== 0) throw new LocalError('nativeUnavailable')
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    run.terminate()
    await Promise.allSettled([run.waitForExit(AbortSignal.timeout(3000))])
  }
}

async function listAgents(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string, signal: AbortSignal) {
  try {
    return activeSessions.parse(JSON.parse(await claudeCommand(runtime, executable, ['agents', '--json'], cwd, signal)))
  } catch (error) {
    signal.throwIfAborted()
    throw error instanceof LocalError ? error : new LocalError('nativeUnavailable', error)
  }
}

async function handOffClaude(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, id: string, run: NativeRun): Promise<void> {
  const { signal, task: { cwd } } = run
  const matches = (agent: AgentProcess) => nativeId(agent) === id.toLowerCase()
  const agents = await listAgents(runtime, executable, cwd, signal)
  if (!agents.some(matches)) return
  const current = await background(agents, id, cwd)
  if (run.handoff !== 'claude-background' || !current?.id) throw new LocalError('handoffRequired')
  signal.throwIfAborted()
  try {
    await claudeCommand(runtime, executable, ['stop', current.id], cwd, signal)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    while ((await listAgents(runtime, executable, cwd, deadline)).some(matches)) await delay(200, undefined, { signal: deadline })
  } catch (error) {
    throw new LocalError('handoffUnconfirmed', error)
  }
}

/** Runs native Claude Code using the same local auth and persistent conversation id. */
export class ClaudeTurns {
  /** @param runtime - Host subprocess owner for the active-session check. @param machine - Claude executable and connection options. */
  constructor(private readonly runtime: Pick<SubprocessRuntime, 'spawn'>, private readonly machine: ClaudeMachine) {}

  /**
   * Match saved conversations to live Claude processes. Failed process checks leave the previous board observations intact.
   * @param history - Claude SDK directory.
   * @param signal - Catalog refresh lifetime.
   * @returns Native rows with terminal actions only for verified background processes on macOS.
   */
  async boardSessions(history: readonly AnalysisSession[], signal: AbortSignal): Promise<readonly BoardSession[]> {
    const rows = new Map<string, BoardSession>(history.map(session => [session.id.toLowerCase(), { ...session, state: 'recent', archived: false }]))
    const agents = await listAgents(this.runtime, findLocalCli('claude', this.machine.localClaudeCli), process.cwd(), signal)
    for (const agent of agents) {
      const id = nativeId(agent)
      if (!id || !z.uuid().safeParse(id).success || !agent.cwd || !isAbsolute(agent.cwd)) continue
      const saved = rows.get(id)
      const session = saved ?? { source: 'claude' as const, id, project: agent.cwd, title: agent.name || id, updatedAt: agent.startedAt ?? 0 }
      const current = process.platform === 'darwin' && await background(agents, id, session.project)
      const terminal = current && terminalProcessSchema.safeParse({
        shortId: current.id, pid: current.pid, startedAt: current.startedAt,
      }).data
      rows.set(id, { ...session, state: 'running', archived: false, ...(terminal && { terminal }) })
    }
    return [...rows.values()]
  }

  /**
   * Open macOS Terminal on the exact running background process selected on the board.
   * @param id - Full native session ID.
   * @param cwd - Project recorded by the board.
   * @param expected - Process identity displayed when the owner chose to attach.
   * @param signal - Owner request lifetime.
   */
  async attach(id: string, cwd: string, expected: TerminalProcess, signal: AbortSignal): Promise<void> {
    if (process.platform !== 'darwin') throw new LocalError('terminalUnavailable')
    const executable = findLocalCli('claude', this.machine.localClaudeCli)
    const current = await background(await listAgents(this.runtime, executable, cwd, signal), id, cwd)
    if (!current || current.id !== expected.shortId || current.pid !== expected.pid || current.startedAt !== expected.startedAt)
      throw new LocalError('terminalUnavailable')
    const config = process.env.CLAUDE_CONFIG_DIR
    const args = [String(expected.pid), cwd, ...(config ? [`CLAUDE_CONFIG_DIR=${resolve(config)}`] : ['-u', 'CLAUDE_CONFIG_DIR']),
      executable, 'attach', expected.shortId]
    if (args.some(arg => /\p{Cc}/u.test(arg))) throw new LocalError('terminalUnavailable')
    try {
      await claudeCommand(this.runtime, '/usr/bin/osascript', ['-e', attachScript, ...args], cwd, signal)
    } catch (error) {
      throw new LocalError('terminalOpenFailed', error)
    }
  }

  /**
   * Hand one owner-authorized turn to Claude Code and accept additional input until it finishes.
   * @param run - Verified workbench task and its lifetime.
   * @returns The final status reported by the native runner.
   */
  async run(run: NativeRun): Promise<NativeResult> {
    const { target, cwd, prompt, id } = run.task
    const { signal } = run
    const executable = findLocalCli('claude', this.machine.localClaudeCli)
    const model = this.machine.localClaudeModel.get()
    const env = await claudeTurnEnv(this.machine.localClaudeUseUserConnection.get(), signal)
    const resume = target.kind === 'resume' ? target.id : undefined
    if (resume) await handOffClaude(this.runtime, executable, resume, run)
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const controller = new AbortController()
    signal.addEventListener('abort', () => { controller.abort(signal.reason) }, { once: true, signal: controller.signal })
    signal.throwIfAborted()
    const writing = target.access === 'workspace-write'
    const queued: SDKUserMessage[] = []
    const awaiting = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    let input = Promise.withResolvers<void>()
    let ended = false
    const stop = { requested: false }
    const message = (text: string, priority: 'next' | 'now', id: string): SDKUserMessage => ({
      type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority,
      uuid: id as NonNullable<SDKUserMessage['uuid']>,
    })
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      run.submitted()
      yield message(prompt, 'next', id)
      while (!ended) {
        const next = queued.shift()
        if (next !== undefined) yield next
        else {
          await input.promise
          input = Promise.withResolvers<void>()
        }
      }
    }
    const allowed = new Set(writing ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS)
    const approve: CanUseTool = async (tool, args, context) => {
      if (allowed.has(tool) && await run.approve(tool, JSON.stringify(args, null, 2), context.signal))
        return { behavior: 'allow', updatedInput: args, toolUseID: context.toolUseID }
      return { behavior: 'deny', message: 'The Superagent owner did not allow this tool.', toolUseID: context.toolUseID }
    }
    const session = query({
      prompt: prompts(),
      options: {
        cwd, pathToClaudeCodeExecutable: executable, abortController: controller,
        env,
        ...(model === undefined ? {} : { model }),
        ...(resume ? { resume } : {}),
        persistSession: true, includePartialMessages: true, settingSources: [],
        executableArgs: ['--replay-user-messages'],
        strictMcpConfig: true, mcpServers: {}, permissionMode: 'default', canUseTool: approve,
        tools: [...allowed],
        ...(writing ? {
          sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false },
          hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [writeGuard(cwd)] }],
            PostToolUse: [{ matcher: 'Edit|Write', hooks: [(input) => {
              if (input.hook_event_name === 'PostToolUse') {
                const path = object(input.tool_input).file_path
                if (typeof path === 'string') run.artifacts?.([path])
              }
              return Promise.resolve({})
            }] }] },
        } : {}),
      },
    })
    const assistant: string[] = []
    let committedLength = 0
    let pending = ''
    let nativeId: string | undefined
    try {
      for await (const event of session) {
        signal.throwIfAborted()
        if (event.type === 'system' && event.subtype === 'init') {
          if (!z.uuid().safeParse(event.session_id).success || (resume && event.session_id !== resume))
            throw new LocalError('sessionUnavailable')
          if (nativeId !== undefined) {
            if (nativeId !== event.session_id) throw new LocalError('sessionUnavailable')
            continue
          }
          nativeId = event.session_id
          run.opened({ source: 'claude', id: nativeId, title: run.task.title ?? '', project: cwd, updatedAt: Date.now() })
          run.controls({ shared: false, async steer(text, id) {
            if (ended || stop.requested) throw new LocalError('staleTurn')
            if (awaiting.size >= 4) throw new LocalError('busy')
            const receipt = Promise.withResolvers<void>()
            awaiting.set(id, receipt)
            queued.push(message(text, 'now', id))
            input.resolve()
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
            const expired = () => {
              const error = new LocalError('sendUnknown')
              receipt.reject(error)
              controller.abort(error)
            }
            deadline.addEventListener('abort', expired, { once: true })
            try { await receipt.promise } finally { deadline.removeEventListener('abort', expired) }
          }, async interrupt() {
            stop.requested = true
            try { await session.interrupt() } catch (error) { stop.requested = false; throw error }
          } })
        }
        if (nativeId !== undefined && event.session_id !== nativeId) continue
        if (event.type === 'user' && 'isReplay' in event) awaiting.get(event.uuid)?.resolve()
        if (event.type === 'stream_event' && event.event.type === 'content_block_delta' && event.event.delta.type === 'text_delta') {
          pending = (pending + event.event.delta.text).slice(0, MAX_REPLY - committedLength)
          run.update([...assistant, pending].join('\n\n').slice(0, MAX_REPLY))
        }
        if (event.type === 'assistant' && assistant.length < 40 && committedLength < MAX_REPLY) {
          const text = externalText(event.message.content).slice(0, MAX_REPLY - committedLength)
          if (text) {
            assistant.push(text)
            committedLength += text.length
            pending = ''
            run.update(assistant.join('\n\n').slice(0, MAX_REPLY))
          }
        }
        if (event.type === 'result') {
          if (!nativeId) throw new LocalError('nativeUnavailable')
          const consumed = event.user_message_uuids ?? (event.user_message_uuid ? [event.user_message_uuid] : [])
          for (const id of consumed) {
            awaiting.get(id)?.resolve()
            awaiting.delete(id)
          }
          if (event.subtype === 'success' && !assistant.length) run.update(event.result.slice(0, MAX_REPLY))
          if (stop.requested) return 'stopped'
          if (awaiting.size > 0 || (event.queued_turn_count ?? 0) > 0) continue
          return event.subtype === 'success' && !event.is_error ? 'completed' : 'failed'
        }
      }
      throw new LocalError('sendUnknown')
    } finally {
      ended = true
      input.resolve()
      for (const receipt of awaiting.values()) receipt.reject(new LocalError('sendUnknown'))
      controller.abort()
      session.close()
    }
  }
}
