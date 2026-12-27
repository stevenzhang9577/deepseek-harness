/** Assembled Superagent setup and managed Session navigation with no model calls. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { compareOrRefreshGolden, launchWebScaffold, webSnapshotMode } from './scaffold.ts'

const mode = webSnapshotMode()
const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const expected = fileURLToPath(new URL('./expected/superagent-workbench/setup.expected.md', import.meta.url))

it.skipIf(mode === 'record' || process.platform === 'win32')('opens the Superagent workbench and shows setup actions before work can start', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-superagent-workbench-'))
  try {
    const overlay = join(directory, 'superagent.overlay.yml')
    const stateDir = join(directory, 'state')
    const cli = join(directory, 'agent-gh')
    await writeFile(overlay, `- id: dsh-superagent\n  config:\n    stateDir: ${JSON.stringify(stateDir)}\n    analysisCodexCli: ${JSON.stringify(join(directory, 'absent-codex'))}\n    localAgyCli: ${JSON.stringify(join(directory, 'absent-agy'))}\n`)
    await writeFile(cli, `#!/bin/sh
case "$1 $2" in
  'api user') printf '%s\\n' '{"login":"fixture-agent","id":10}' ;;
  'api repos/fixture/workbench') printf '%s\\n' '{"name":"fixture/workbench","push":true}' ;;
  *) printf '%s\\n' '[]' ;;
esac
`, { mode: 0o700 })
    const scaffold = await launchWebScaffold({
      extraOverlayPath: overlay,
      profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] },
    })
    try {
      const browser = await chromium.launch()
      try {
        const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
        page.setDefaultTimeout(15_000)
        await page.goto(scaffold.authenticatedUrl)
        await page.getByRole('button', { name: 'Superagent', exact: true }).click()
        await page.getByRole('button', { name: '仓库自动化', exact: true }).click()
        const overview = page.getByRole('tabpanel', { name: '概览', exact: true })
        await overview.getByRole('heading', { name: /配置仓库自动化/ }).waitFor()
        expect(await overview.getByRole('heading', { name: /系统问题/ }).count()).toBe(0)
        await overview.getByText('执行器等待部署检查', { exact: true }).waitFor()
        await compareOrRefreshGolden(expected, await overview.ariaSnapshot(), mode)
        await overview.getByRole('button', { name: '查看队列', exact: true }).click()
        expect(await page.getByRole('tab', { name: '执行', exact: true }).getAttribute('aria-selected')).toBe('true')
        await page.getByRole('tab', { name: '设置', exact: true }).click()
        const github = page.locator('#dt-source-github')
        await github.getByRole('textbox', { name: '监听的仓库', exact: true }).fill('fixture/workbench')
        await github.getByRole('textbox', { name: '智能体的 GitHub CLI', exact: true }).fill(cli)
        const saved = page.waitForResponse(response => response.request().method() === 'PUT'
          && response.url().includes('/orchestrator/api/settings/'))
        await github.getByRole('button', { name: '保存', exact: true }).click()
        expect((await saved).status()).toBe(200)
        await expect.poll(() => scaffold.ctx.agents.list().find(agent =>
          agent.session.header.agentPreset === 'dsh-superagent-router')?.id).toBeDefined()
        const master = scaffold.ctx.agents.list().find(agent => agent.session.header.agentPreset === 'dsh-superagent-router')!
        const result = await scaffold.ctx.tools.execute({
          agent: master,
          signal: new AbortController().signal,
          calls: [{
            type: 'tool-call',
            id: brandString<ToolCallId>('superagent-shell-env'),
            name: 'bash',
            arguments: JSON.stringify({
              command: 'printf "%s\\n" "$GIT_CONFIG_GLOBAL" "$DSH_SUPERAGENT_GITHUB_REPOSITORY"',
              description: 'Inspect the managed shell environment',
            }),
          }],
        })
        expect(result.results[0]?.result).toMatchObject({
          isError: false,
          value: { stdout: { text: `${join(stateDir, 'worker-gitconfig')}\nfixture/workbench\n` } },
        })
        await page.getByRole('button', { name: '打开主 Session', exact: true }).click()
        await expect.poll(async () => ({
          conversation: await page.locator(`[data-conversation-session="${master.id}"]`).count(),
          notice: await page.locator('.dt-toast').allTextContents(),
        })).toEqual({ conversation: 1, notice: [] })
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
