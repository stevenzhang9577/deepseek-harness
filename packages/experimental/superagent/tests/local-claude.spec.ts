/** Exercise the SDK handoff without running a model or opening an existing Claude project. */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ClaudeTurns } from '../src/local/claude.ts'
import { claudeSource } from '../src/analysis/claude.ts'
import type { NativeRun } from '../src/local/native.ts'
import { reference, testMachine } from './fixtures/deployment.ts'

const sdk = vi.hoisted(() => ({
  listSessions: vi.fn(),
  getSessionInfo: vi.fn(),
  getSessionMessages: vi.fn(),
  query: vi.fn<(input: { prompt: AsyncIterable<SDKUserMessage, undefined>; options: Options }) =>
    AsyncIterable<Partial<SDKMessage>> & { close(): void }>(),
}))
vi.mock('@anthropic-ai/claude-agent-sdk', () => sdk)

const original = 'ed6f1043-39da-46b5-a586-29df5fd26704'
const requestId = 'c17d7a76-d59f-4025-abd9-14a1c5ac0076'
const secondId = '964b23c7-1c8d-4d29-b3f1-ff800e8ed40e'

function fixture(listings: readonly (readonly object[])[] = [[]], stopExitCode = 0,
  machine: Partial<ConstructorParameters<typeof ClaudeTurns>[1]> = {}) {
  const remaining = [...listings]
  const runtime = {
    spawn: vi.fn<SubprocessRuntime['spawn']>(({ argv }) => {
      const stopping = argv[1] === 'stop'
      return {
        stdin: undefined, stderr: undefined, control: undefined, collected: {},
        stdout: Readable.from([Buffer.from(stopping ? '' : JSON.stringify(remaining.shift() ?? []))]),
        done: Promise.resolve({ exitCode: stopping ? stopExitCode : 0, signal: null }),
        waitForExit: async () => true, terminate() {},
      }
    }),
  }
  const opened = vi.fn<NativeRun['opened']>()
  const update = vi.fn<NativeRun['update']>()
  const controls = Promise.withResolvers<Parameters<NativeRun['controls']>[0]>()
  const submitted = vi.fn()
  const run: NativeRun = {
    task: { id: requestId, createdAt: 0, target: { kind: 'resume', source: 'claude', id: original, access: 'read-only' },
      cwd: process.cwd(), supervisor: false, status: 'running', prompt: 'Finish the review.' },
    handoff: 'closed', signal: new AbortController().signal,
    opened, update, controls: controls.resolve, submitted, approve: vi.fn(async () => false),
  }
  return { adapter: new ClaudeTurns(runtime, testMachine({ localClaudeCli: process.execPath, ...machine })),
    runtime, run, controls, opened, update, submitted }
}

beforeEach(() => { sdk.query.mockReset() })

it('resolves pinned Claude projects outside the recent directory without reading their messages or resurrecting deleted sessions', async () => {
  const saved = { sessionId: original, cwd: '/saved', summary: 'Saved', lastModified: 3 }
  const recent = Array.from({ length: 251 }, () => ({ ...saved, sessionId: randomUUID() }))
  sdk.listSessions.mockResolvedValue(recent)
  sdk.getSessionInfo.mockImplementation(async id => id === original ? saved : undefined)
  const source = claudeSource()
  const signal = new AbortController().signal
  const catalog = await source.list(signal, [recent[0]!.sessionId, original, secondId])
  expect(catalog.sessions).toHaveLength(251)
  expect(catalog.sessions.at(-1)).toMatchObject({ id: original, project: '/saved' })
  expect(sdk.getSessionInfo.mock.calls).toEqual([[original], [secondId]])
  expect((await source.list(signal)).sessions).toHaveLength(250)
  await expect(source.session(original, signal)).resolves.toEqual(catalog.sessions.at(-1))
  await expect(source.session(secondId, signal)).rejects.toThrow()
  expect(sdk.getSessionMessages).not.toHaveBeenCalled()
})

async function isolatedClaudeConfig() {
  const home = await mkdtemp(join(tmpdir(), 'superagent-claude-'))
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }) })
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
  const directory = join(home, '.claude')
  await mkdir(directory)
  return { home, config: join(directory, 'settings.json') }
}

