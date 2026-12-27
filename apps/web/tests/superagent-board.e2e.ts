/** The assembled workbench reads a synthetic Codex directory and controls only the selected native turn. */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { compareOrRefreshGolden, launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { revealNavigationDrawer } from './support.ts'

const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const expectedActions = fileURLToPath(new URL('./expected/superagent-workbench/board-actions.expected.md', import.meta.url))

async function sharedServer(path: string, cli: string) {
  const server = createServer()
  const sessions = new WebSocketServer({ server })
  sessions.on('connection', (socket) => {
    const peer = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'inherit'] })
    const lines = createInterface({ input: peer.stdout })
    lines.on('line', (line) => { if (socket.readyState === socket.OPEN) socket.send(line) })
    socket.on('message', (data) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(new Uint8Array(data))
      peer.stdin.write(`${bytes.toString('utf8')}\n`)
    })
    socket.on('close', () => { peer.stdin.end() })
    peer.on('exit', () => { socket.close() })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
  onTestFinished(async () => {
    for (const socket of sessions.clients) socket.terminate()
    sessions.close()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
}

it.skipIf(webSnapshotMode() === 'record' || process.platform === 'win32')('tracks Codex progress, continues the exact conversation, and restores idle sessions', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'superagent-board-')))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const project = join(folder, 'report-tools')
  await mkdir(project)
  const cli = join(folder, 'codex.mjs'), log = join(folder, 'operations.ndjson'), overlay = join(folder, 'board.yml')
  const now = Math.floor(Date.now() / 1000)
  const native = (name: string, minutes: number, status: object = { type: 'idle' }) => ({
    id: randomUUID(), name, cwd: project, updatedAt: now - minutes * 60, status, ephemeral: false,
  })
  const waiting = native('修复导出失败', 12, { type: 'active', activeFlags: ['waitingOnUserInput'] })
  const shared = native('正在检查共享轮次', 1, { type: 'active' }), transferred = native('已交接的报告', 0)
  const turnFile = join(folder, 'turn'), socket = join(folder, 's')
  await writeFile(turnFile, 'shared-A')
  const target = native('核对会话统计', 2), later = native('整理任务回执', 1440), old = native('旧版导出工具', 80_000)
  const claudeHome = join(folder, 'claude'), agy = join(folder, 'agy.mjs')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const claudeDir = join(claudeHome, 'projects', project.replace(/[^a-z0-9-]/giu, '-'))
  await mkdir(claudeDir, { recursive: true })
  const claudeId = randomUUID(), agyId = randomUUID()
  const claudeLiveId = randomUUID(), claudeCli = join(folder, 'claude.mjs'), workers = join(folder, 'workers.json')
  await writeFile(workers, JSON.stringify([{ sessionId: claudeLiveId, id: claudeLiveId.slice(0, 8), kind: 'background',
    cwd: project, name: '运行中的 Claude 后台任务', pid: process.pid, startedAt: Date.now() }]))
  await writeFile(claudeCli, `#!${process.execPath}
import { readFileSync } from 'node:fs';
if (process.argv.slice(2).join(' ') !== 'agents --json') throw Error('Unexpected Claude command');
process.stdout.write(readFileSync(${JSON.stringify(workers)}));
`, { mode: 0o700 })
  await writeFile(join(claudeDir, `${claudeId}.jsonl`), `${JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null,
    isSidechain: false, sessionId: claudeId, timestamp: new Date().toISOString(), cwd: project, version: '2.1.0',
    message: { role: 'user', content: '核对报告引用' } })}\n`)
  await writeFile(agy, `#!${process.execPath}
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  const result = { initialize: { protocolVersion: 1 }, 'session/list': { sessions: [
    { sessionId: ${JSON.stringify(agyId)}, cwd: ${JSON.stringify(project)}, title: '整理项目文档', updatedAt: new Date().toISOString() }
  ] } }[method];
  if (!result) throw Error('Unexpected method: ' + method);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`, { mode: 0o700 })
  const state = join(folder, 'state')
  await mkdir(state)
  const draftId = randomUUID()
  const oldTitle = '上一轮的完整说明。'.repeat(130)
  const currentGoal = `检查本轮导出的任务清单，${'逐项核对每条会话的来源、状态与归档日期。'.repeat(11)}`
  const prompt = `${currentGoal}\n保留每个项目的原始顺序。`
  const database = new DatabaseSync(join(state, 'orchestrator.sqlite'))
  try {
    database.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    database.prepare('INSERT INTO kv VALUES (?, ?)').run(`local-task-v1:${draftId}`, JSON.stringify({
      id: draftId, title: oldTitle, prompt, supervisor: true, cwd: project, target: { kind: 'new', source: 'codex', cwd: project, access: 'read-only' },
      status: 'draft', createdAt: (now - 3600) * 1000,
    }))
  } finally { database.close() }
  await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(state)}\n    analysisCodexCli: ${JSON.stringify(cli)}\n    localCodexSocket: ${JSON.stringify(socket)}\n    localClaudeCli: ${JSON.stringify(claudeCli)}\n    localAgyCli: ${JSON.stringify(agy)}\n`)
  await writeFile(cli, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
const sessions = ${JSON.stringify([waiting, target, later, old, shared, ...Array.from({ length: 21 }, (_, index) => native(`浏览记录 ${100 + index}`, 1600 + index))])};
const historical = ${JSON.stringify(native('多月前的归档工作', 130_000))};
const sharedId = ${JSON.stringify(shared.id)}, transferred = ${JSON.stringify(transferred)};
const sharedTurn = () => readFileSync(${JSON.stringify(turnFile)}, 'utf8');
const selected = ${JSON.stringify(target.id)};
const output = value => process.stdout.write(JSON.stringify(value) + '\\n');
const note = (method, params) => output({ method, params });
const active = { id: 'live-turn', status: 'inProgress', items: [] };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === undefined) continue;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params, result }) + '\\n');
  if (id === 'choice' && result) {
    if (result.answers.range?.answers[0] !== '完整清单') throw Error('Incorrect reply');
    note('turn/completed', { threadId: selected, turn: { ...active, status: 'completed', items: [
      { type: 'agentMessage', id: 'final', text: '已核对完整清单。' }] } });
    continue;
  }
  const reply = result => output({ id, result });
  const thread = sessions.find(row => row.id === params?.threadId) ?? (params?.threadId === transferred.id ? transferred : undefined);
  switch (method) {
    case 'initialize': reply({}); break;
    case 'thread/list': reply(params.archived ? { data: [], nextCursor: null } : params.cursor
      ? { data: [historical], nextCursor: null } : { data: sessions, nextCursor: 'older' }); break;
    case 'thread/read': reply({ thread }); break;
    case 'thread/turns/list': reply({ data: [{ id: thread.id === sharedId ? sharedTurn() : 'previous', status: thread.id === sharedId ? 'inProgress' : 'completed', startedAt: thread.updatedAt, items: [
      { type: 'agentMessage', id: 'status', text: thread.id === sessions[0].id ? '已定位原因，等你确认修复范围。' : '已读取工作记录，等待下一步指令。' }
    ] }], nextCursor: null }); break;
    case 'thread/start': reply({ thread: transferred }); break;
    case 'thread/resume': if (![selected, sharedId].includes(thread?.id)) throw Error('Wrong resume target'); reply({ thread }); break;
    case 'turn/start':
      if (thread?.id === transferred.id) { reply({ turn: { id: 'handoff-turn', status: 'completed', items: [] } }); break; }
      if (thread?.id !== selected || params.sandboxPolicy?.type !== 'readOnly') throw Error('Wrong turn');
      reply({ turn: active });
      setTimeout(() => note('item/completed', { threadId: selected, turnId: active.id, item: {
        type: 'agentMessage', id: 'progress', text: '正在比对归档与未归档记录。' } }), 40);
      break;
    case 'turn/steer':
      if (thread?.id === sharedId && params.expectedTurnId === sharedTurn()) {
        reply({ turnId: sharedTurn() });
        note('turn/completed', { threadId: sharedId, turn: { id: sharedTurn(), status: 'completed',
          items: [{ type: 'agentMessage', id: 'done', text: '共享轮次已收到指令。' }] } });
        break;
      }
      if (thread?.id !== selected || params.expectedTurnId !== active.id) throw Error('Wrong steering target');
      reply({ turnId: active.id });
      output({ id: 'choice', method: 'item/tool/requestUserInput', params: { threadId: selected, turnId: active.id,
        questions: [{ id: 'range', question: '本轮需要核对哪份清单？', options: [{ label: '完整清单' }] }] } });
      break;
    default: throw Error('Unexpected method: ' + method);
  }
}
`, { mode: 0o700 })
  await sharedServer(socket, cli)
  const scaffold = await launchWebScaffold({
    extraOverlayPath: overlay, profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1480, height: 900 }, colorScheme: 'dark' })
  page.setDefaultTimeout(12_000)
  await page.goto(scaffold.authenticatedUrl)
  await page.getByRole('button', { name: 'Superagent', exact: true }).click()
  const board = page.locator('.dt-board'), list = board.locator('.dt-board-list'), detail = board.locator('.dt-board-detail')
  const choose = (title: string) => list.getByRole('button', { name: new RegExp(title) }).click()
  const instruction = detail.getByRole('textbox', { name: '下一步指令' })
  const timeline = detail.getByRole('heading', { name: '最近进展' })
  const beforeTimeline = async (name: string) => {
    const action = await detail.getByRole('button', { name, exact: true }).boundingBox()
    const progress = await timeline.boundingBox()
    expect(action && progress && action.y + action.height <= progress.y).toBe(true)
  }
  const shots = process.env.DSH_SUPERAGENT_SCREENSHOT_DIR
  const nav = page.getByRole('navigation', { name: 'dsh-superagent 页面' })
  await nav.waitFor()
  expect(await nav.getByRole('button').allTextContents()).toEqual(['工作台', '本地对话', '会话分析', '仓库自动化'])
  await choose('检查本轮导出的任务清单')
  const title = detail.getByRole('heading', { name: currentGoal, exact: true })
  await title.waitFor()
  await detail.getByRole('button', { name: '查看任务指令' }).waitFor()
  expect(await board.getByText(oldTitle, { exact: true }).count()).toBe(0)
  expect(await detail.getByRole('heading', { name: '最近进展' }).count()).toBe(0)
  const geometry = () => title.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      size: style.fontSize, lines: element.clientHeight / parseFloat(style.lineHeight),
      clipped: element.scrollHeight > element.clientHeight + 1,
    }
  })
  expect(await geometry()).toEqual({ size: '14px', lines: 2, clipped: true })
  const reviewDraft = detail.getByRole('button', { name: '查看任务指令' })
  expect(await reviewDraft.evaluate(element => element.getBoundingClientRect().bottom <= innerHeight)).toBe(true)
  await list.getByText('核对报告引用', { exact: true }).waitFor()
  await list.getByText('整理项目文档', { exact: true }).waitFor()
  await list.getByText(waiting.name, { exact: true }).waitFor()
  const recent = list.getByRole('region', { name: /最近更新/u })
  await recent.getByRole('button', { name: '显示更多' }).click()
  await choose('浏览记录 108')
  const scroll = list.locator('.dt-board-scroll')
  const position = await scroll.evaluate(element => element.scrollTop)
  expect(position).toBeGreaterThan(0)
  await board.getByRole('tab', { name: '会话归档' }).click()
  await board.getByRole('searchbox', { name: '查找归档会话' }).fill('归档筛选')
  await board.getByRole('tab', { name: '当前任务' }).click()
  await detail.getByRole('heading', { name: '浏览记录 108' }).waitFor()
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(position)
  await detail.getByRole('button', { name: '分析此会话' }).click()
  await page.getByRole('button', { name: '移除「浏览记录 108」' }).waitFor()
  await nav.getByRole('button', { name: '工作台', exact: true }).click()
  await detail.getByRole('heading', { name: '浏览记录 108' }).waitFor()
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(position)
  await detail.getByRole('button', { name: '交给其他 Agent' }).click()
  const toClaude = page.getByRole('dialog', { name: '交给其他 Agent' })
  expect(await toClaude.getByRole('combobox', { name: '执行 Agent', exact: true }).inputValue()).toBe('claude')
  expect(await toClaude.getByLabel('项目权限').inputValue()).toBe('read')
  const preview = await toClaude.getByRole('textbox', { name: '交接单（可编辑）' }).inputValue()
  expect(preview).toContain('浏览记录 108')
  expect(preview).toContain('已读取工作记录，等待下一步指令。')
  await page.keyboard.press('Escape')
  await board.getByRole('tab', { name: '会话归档' }).click()
  expect(await board.getByRole('searchbox', { name: '查找归档会话' }).inputValue()).toBe('归档筛选')
  await board.getByRole('tab', { name: '当前任务' }).click()
  await choose('检查本轮导出的任务清单')
  const search = list.getByRole('searchbox', { name: '搜索任务、项目或最近进展' })
  await search.fill('核对报告引用')
  await list.getByText('核对报告引用', { exact: true }).waitFor()
  await expect.poll(() => list.locator('.dt-board-row').count()).toBe(1)
  expect(await board.locator('.dt-board-detail').count()).toBe(0)
  await search.fill('不存在的会话标识')
  await list.getByRole('button', { name: '清除筛选' }).click()
  expect(await search.evaluate(element => element === document.activeElement)).toBe(true)
  await title.waitFor()
  if (shots) await page.screenshot({ path: join(shots, 'superagent-draft-desktop.png'), animations: 'disabled' })
  await detail.getByRole('button', { name: '展开完整目标' }).click()
  expect((await geometry()).lines).toBeGreaterThan(2)
  await detail.getByText('保留每个项目的原始顺序。', { exact: true }).waitFor()
  await detail.getByRole('button', { name: '收起目标' }).click()
  await reviewDraft.click()
  const draftDialog = page.getByRole('dialog', { name: '查看任务指令' })
  expect(await draftDialog.getByRole('textbox', { name: '任务指令' }).inputValue()).toBe(prompt)
  await page.keyboard.press('Escape')
  await board.getByRole('button', { name: '新建任务', exact: true }).click()
  const create = page.getByRole('dialog', { name: '新建任务' })
  const agent = create.getByRole('combobox', { name: '执行 Agent', exact: true })
  expect(await agent.getByRole('option').allTextContents()).toEqual(['DSH', 'Codex', 'Claude Code', 'Antigravity'])
  await create.getByRole('button', { name: '选择目录' }).click()
  await create.getByRole('button', { name: '使用此目录' }).waitFor()
  if (shots) await create.screenshot({ path: join(shots, 'superagent-folder-picker.png'), animations: 'disabled' })
  await create.getByRole('button', { name: '使用此目录' }).click()
  expect(await create.getByLabel('项目目录', { exact: true }).inputValue()).toMatch(/^\//u)
  expect(await create.getByRole('combobox', { name: '项目权限' }).inputValue()).toBe('read')
  const mode = create.getByRole('combobox', { name: '任务方式' })
  await mode.selectOption('resume')
  await create.getByRole('button', { name: '显示更多' }).click()
  await create.getByRole('button', { name: /浏览记录 120/u }).waitFor()
  await create.getByRole('searchbox').fill('多月前')
  await create.getByRole('button', { name: /多月前的归档工作/u }).click()
  expect(await create.getByRole('searchbox').inputValue()).toBe('多月前的归档工作')
  await mode.selectOption('new')
  await agent.selectOption('agy')
  await create.getByText(/使用 Antigravity 的权限规则和终端沙箱/u).waitFor()
  await page.keyboard.press('Escape')
  if (process.platform === 'darwin') {
    await choose('运行中的 Claude 后台任务')
    const attach = detail.getByRole('button', { name: '在终端接回' })
    await attach.waitFor()
    expect(await instruction.count()).toBe(0)
    await beforeTimeline('在终端接回')
    await detail.getByText(/正在等待 Claude Code 的会话记录/u).waitFor()
    expect(await detail.getByRole('button', { name: '交给其他 Agent' }).isDisabled()).toBe(true)
    if (shots) await board.screenshot({ path: join(shots, 'superagent-attach-desktop.png'), animations: 'disabled' })
    await writeFile(workers, '[]')
    await attach.click()
    await page.getByText('该后台进程已退出或变更，请重新选择会话', { exact: true }).waitFor()
  }
  await choose('核对报告引用')
  await beforeTimeline('交给其他 Agent')
  await detail.getByRole('button', { name: '交给其他 Agent' }).click()
  const transfer = page.getByRole('dialog', { name: '交给其他 Agent' })
  const notes = transfer.getByRole('textbox', { name: '交接单（可编辑）' })
  expect(await notes.inputValue()).toContain(claudeId)
  await page.keyboard.press('Escape')
  expect(await readFile(log, 'utf8')).not.toContain('"method":"thread/start"')
  await detail.getByRole('button', { name: '交给其他 Agent' }).click()
  await notes.fill('只接收已核对的报告引用。')
  const handoff = page.waitForResponse(response => response.url().endsWith('/local/tasks') && response.request().method() === 'POST')
  await transfer.getByRole('button', { name: '发送任务' }).click()
  const dispatched = await handoff
  expect(dispatched.ok()).toBe(true)
  expect(dispatched.request().postDataJSON()).toMatchObject({ target: { kind: 'new', source: 'codex', cwd: project, access: 'read-only' },
    transfer: { from: { source: 'claude', id: claudeId } }, prompt: '只接收已核对的报告引用。' })
  await choose(shared.name)
  await instruction.fill('只给原来的活动轮次。')
  await beforeTimeline('加入当前轮次')
  const joinTurn = detail.getByRole('button', { name: '加入当前轮次', exact: true })
  await joinTurn.click()
  const joinDialog = page.getByRole('dialog', { name: '加入当前轮次' })
  await writeFile(turnFile, 'shared-B')
  await joinDialog.getByRole('button', { name: '加入当前轮次' }).click()
  await page.getByText('该轮执行已结束或切换，请重新选择会话', { exact: true }).waitFor()
  expect(await joinDialog.isVisible()).toBe(true)
  await page.keyboard.press('Escape')
  await choose(later.name)
  await choose(shared.name)
  expect(await instruction.inputValue()).toBe('')
  await instruction.fill('只给新的活动轮次。')
  await joinTurn.click()
  await joinDialog.getByRole('button', { name: '加入当前轮次' }).click()
  await detail.getByText('共享轮次已收到指令。', { exact: true }).waitFor()
  await choose(waiting.name)
  await detail.getByRole('heading', { name: waiting.name }).waitFor()
  await detail.getByText('已定位原因，等你确认修复范围。').waitFor()
  expect(await instruction.count()).toBe(0)
  await choose(later.name)
  await instruction.fill('稍后补上验证结果。')
  await detail.getByRole('button', { name: '稍后继续', exact: true }).click()
  await list.getByRole('region', { name: /稍后继续/ }).getByText(later.name).waitFor()
  await choose(target.name)
  expect(await instruction.inputValue()).toBe('')
  await compareOrRefreshGolden(expectedActions, await detail.locator('.dt-board-section').first().ariaSnapshot(), webSnapshotMode())
  await beforeTimeline('继续原会话')
  expect(await timeline.evaluate(element => getComputedStyle(element).fontSize)).toBe('13px')
  await instruction.fill('请核对归档与未归档的记录数。')
  await choose(later.name)
  expect(await instruction.inputValue()).toBe('稍后补上验证结果。')
  await choose(target.name)
  await detail.getByRole('button', { name: '继续原会话', exact: true }).click()
  const review = page.getByRole('dialog', { name: '继续原会话' })
  expect(await review.getByRole('textbox', { name: '任务指令' }).inputValue()).toBe('请核对归档与未归档的记录数。')
  await review.getByRole('combobox', { name: /会话交接/ }).selectOption('closed')
  await review.getByRole('button', { name: '发送任务' }).click()
  await detail.getByText('正在比对归档与未归档记录。', { exact: true }).waitFor()
  await list.getByRole('button', { name: '设置自动归档' }).click()
  const settings = page.getByRole('dialog', { name: '设置自动归档' })
  expect(await settings.getByRole('checkbox').isChecked()).toBe(false)
  await settings.getByRole('checkbox').check()
  await settings.getByRole('spinbutton', { name: '闲置天数' }).fill('14')
  await settings.getByRole('button', { name: '保存' }).click()
  await expect.poll(() => list.getByText(old.name).count()).toBe(0)
  await instruction.fill('请列出核对依据。')
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.locator('body').evaluate(element => element.hasAttribute('data-ds-dark-theme'))).toBe(colorScheme === 'dark')
    await beforeTimeline('补充指令')
    if (shots) await board.screenshot({ path: join(shots, colorScheme === 'dark' ? 'superagent-board-desktop.png' : 'superagent-board-desktop-light.png'), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 390, height: 844 })
  const touch = await page.context().newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.locator('body').evaluate(element => element.hasAttribute('data-ds-dark-theme'))).toBe(colorScheme === 'dark')
    await detail.getByRole('button', { name: '补充指令' }).waitFor()
    await beforeTimeline('补充指令')
    await beforeTimeline('交给其他 Agent')
    expect(await instruction.inputValue()).toBe('请列出核对依据。')
    expect(await instruction.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')
    expect(await board.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    if (shots) await board.screenshot({ path: join(shots, `superagent-board-390-${colorScheme}.png`), animations: 'disabled' })
  }
  await detail.getByRole('button', { name: '返回任务列表' }).click()
  expect(await search.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')
  await search.fill(target.name)
  if (shots) await board.screenshot({ path: join(shots, 'superagent-search-390.png'), animations: 'disabled' })
  await choose(target.name)
  await instruction.fill('请列出核对依据。')
  await detail.getByRole('button', { name: '补充指令' }).click()
  const question = detail.getByRole('combobox', { name: '本轮需要核对哪份清单？' })
  await question.waitFor()
  expect(await instruction.count()).toBe(0)
  expect(await question.evaluate(element => element.getBoundingClientRect().bottom <=
    element.closest('.dt-board-detail')!.querySelector('.dt-board-timeline')!.getBoundingClientRect().top)).toBe(true)
  await question.fill('完整清单')
  await detail.getByRole('button', { name: '答复并继续' }).click()
  await detail.getByText('已核对完整清单。', { exact: true }).waitFor()
  await board.getByRole('tab', { name: '会话归档' }).click()
  await board.getByRole('searchbox', { name: '查找归档会话' }).fill('旧版')
  await choose(old.name)
  await detail.getByRole('button', { name: '放回工作台' }).click()
  await expect.poll(() => board.getByRole('tab', { name: '当前任务' }).getAttribute('aria-selected')).toBe('true')
  await page.reload()
  await revealNavigationDrawer(page, 'zh')
  await page.getByRole('button', { name: 'Superagent', exact: true }).click()
  await list.getByRole('region', { name: /稍后继续/ }).getByText(old.name).waitFor()
  const operations = await readFile(log, 'utf8')
  const sent = operations.trim().split('\n').map(line => JSON.parse(line) as { method: string; params: { threadId?: string; expectedTurnId?: string } })
  expect(sent.filter(op => op.method === 'turn/start').map(op => op.params.threadId)).toEqual([transferred.id, target.id])
  expect(sent.filter(op => op.method === 'turn/steer').map(op => [op.params.threadId, op.params.expectedTurnId])).toEqual([
    [shared.id, 'shared-B'], [target.id, 'live-turn'],
  ])
  expect(sent.filter(op => op.method === 'thread/start')).toHaveLength(1)
  expect(operations).not.toContain('"method":"thread/archive"')
}, 100_000)
