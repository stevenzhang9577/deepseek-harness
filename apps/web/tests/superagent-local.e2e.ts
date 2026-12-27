/** Drives the owner workbench through the real Web composition with local provider fixtures. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { fixtureUserPrompts, launchWebScaffold, readPersistedEvents, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const mode = webSnapshotMode()
const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const replayFixture = fileURLToPath(new URL('../../../snapshots/web/superagent-local/session.v4.jsonl', import.meta.url))
const nativeId = '91415926-5358-4359-8979-323846264338'
const separateId = '2408a5a1-ad25-4e68-8919-457ef51a96e8'
const taskText = 'Check what remains. Read the project without making edits.'
const editedText = `${taskText} Check receipts first.`
const extraText = 'Please include the exact evidence.'
const appendText = 'Attach the status receipt to the result.'
const supervisorReply = 'I prepared a draft for the original Codex session.'
const nativeReply = 'The original Codex session received your message.'

it.skipIf(mode === 'record' || process.platform === 'win32')('chats without GitHub and sends a reviewed draft and direct follow-up to the original Codex thread', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-local-'))
  const project = join(directory, 'project')
  const codex = join(directory, 'fixture-codex.mjs')
  const operations = join(directory, 'native.ndjson')
  const overlay = join(directory, 'superagent.overlay.yml')
  try {
    await mkdir(project, { recursive: true })
    await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(join(directory, 'state'))}\n    analysisCodexCli: ${JSON.stringify(codex)}\n    localAgyCli: ${JSON.stringify(join(directory, 'absent-agy'))}\n`)
    await writeFile(codex, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const id = ${JSON.stringify(nativeId)};
const thread = { id, cwd: ${JSON.stringify(project)}, name: 'Original coding session', updatedAt: 100, ephemeral: false, status: { type: 'idle' } };
const reply = payload => process.stdout.write(JSON.stringify(payload) + '\\n');
const turn = { id: 'the-active-turn', status: 'inProgress', items: [] };
let steers = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id: requestId, method, params } = JSON.parse(line);
  if (requestId === undefined) continue;
  appendFileSync(${JSON.stringify(operations)}, JSON.stringify({ method, params }) + '\\n');
  switch (method) {
    case 'initialize': reply({ id: requestId, result: {} }); break;
    case 'thread/list': reply({ id: requestId, result: { data: params.archived ? [] : [thread], nextCursor: null } }); break;
    case 'thread/read':
    case 'thread/resume':
      if (params.threadId !== id) throw Error('Wrong thread');
      reply({ id: requestId, result: { thread } });
      break;
    case 'thread/turns/list': reply({ id: requestId, result: { data: [], nextCursor: null } }); break;
    case 'thread/start': reply({ id: requestId, result: { thread: { ...thread, id: ${JSON.stringify(separateId)}, name: 'Independent thread' } } }); break;
    case 'turn/start':
      if (params.threadId === ${JSON.stringify(separateId)} && params.sandboxPolicy.type === 'readOnly') {
        reply({ id: requestId, result: { turn: { id: 'independent-turn', status: 'completed', items: [
          { id: 'separate-answer', type: 'agentMessage', text: 'Independent result.' }] } } }); break;
      }
      if (params.threadId !== id || params.sandboxPolicy.type !== 'readOnly') throw Error('Wrong turn');
      reply({ id: requestId, result: { turn } });
      break;
    case 'turn/steer':
      if (params.threadId !== id || params.expectedTurnId !== turn.id) throw Error('Wrong live turn');
      reply({ id: requestId, result: { turnId: turn.id } });
      if (++steers < 2) break;
      reply({ method: 'turn/completed', params: { threadId: id, turn: { ...turn, status: 'completed',
        items: [{ id: 'result', type: 'agentMessage', text: ${JSON.stringify(nativeReply)} }] } } });
      break;
    default: throw Error('Unexpected method ' + method);
  }
}
`, { mode: 0o700 })
    const scaffold = await launchWebScaffold({ replayFixture, extraOverlayPath: overlay,
      profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] } })
    try {
      const browser = await chromium.launch()
      try {
        const page = await newEnglishPage(browser)
        await page.goto(scaffold.authenticatedUrl)
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        await page.getByRole('button', { name: 'Local chat', exact: true }).click()
        const chat = page.getByRole('region', { name: 'Local chat' })
        const tasks = page.getByRole('region', { name: 'Local tasks' })
        const compose = chat.getByRole('textbox')
        await compose.fill('Unsent supervisor draft')
        await page.getByRole('button', { name: 'Workbench', exact: true }).click()
        await page.getByRole('button', { name: 'Local chat', exact: true }).click()
        expect(await compose.inputValue()).toBe('Unsent supervisor draft')
        const [chatText] = fixtureUserPrompts(await readFile(replayFixture, 'utf8'))
        if (!chatText) throw new Error('Missing the replay prompt')
        await compose.fill(chatText)
        const settled = scaffold.whenTurnSettled()
        await chat.getByRole('button', { name: 'Send', exact: true }).click()
        const sessionId = await settled
        const log = await readPersistedEvents(scaffold, sessionId)
        expect(log.findLast(event => event.type === 'turn/end')?.data.reason).toEqual({ kind: 'completed' })
        await expect.poll(() => chat.getByText(supervisorReply, { exact: true }).count()).toBe(1)
        expect((await readFile(operations, 'utf8')).includes('"method":"turn/start"')).toBe(false)
        const linked = chat.getByRole('list', { name: 'Tasks for this question' })
        await linked.getByRole('button', { name: 'View task instructions' }).click()
        const review = page.getByRole('dialog', { name: 'View task instructions' })
        const sendTask = review.getByRole('button', { name: 'Send task' })
        await expect.poll(() => sendTask.isDisabled()).toBe(true)
        await review.getByRole('textbox', { name: 'Task instructions' }).fill(editedText)
        await review.getByRole('combobox', { name: /Session handoff/ }).selectOption('closed')
        await sendTask.click()
        const supervisor = scaffold.ctx.agents.get(sessionId)!
        const propose = (id: string) => scaffold.ctx.tools.execute({ agent: supervisor, signal: new AbortController().signal,
          calls: [{ type: 'tool-call', name: 'superagent_draft_task', id: brandString<ToolCallId>(id),
            arguments: JSON.stringify({ target: { kind: 'resume', source: 'codex', id: nativeId, access: 'read-only' }, prompt: taskText }) }] })
        const proposed = await propose('duplicate-receipt')
        expect(proposed.results[0]?.result.isError).toBe(false)
        await tasks.getByRole('button', { name: 'View task instructions' }).click()
        await review.getByRole('textbox', { name: 'Task instructions' }).fill(appendText)
        await review.getByLabel('A task is running in this project. Choose where to send').selectOption({ label: 'Append to “Check what remains.”' })
        await review.getByRole('button', { name: 'Append to running task' }).click()
        await linked.getByText('Appended instructions · 1', { exact: true }).click()
        await linked.getByText(appendText, { exact: true }).waitFor()
        expect((await propose('independent-receipt')).results[0]?.result.isError).toBe(false)
        await tasks.getByRole('button', { name: 'View task instructions' }).click()
        await review.getByLabel('A task is running in this project. Choose where to send').selectOption('separate')
        await review.getByRole('textbox', { name: 'Task instructions' }).fill('Review independently.')
        await review.getByRole('button', { name: 'Start a separate task' }).click()
        await tasks.getByText('Independent result.', { exact: true }).waitFor()
        await tasks.getByRole('button', { name: 'Send directly' }).click()
        expect(await compose.getAttribute('aria-label')).toContain('Send an instruction to Codex')
        await compose.fill(extraText)
        await chat.getByRole('button', { name: 'Send', exact: true }).click()
        await tasks.getByText(nativeReply, { exact: true }).waitFor()
        await linked.getByText(nativeReply, { exact: true }).waitFor()
        await linked.getByRole('button', { name: 'Continue this session' }).waitFor()
        const original = linked.getByRole('button', { name: 'View original Codex session' })
        const details = linked.getByText('Task details and full output', { exact: true })
        expect(await original.count()).toBe(0)
        await details.click()
        await original.waitFor()
        await details.click()
        const observed = (await readFile(operations, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { method: string })
        const starts = observed.filter(item => item.method === 'turn/start')
        const followups = observed.filter(item => item.method === 'turn/steer')
        expect(starts).toHaveLength(2)
        expect(starts[0]).toMatchObject({
          params: { threadId: nativeId, input: [{ type: 'text', text: editedText, textElements: [] }] },
        })
        expect(starts[1]).toMatchObject({ params: { threadId: separateId, input: [{ text: 'Review independently.' }] } })
        expect(followups).toHaveLength(2)
        expect(followups[0]).toMatchObject({
          params: { threadId: nativeId, expectedTurnId: 'the-active-turn', input: [{ type: 'text', text: appendText, textElements: [] }] },
        })
        expect(followups[1]).toMatchObject({
          params: { threadId: nativeId, expectedTurnId: 'the-active-turn', input: [{ type: 'text', text: extraText, textElements: [] }] },
        })
        const desktop = page.viewportSize()
        const shots = process.env.DSH_SUPERAGENT_SCREENSHOT_DIR
        if (shots) await page.screenshot({ path: join(shots, 'workbench-wide.png'), animations: 'disabled' })
        await page.setViewportSize({ width: 1280, height: 662 })
        await compose.focus()
        for (const control of [compose, chat.getByRole('button', { name: 'Send', exact: true }), chat.getByRole('heading', { name: 'Local chat' })]) {
          expect(await control.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            return rect.top >= 0 && rect.bottom <= innerHeight
          })).toBe(true)
        }
        if (shots) await page.screenshot({ path: join(shots, 'workbench-short.png'), animations: 'disabled' })
        await page.setViewportSize({ width: 390, height: 844 })
        const touch = await page.context().newCDPSession(page)
        await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
        expect(await compose.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')
        expect(await chat.getByRole('combobox').evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')
        for (const control of [compose, chat.getByRole('button', { name: 'Send', exact: true })]) {
          expect(await control.evaluate((element) => {
            const rect = element.getBoundingClientRect()
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            return rect.bottom <= innerHeight && element.contains(hit)
          })).toBe(true)
        }
        const layout = page.locator('.dt-local-layout')
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme })
          await expect.poll(() => layout.evaluate(element => ({
            columns: getComputedStyle(element).gridTemplateColumns.split(' ').length,
            overflow: element.scrollWidth > element.clientWidth + 1,
          }))).toEqual({ columns: 1, overflow: false })
          if (shots) await page.screenshot({ path: join(shots, `workbench-390-${scheme}.png`), animations: 'disabled' })
        }
        await touch.detach()
        if (desktop) await page.setViewportSize(desktop)
        await page.reload()
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        await page.getByRole('button', { name: 'Local chat', exact: true }).click()
        await tasks.getByText(nativeReply, { exact: true }).waitFor()
        await linked.getByText(nativeReply, { exact: true }).waitFor()
        await expect.poll(() => chat.getByRole('log').evaluate(element =>
          element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2)
      } finally {
        await browser.close()
      }
    } finally {
      await scaffold.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