function completeClaudeTurn() {
  sdk.query.mockImplementation(() => Object.assign(
    (async function* (): AsyncGenerator<Partial<SDKMessage>> {
      yield { type: 'system', subtype: 'init', session_id: original }
      yield { type: 'result', subtype: 'success', session_id: original, result: 'Checked.' }
    })(), { close() {} },
  ))
}

it('uses the configured Claude model without reading user settings by default', async () => {
  const { config } = await isolatedClaudeConfig()
  await writeFile(config, '{malformed')
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-test-token')
  const { adapter, run } = fixture(undefined, undefined, { localClaudeModel: reference('auto/glm-5.3') })
  completeClaudeTurn()
  await expect(adapter.run(run)).resolves.toBe('completed')
  const options = sdk.query.mock.lastCall?.[0].options
  expect(options).toMatchObject({ model: 'auto/glm-5.3', settingSources: [], strictMcpConfig: true, mcpServers: {} })
  expect(options?.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
})

it('opt-in forwards only the Claude user connection to the isolated child', async () => {
  const { home, config } = await isolatedClaudeConfig()
  const overridden = join(home, 'custom')
  const authToken = randomUUID()
  const apiKey = randomUUID()
  await mkdir(overridden)
  vi.stubEnv('CLAUDE_CONFIG_DIR', overridden)
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://ambient.invalid')
  vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'ambient-test-header')
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-test-token')
  vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-test-key')
  vi.stubEnv('DSH_PROFILE', 'ambient-test-profile')
  await writeFile(config, '{malformed')
  await writeFile(join(overridden, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: authToken, ANTHROPIC_API_KEY: apiKey,
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'unapproved-model', PATH: '/ignored', arbitrary: { nested: true } },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'false' }] }] }, model: 'ignored-model',
  }))
  const connection = reference(false)
  const model = reference<string | undefined>('auto/glm-5.3')
  const { adapter, run } = fixture(undefined, undefined, { localClaudeUseUserConnection: connection, localClaudeModel: model })
  completeClaudeTurn()
  connection.set(true)
  await expect(adapter.run(run)).resolves.toBe('completed')
  const options = sdk.query.mock.lastCall?.[0].options
  expect(options).toMatchObject({ model: 'auto/glm-5.3', settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: ['Read', 'Grep', 'Glob'] })
  expect(options).not.toHaveProperty('hooks')
  expect(options?.env).toMatchObject({ CLAUDE_CONFIG_DIR: overridden, ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
    ANTHROPIC_AUTH_TOKEN: authToken, ANTHROPIC_API_KEY: apiKey, PATH: process.env.PATH })
  for (const key of ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_CUSTOM_HEADERS', 'arbitrary', 'DEEPSEEK_API_KEY', 'DSH_PROFILE']) {
    expect(options?.env).not.toHaveProperty(key)
  }
  expect(process.env.ANTHROPIC_BASE_URL).toBe('https://ambient.invalid')
  expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('ambient-test-token')
  connection.set(false)
  model.set(undefined)
  await expect(adapter.run(run)).resolves.toBe('completed')
  expect(sdk.query.mock.lastCall?.[0].options).not.toHaveProperty('model')
  expect(sdk.query.mock.lastCall?.[0].options.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
})

it('reports an unreadable or invalid opt-in connection before any Claude handoff', async () => {
  const { config } = await isolatedClaudeConfig()
  const { adapter, runtime, run } = fixture(undefined, undefined, { localClaudeUseUserConnection: reference(true) })
  for (const contents of [undefined, '{fixture-secret', '{}', '{"env":{"ANTHROPIC_AUTH_TOKEN":" "}}',
    '{"env":{"ANTHROPIC_BASE_URL":"file:///tmp/x","ANTHROPIC_AUTH_TOKEN":"fixture-secret"}}']) {
    if (contents !== undefined) await writeFile(config, contents)
    await expect(adapter.run(run)).rejects.toMatchObject({ reason: 'claudeConnection', message: 'claudeConnection', cause: undefined })
  }
  expect(runtime.spawn).not.toHaveBeenCalled()
  expect(sdk.query).not.toHaveBeenCalled()
})

