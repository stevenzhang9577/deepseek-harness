/** Exercise Antigravity over the Web host's native ACP subprocess and owner endpoints. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'

const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))

it.skipIf(webSnapshotMode() === 'record' || process.platform === 'win32')('reviews, resumes and cancels Antigravity turns and retains uncertain deliveries', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'superagent-acp-')))
  onTestFinished(() => rm(project, { recursive: true, force: true }))
  const cli = join(project, 'agy.mjs'), overlay = join(project, 'overlay.yml'), operations = join(project, 'operations.jsonl')
  await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(join(project, 'state'))}\n    localAgyCli: ${JSON.stringify(cli)}\n`)
  await writeFile(cli, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
if (process.argv.slice(2).join(' ') !== 'acp --sandbox') throw Error('Unexpected ACP invocation');
const cwd = ${JSON.stringify(project)}, catalog = cwd + '/catalog.jsonl';
const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const rows = () => existsSync(catalog) ? readFileSync(catalog, 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : [];
const update = (sessionId, sessionUpdate, text) => write({ method: 'session/update', params: { sessionId, update: {
  sessionUpdate, content: { type: 'text', text } } } });
let sessionId, promptId;
const foreign = randomUUID();
function permission(id, sessionId) {
  write({ id, method: 'session/request_permission', params: { sessionId, toolCall: { title: id, rawInput: { path: 'notes.md' } },
    options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }] } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => write({ id, result });
  if (!method) {
    if (id === 'foreign' && result.outcome.outcome === 'cancelled') permission('Read notes', sessionId);
    else if (id === 'Read notes' && result.outcome.optionId === 'once') permission('Edit notes', sessionId);
    else if (id === 'Edit notes' && result.outcome.outcome === 'cancelled') {
      update(foreign, 'agent_message_chunk', 'Other session');
      update(sessionId, 'agent_message_chunk', 'Reviewed notes.');
      write({ id: promptId, result: { stopReason: 'end_turn' } });
    } else throw Error('Unexpected approval answer');
    continue;
  }
  appendFileSync(${JSON.stringify(operations)}, JSON.stringify({ method, params }) + '\\n');
  switch (method) {
    case 'initialize': reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } }); break;
    case 'session/new':
      if (params.cwd !== cwd) throw Error('Wrong project');
      sessionId = randomUUID();
      appendFileSync(catalog, JSON.stringify({ sessionId, cwd, title: 'ACP notes', updatedAt: new Date().toISOString() }) + '\\n');
      reply({ sessionId }); break;
    case 'session/list': reply(params.cursor === 'remaining' ? { sessions: rows() } : { sessions: [], nextCursor: 'remaining' }); break;
    case 'session/load':
    case 'session/resume':
      if (params.cwd !== cwd || !rows().some(row => row.sessionId === params.sessionId)) throw Error('Unrecognized session');
      sessionId = params.sessionId;
      if (method === 'session/load') {
        update(foreign, 'user_message_chunk', 'Ignored');
        update(sessionId, 'user_message_chunk', 'Review notes');
        update(sessionId, 'agent_message_chunk', 'Reviewed notes.');
      }
      reply({}); break;
    case 'session/prompt':
      if (params.sessionId !== sessionId) throw Error('Wrong prompt recipient');
      promptId = id;
      switch (params.prompt[0].text) {
        case 'review': permission('foreign', foreign); break;
        case 'hold': break;
        case 'login': write({ id, error: { code: -32000, message: 'Authentication required' } }); break;
        case 'disconnect': process.exit(1);
        default: throw Error('Unexpected prompt');
      }
      break;
    case 'session/cancel':
      if (params.sessionId !== sessionId) throw Error('Wrong cancellation');
      write({ id: promptId, result: { stopReason: 'cancelled' } }); break;
    default: throw Error('Unexpected method ' + method);
  }
}
`, { mode: 0o700 })
  const scaffold = await launchWebScaffold({
    extraOverlayPath: overlay, profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
  const api = (path: string, body?: object) => scaffold.hostFetch(`/orchestrator/api/${path}`, {
    headers, ...(body && { method: 'POST', body: JSON.stringify(body) }),
  })
  const post = async (path: string, body: object): Promise<unknown> => {
    const response = await api(path, body)
    expect(response.status).toBe(200)
    return response.json()
  }
  const task = z.object({ id: z.string().min(1) })
  const board = z.object({
    approvals: z.array(z.object({ id: z.string(), taskId: z.string(), action: z.string(), detail: z.string().optional() })),
    tasks: z.array(z.looseObject({ session: task.optional() })),
    controls: z.array(z.unknown()),
  })
  const view = async (id: string) => board.parse(await (await api(`local/board/tasks/${id}`)).json())
  const target = { kind: 'new', source: 'agy', access: 'agy-native', cwd: project }
  const start = async (prompt: string) => task.parse(await post('local/tasks', { id: randomUUID(), target, prompt }))
  const first = await start('review')
  for (const [action, accepted] of [['Read notes', true], ['Edit notes', false]] as const) {
    await expect.poll(async () => (await view(first.id)).approvals).toMatchObject([{ taskId: first.id, action }])
    const [approval] = (await view(first.id)).approvals
    expect.assert(approval)
    expect(approval.detail).toContain('notes.md')
    await post(`local/approvals/${approval.id}`, { accepted })
  }
  await expect.poll(async () => (await view(first.id)).tasks).toMatchObject([{ status: 'completed', response: 'Reviewed notes.' }])
  const native = task.parse((await view(first.id)).tasks[0]?.session).id
  expect(await (await api('analysis/catalog?source=agy')).json()).toMatchObject({ sessions: [{ id: native, source: 'agy', project }] })
  expect(await (await api(`analysis/session?source=agy&id=${native}`)).json()).toMatchObject({ entries: [
    { kind: 'user', text: 'Review notes' }, { kind: 'assistant', text: 'Reviewed notes.' },
  ] })
  const resume = { id: randomUUID(), target: { kind: 'resume', source: 'agy', id: native, access: 'agy-native' }, prompt: 'hold' }
  expect((await api('local/tasks', resume)).ok).toBe(false)
  await post('local/tasks', { ...resume, handoff: 'closed' })
  await expect.poll(() => readFile(operations, 'utf8')).toContain('"text":"hold"')
  await expect.poll(async () => (await view(resume.id)).controls).toMatchObject([{ canStop: true, canSteer: false }])
  await post(`local/tasks/${resume.id}/stop`, {})
  await expect.poll(async () => (await view(resume.id)).tasks).toMatchObject([{ status: 'stopped', session: { id: native } }])
  for (const [prompt, status, failure] of [['login', 'failed', 'agyLogin'], ['disconnect', 'unknown', 'sendUnknown']] as const) {
    const task = await start(prompt)
    await expect.poll(async () => (await view(task.id)).tasks).toMatchObject([{ status, failure }])
  }
  const frames = (await readFile(operations, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { method: string; params: object })
  expect(frames.filter(frame => frame.method === 'session/resume')).toEqual([
    { method: 'session/resume', params: { cwd: project, mcpServers: [], sessionId: native } },
  ])
  expect(frames.filter(frame => frame.method === 'session/prompt')).toHaveLength(4)
})
