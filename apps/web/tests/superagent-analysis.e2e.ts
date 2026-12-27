/** Local Superagent analysis through the shipped UI, read-only readers, and a keyless model response. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { compareOrRefreshGolden, launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const mode = webSnapshotMode()
const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const fixture = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const expected = fileURLToPath(new URL('./expected/superagent-workbench/analysis.expected.md', import.meta.url))
const codexId = '31415926-5358-4359-8979-323846264338'
const claudeId = '27182818-2845-4904-8235-360287471352'
const claudeMessage = 'Claude Code observed a missing configuration.'
const codexMessage = 'Codex checked the same configuration.'
const transferResult = 'Reviewed the configuration and delivered findings.md.'

it.skipIf(mode === 'record' || process.platform === 'win32')('reviews three local histories and reopens saved evidence without GitHub setup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-superagent-history-'))
  const claudeHome = join(directory, 'claude')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  try {
    const overlay = join(directory, 'superagent.overlay.yml')
    const codex = join(directory, 'fixture-codex.mjs')
    await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(join(directory, 'state'))}\n    analysisCodexCli: ${JSON.stringify(codex)}\n    localAgyCli: ${JSON.stringify(join(directory, 'absent-agy'))}\n`)
    await writeFile(codex, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const thread = { id: ${JSON.stringify(codexId)}, name: 'Codex analysis fixture', preview: '', cwd: '/fixture/project', updatedAt: 100, status: { type: 'idle' } };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (!id && id !== 0) continue;
  const result = {
    initialize: {},
    'thread/list': { data: params?.archived ? [] : [thread], nextCursor: null },
    'thread/start': { thread: { ...thread, id: 'd5d9f262-7e95-44d6-8d93-5fbbcd27ef7e', name: 'Handoff receiver', cwd: params?.cwd } },
    'turn/start': { turn: { id: 'handoff-turn', status: 'completed', items: [
      { id: 'answer', type: 'agentMessage', text: ${JSON.stringify(transferResult)} },
      { id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'findings.md' }] }] } },
    'thread/read': { thread },
    'thread/turns/list': { data: [{ id: 'turn-a', status: 'completed', items: [
      { id: 'message-a', type: 'agentMessage', text: ${JSON.stringify(codexMessage)} },
    ] }], nextCursor: null },
  }[method];
  if (method === 'turn/start') writeFileSync(${JSON.stringify(join(directory, 'handoff.json'))}, JSON.stringify(params));
  if (result === undefined) throw Error('Unexpected operation');
  process.stdout.write(JSON.stringify({ id, result }) + '\\n');
}
`, { mode: 0o700 })
    const scaffold = await launchWebScaffold({
      extraOverlayPath: overlay,
      profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] },
    })
    try {
      const sessionId = await seedSession(scaffold, await readFile(fixture, 'utf8'), 'superagent-analysis-fixture')
      const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd, 'Analysis fixture')
      await workspace.attachSession(sessionId)
      const project = join(claudeHome, 'projects', scaffold.workspaceCwd.replace(/[^a-z0-9-]/giu, '-'))
      await mkdir(project, { recursive: true })
      await writeFile(join(project, `${claudeId}.jsonl`), `${JSON.stringify({
        type: 'user', uuid: 'ca9ebaa2-b919-49e4-bee2-b1354b27d60e', parentUuid: null, isSidechain: false,
        sessionId: claudeId, timestamp: new Date().toISOString(), cwd: scaffold.workspaceCwd, version: '2.1.0',
        message: { role: 'user', content: claudeMessage },
      })}\n`)
      const calls: GenerateOptions[] = []
      const disposers = scaffold.ctx.on('llm/stream', (request, next) => request.system?.startsWith('Analyze the recorded evidence')
        ? fixtureReview(request, calls) : next())
      const browser = await chromium.launch()
      try {
        const page = await newEnglishPage(browser)
        page.setDefaultTimeout(10_000)
        await page.goto(scaffold.authenticatedUrl)
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        await page.getByRole('button', { name: 'Session analysis', exact: true }).click()
        const localSessions = page.getByRole('region', { name: 'Local sessions' })
        await localSessions.getByRole('button', { name: /^Read “/u }).first().click()
        const reading = page.getByRole('dialog')
        await reading.getByText(/Use the read tool twice in one assistant message/).waitFor()
        await reading.getByRole('button', { name: 'Open original DSH session' }).click()
        await page.locator(`[data-conversation-session="${sessionId}"]`).waitFor()
        await page.getByRole('button', { name: 'More actions', exact: true }).click()
        await page.getByRole('menuitem', { name: 'Analyze with Superagent' }).click()
        await page.getByText('1 sessions selected', { exact: true }).waitFor()
        await page.getByRole('tab', { name: 'Codex', exact: true }).click()
        await localSessions.getByRole('searchbox').fill('ＣＯＤＥＸ fixture project')
        await page.getByRole('checkbox', { name: 'Select “Codex analysis fixture”' }).check()
        await page.getByRole('tab', { name: 'Claude Code', exact: true }).click()
        expect(await localSessions.getByRole('searchbox').inputValue()).toBe('')
        await page.getByRole('checkbox', { name: `Select “${claudeMessage}”` }).check()
        await page.getByRole('textbox', { name: 'What do you want to understand?' }).fill('Did all three histories contain usable evidence?')
        await page.getByRole('button', { name: 'Preview model input' }).click()
        const preview = page.getByRole('dialog', { name: 'Preview model input' })
        await preview.getByText(/Confirm to send these excerpts and your question/).waitFor()
        expect(calls).toHaveLength(0)
        const ownerHeaders = { 'x-orchestrator-request': '1' }
        const pending = await scaffold.hostFetch('/orchestrator/api/analysis/reports', { headers: ownerHeaders })
        expect(await pending.json()).toEqual([])
        await preview.getByRole('button', { name: 'Confirm and analyze' }).click()
        const report = page.getByRole('region', { name: 'Analysis report' })
        await report.getByRole('heading', { name: 'Verified progress' }).waitFor()
        expect(calls).toHaveLength(1)
        expect(JSON.stringify(calls[0]?.messages)).toContain(claudeMessage)
        expect(JSON.stringify(calls[0]?.messages)).toContain(codexMessage)
        await compareOrRefreshGolden(expected, await report.ariaSnapshot(), mode)
        await report.getByRole('button', { name: 'Evidence E1', exact: true }).first().click()
        const proof = page.getByRole('dialog', { name: 'Evidence E1' })
        await proof.getByText(/Use the read tool twice in one assistant message/).waitFor()
        await page.keyboard.press('Escape')
        await expect.poll(() => proof.count()).toBe(0)
        await page.reload()
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        await page.getByRole('button', { name: 'Session analysis', exact: true }).click()
        await page.getByRole('button', { name: /Use the read tool twice.*Codex analysis fixture/ }).click()
        await report.getByRole('heading', { name: 'Verified progress' }).waitFor()
        await page.setViewportSize({ width: 390, height: 844 })
        const grid = page.locator('.dt-analysis-grid')
        const bounds = () => grid.evaluate(element => ({
          columns: getComputedStyle(element).gridTemplateColumns.split(' ').length,
          overflows: element.scrollWidth > element.clientWidth + 1,
        }))
        for (const colorScheme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme })
          await expect.poll(bounds).toEqual({ columns: 1, overflows: false })
        }
        await report.getByRole('button', { name: 'Use in a new session draft' }).click()
        const composer = page.locator('[data-composer-input][contenteditable="true"]')
        await expect.poll(() => composer.first().textContent()).toContain('Review this suggestion from the session analysis')
        expect(calls).toHaveLength(1)
        await page.setViewportSize({ width: 1280, height: 900 })
        await page.reload()
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        const destinations = page.getByRole('navigation', { name: 'dsh-superagent pages', exact: true })
        await destinations.waitFor()
        expect(await destinations.getByRole('button').allTextContents()).toEqual(['Workbench', 'Local chat', 'Session analysis', 'Repository automation'])
        expect(await destinations.getByRole('button', { name: 'Workbench' }).getAttribute('aria-current')).toBe('page')
        const removed = await scaffold.hostFetch('/orchestrator/api/analysis/inventory', { headers: ownerHeaders })
        expect(removed.ok).toBe(false)
        await page.getByRole('button', { name: 'Local chat', exact: true }).click()
        await page.getByRole('button', { name: 'Session analysis', exact: true }).click()
        await page.getByRole('tab', { name: 'Claude Code', exact: true }).click()
        await page.getByRole('button', { name: `Read “${claudeMessage}”` }).click()
        await page.getByRole('button', { name: 'Hand off to another agent' }).click()
        const handoff = page.getByRole('dialog', { name: 'Hand off to another agent' })
        expect(await handoff.getByRole('combobox', { name: 'Agent', exact: true }).inputValue()).toBe('codex')
        expect(await handoff.getByLabel('Project permissions').inputValue()).toBe('read')
        const notes = handoff.getByRole('textbox', { name: 'Handoff notes (editable)' })
        expect(await notes.inputValue()).toContain(claudeMessage)
        await notes.fill('Review the configuration. Only send this approved handoff.')
        await handoff.getByRole('button', { name: 'Send task' }).click()
        await page.getByRole('button', { name: 'Local chat', exact: true }).click()
        const tasks = page.getByRole('region', { name: 'Local tasks' })
        await tasks.getByText(transferResult, { exact: true }).waitFor()
        await tasks.getByText('findings.md', { exact: true }).waitFor()
        expect(JSON.parse(await readFile(join(directory, 'handoff.json'), 'utf8'))).toMatchObject({ sandboxPolicy: { type: 'readOnly' },
          input: [{ type: 'text', text: 'Review the configuration. Only send this approved handoff.' }] })
        await tasks.getByRole('button', { name: 'Return result to original session' }).click()
        const back = page.getByRole('dialog', { name: 'Return result to original session' })
        expect(await back.getByRole('combobox', { name: 'Agent', exact: true }).inputValue()).toBe('claude')
        expect(await back.getByRole('combobox', { name: 'Agent', exact: true }).isDisabled()).toBe(true)
        await back.getByText(claudeId, { exact: false }).waitFor()
        expect(await back.getByRole('textbox', { name: 'Task instructions' }).inputValue()).toContain(transferResult)
        expect(await back.getByRole('textbox', { name: 'Task instructions' }).inputValue()).toContain('\nfindings.md')
        expect(await back.getByRole('button', { name: 'Send task' }).isDisabled()).toBe(true)
        expect(calls).toHaveLength(1)
      } finally {
        disposers()
        await browser.close()
      }
    } finally {
      await scaffold.close()
    }
  } finally {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})

async function* fixtureReview(request: GenerateOptions, calls: GenerateOptions[]): AsyncGenerator<StreamChunk> {
  calls.push(request)
  yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({
    findings: [{ kind: 'verified', text: 'The DSH prompt describes a two-file check.', tentative: false, evidence: ['E1'] }],
    nextStep: { text: 'Review the two file results before accepting the outcome.', evidence: ['E1'] },
  }) } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