const backgroundProcess = { kind: 'background', id: 'ed6f1043', sessionId: original, cwd: process.cwd(), pid: 3481, startedAt: 1000 }
const selectedProcess = { shortId: backgroundProcess.id, pid: backgroundProcess.pid, startedAt: backgroundProcess.startedAt }
const history = [{ source: 'claude' as const, id: original, title: 'Saved conversation', updatedAt: 9999, project: process.cwd() }]

it('distinguishes a live Claude process from saved history and ambiguous terminal targets', async () => {
  for (const listing of [[], [backgroundProcess], [{ ...backgroundProcess, kind: 'interactive' }],
    [{ ...backgroundProcess, cwd: '/' }], [backgroundProcess, { ...backgroundProcess, sessionId: secondId }]]) {
    const { adapter, run } = fixture([listing])
    const row = (await adapter.boardSessions(history, run.signal)).find(row => row.id === original)
    expect(row?.state).toBe(listing.length ? 'running' : 'recent')
    expect(row?.terminal).toEqual(listing.length === 1 && listing[0] === backgroundProcess && process.platform === 'darwin' ? selectedProcess : undefined)
  }
  const { adapter, run } = fixture([[backgroundProcess]])
  expect(await adapter.boardSessions([], run.signal)).toMatchObject([{ id: original, state: 'running', project: process.cwd() }])
})

it('does not classify saved Claude history as idle when the running process list fails', async () => {
  const { adapter, run, runtime } = fixture()
  runtime.spawn.mockImplementationOnce(() => { throw new Error('Claude is offline') })
  await expect(adapter.boardSessions(history, run.signal)).rejects.toMatchObject({ reason: 'nativeUnavailable' })
})

it.skipIf(process.platform !== 'darwin')('opens Terminal for the same Claude background process without stopping it or resuming through the SDK', async () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/private/tmp/Claude fixture')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const { adapter, run, runtime } = fixture([[backgroundProcess]])
  await adapter.attach(original, process.cwd(), selectedProcess, run.signal)
  const commands = runtime.spawn.mock.calls.map(([spec]) => spec.argv)
  expect(commands).toEqual([[process.execPath, 'agents', '--json'], ['/usr/bin/osascript', '-e', expect.stringContaining('quoted form of (contents of arg)'),
    String(backgroundProcess.pid), process.cwd(), 'CLAUDE_CONFIG_DIR=/private/tmp/Claude fixture', process.execPath, 'attach', backgroundProcess.id]])
  expect(sdk.query).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'darwin')('refuses a vanished, replaced, ambiguous or moved Claude process at attach time', async () => {
  for (const listing of [[], [{ ...backgroundProcess, pid: 3482 }], [{ ...backgroundProcess, startedAt: 1001 }],
    [{ ...backgroundProcess, id: 'abcdef89' }], [{ ...backgroundProcess, kind: 'interactive' }],
    [{ ...backgroundProcess, cwd: '/' }], [backgroundProcess, backgroundProcess]]) {
    const { adapter, run, runtime } = fixture([listing])
    await expect(adapter.attach(original, process.cwd(), selectedProcess, run.signal)).rejects.toMatchObject({ reason: 'terminalUnavailable' })
    expect(runtime.spawn.mock.calls.map(([spec]) => spec.argv)).toEqual([[process.execPath, 'agents', '--json']])
  }
  expect(sdk.query).not.toHaveBeenCalled()
})

it('refuses to launch a second writer while the original Claude session is running', async () => {
  const { adapter, runtime, run } = fixture([[{ sessionId: original }]])
  await expect(adapter.run(run)).rejects.toMatchObject({ reason: 'handoffRequired' })
  expect(runtime.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ argv: [process.execPath, 'agents', '--json'] }))
  expect(sdk.query).not.toHaveBeenCalled()
})

