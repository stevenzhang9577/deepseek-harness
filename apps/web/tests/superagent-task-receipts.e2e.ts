/** Replay a supervisor reading a nonempty task list without contacting a native provider. */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { fixtureUserPrompts, launchWebScaffold, readPersistedEvents, webSnapshotMode } from './scaffold.ts'

const replayFixture = fileURLToPath(new URL('../../../snapshots/web/superagent-task-receipts/session.v4.jsonl', import.meta.url))
const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const id = '2189b97a-1f2a-4452-953b-525115e72954'

it.skipIf(webSnapshotMode() === 'record' || process.platform === 'win32')('logs an observed task failure without a session or reply', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'superagent-read-tasks-')))
  const state = join(directory, 'state')
  const overlay = join(directory, 'overlay.yml')
  try {
    await mkdir(state)
    await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(state)}\n    analysisCodexCli: ${JSON.stringify(join(directory, 'absent-codex'))}\n`)
    const scaffold = await launchWebScaffold({ replayFixture, extraOverlayPath: overlay,
      profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] } })
    try {
      const headers = { 'Content-Type': 'application/json', 'x-orchestrator-request': '1' }
      const post = (path: string, payload: object) => scaffold.hostFetch(`/orchestrator/api/local/${path}`, {
        method: 'POST', headers, body: JSON.stringify(payload),
      })
      const target = { kind: 'new', source: 'codex', cwd: state, access: 'read-only' }
      expect((await post('tasks', { id, target, prompt: 'Read the project.' })).ok).toBe(true)
      await expect.poll(async () => {
        const view: unknown = await (await scaffold.hostFetch('/orchestrator/api/local', { headers })).json()
        return view
      }).toMatchObject({ tasks: [{ id, status: 'failed' }] })
      const [text] = fixtureUserPrompts(await readFile(replayFixture, 'utf8'))
      const settled = scaffold.whenTurnSettled()
      expect((await post('message', { id: randomUUID(), text })).ok).toBe(true)
      const events = await readPersistedEvents(scaffold, await settled)
      const result = events.find(event => event.type === 'tool/result')
      expect(result?.data.message).toMatchObject({ isError: false, content: [{ type: 'text', text: JSON.stringify([
        { id, target, cwd: state, status: 'failed', failure: 'nativeUnavailable' },
      ]) }] })
    } finally { await scaffold.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