it('stops the selected Claude background session and verifies release before starting a new turn with the original ID', async () => {
  const background = { kind: 'background', id: 'ed6f1043', sessionId: original, cwd: process.cwd() }
  const { adapter, runtime, run, opened } = fixture([[background, { kind: 'interactive' }], []])
  sdk.query.mockImplementation(({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => Object.assign(
    (async function* (): AsyncGenerator<Partial<SDKMessage>> {
      for await (const input of prompt) {
        expect(input.uuid).toBe(requestId)
        yield { type: 'system', subtype: 'init', session_id: original }
        yield { type: 'result', subtype: 'success', session_id: original, result: 'Checked.' }
        break
      }
    })(), { close() {} },
  ))
  await expect(adapter.run({ ...run, handoff: 'claude-background' })).resolves.toBe('completed')
  expect(runtime.spawn.mock.calls.map(([spec]) => spec.argv.slice(1))).toEqual([
    ['agents', '--json'], ['stop', background.id], ['agents', '--json'],
  ])
  expect(sdk.query).toHaveBeenCalledTimes(1)
  expect(sdk.query.mock.lastCall?.[0]).toMatchObject({ options: { resume: original } })
  expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: original }))
})

it('leaves an active foreground Claude session under its original client', async () => {
  const { adapter, runtime, run } = fixture([[{ kind: 'interactive', sessionId: original, cwd: process.cwd() }]])
  await expect(adapter.run({ ...run, handoff: 'claude-background' })).rejects.toMatchObject({ reason: 'handoffRequired' })
  expect(runtime.spawn.mock.calls.map(([spec]) => spec.argv.slice(1))).toEqual([['agents', '--json']])
  expect(sdk.query).not.toHaveBeenCalled()
})

it('does not resume Claude when the background stop command fails', async () => {
  const { adapter, run } = fixture([[{ kind: 'background', id: 'ed6f1043', sessionId: original, cwd: process.cwd() }]], 1)
  await expect(adapter.run({ ...run, handoff: 'claude-background' })).rejects.toMatchObject({ reason: 'handoffUnconfirmed' })
  expect(sdk.query).not.toHaveBeenCalled()
})

it('resumes the exact session and records a follow-up only after the native acknowledgement', async () => {
  const { adapter, run, controls, opened, update, submitted } = fixture([[{ kind: 'interactive' }]])
  const nativeInput = Promise.withResolvers<SDKUserMessage>()
  const emitReceipt = Promise.withResolvers<undefined>()
  const close = vi.fn()
  sdk.query.mockImplementation(({ prompt }: { prompt: AsyncIterable<SDKUserMessage, undefined> }) => Object.assign(
    (async function* (): AsyncGenerator<Partial<SDKMessage>> {
      const messages: AsyncIterator<SDKUserMessage, undefined> = prompt[Symbol.asyncIterator]()
      try {
        expect((await messages.next()).value).toMatchObject({ uuid: requestId, message: { content: 'Finish the review.' } })
        yield { type: 'system', subtype: 'init', session_id: original }
        const next = await messages.next()
        if (next.done) throw new Error('Missing native input')
        nativeInput.resolve(next.value)
        yield { type: 'result', subtype: 'error_during_execution', session_id: original,
          queued_turn_count: 0, user_message_uuids: [requestId] }
        await emitReceipt.promise
        yield { type: 'system', subtype: 'init', session_id: original }
        yield { type: 'user', uuid: secondId, session_id: original, isReplay: true }
        yield { type: 'result', subtype: 'success', session_id: original, result: 'Checked.', user_message_uuids: [requestId, secondId] }
      } finally {
        await messages.return?.()
      }
    })(), { close, interrupt: vi.fn(async () => {}) },
  ))
  const work = adapter.run(run)
  try {
    const direct = await controls.promise
    const acknowledged = vi.fn()
    const delivery = direct.steer!('Include the evidence.', secondId).then(acknowledged)
    try {
      expect(await nativeInput.promise).toMatchObject({ uuid: secondId, message: { content: 'Include the evidence.' } })
      expect(acknowledged).not.toHaveBeenCalled()
    } finally {
      emitReceipt.resolve(undefined)
    }
    await delivery
    await expect(work).resolves.toBe('completed')
    expect(sdk.query).toHaveBeenCalledTimes(1)
    expect(sdk.query.mock.lastCall?.[0]).toMatchObject({
      options: { resume: original, tools: ['Read', 'Grep', 'Glob'], persistSession: true },
    })
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: original, source: 'claude' }))
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenLastCalledWith('Checked.')
    expect(close).toHaveBeenCalledTimes(1)
  } finally {
    emitReceipt.resolve(undefined)
    await Promise.allSettled([work])
  }
})
