/** Rendered geometry and focus for the four Superagent destinations. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { revealNavigationDrawer } from './support.ts'

const bundle = fileURLToPath(new URL('../../../packages/experimental/superagent', import.meta.url))
const labels = {
  zh: {
    locale: 'zh-CN', nav: 'dsh-superagent 页面', destinations: ['工作台', '本地对话', '会话分析', '仓库自动化'],
    settings: '设置', repository: '监听的仓库', glossary: '术语表', search: '搜索',
  },
  en: {
    locale: 'en-US', nav: 'dsh-superagent pages', destinations: ['Workbench', 'Local chat', 'Session analysis', 'Repository automation'],
    settings: 'Settings', repository: 'Repository', glossary: 'Glossary', search: 'Search',
  },
} as const

it.skipIf(webSnapshotMode() === 'record')('keeps the Superagent header and every destination in place when switching and scrolling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-superagent-navigation-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(directory, 'claude'))
  onTestFinished(() => { vi.unstubAllEnvs() })
  const overlay = join(directory, 'superagent.overlay.yml')
  const absent = JSON.stringify(join(directory, 'absent-agent'))
  await writeFile(overlay, `- id: dsh-superagent
  config:
    stateDir: ${JSON.stringify(join(directory, 'state'))}
    analysisCodexCli: ${absent}
    localClaudeCli: ${absent}
    localAgyCli: ${absent}
`)
  const scaffold = await launchWebScaffold({
    extraOverlayPath: overlay, profile: { hmr: false, packages: [{ dir: bundle, enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())

  const height = 844
  const shots = process.env.DSH_SUPERAGENT_SCREENSHOT_DIR
  for (const { language, width, colorScheme, macFrame } of [
    { language: 'zh', width: 1480, colorScheme: 'dark', macFrame: false },
    { language: 'en', width: 900, colorScheme: 'light', macFrame: true },
    { language: 'zh', width: 390, colorScheme: 'light', macFrame: false },
    { language: 'en', width: 390, colorScheme: 'dark', macFrame: false },
  ] as const) {
    const copy = labels[language]
    const page = await browser.newPage({
      locale: copy.locale, viewport: { width, height }, colorScheme, hasTouch: width === 390,
    })
    try {
      await page.goto(scaffold.authenticatedUrl)
      if (macFrame) await page.evaluate(() => { document.documentElement.dataset.platform = 'darwin' })
      await revealNavigationDrawer(page, language)
      await page.getByRole('button', { name: 'Superagent', exact: true }).click()
      const title = page.getByRole('heading', { name: 'Superagent', exact: true })
      const nav = page.getByRole('navigation', { name: copy.nav, exact: true })
      const buttons = nav.getByRole('button')
      const current = nav.locator('[aria-current="page"]')
      const geometry = async () => ({
        title: await title.boundingBox(),
        tabs: await buttons.evaluateAll(elements => elements.map((element) => {
          const { x, y, width, height } = element.getBoundingClientRect()
          const target = document.elementFromPoint(x + width / 2, y + height / 2)
          return { label: element.textContent, x, y, width, height, reachable: element.contains(target) }
        })),
      })
      await nav.waitFor()
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      await expect.poll(() => current.textContent()).toBe(copy.destinations[0])
      expect(await buttons.allTextContents()).toEqual(copy.destinations)
      const initial = await geometry()
      if (macFrame) expect(initial.title?.y).toBeGreaterThanOrEqual(48)
      for (const tab of initial.tabs) {
        expect(tab.x, tab.label ?? undefined).toBeGreaterThanOrEqual(0)
        expect(tab.x + tab.width, tab.label ?? undefined).toBeLessThanOrEqual(width)
        expect(tab.y, tab.label ?? undefined).toBeGreaterThanOrEqual(0)
        expect(tab.y + tab.height, tab.label ?? undefined).toBeLessThanOrEqual(height)
        expect(tab.reachable, tab.label ?? undefined).toBe(true)
      }
      if (shots && width === 1480) await page.screenshot({ path: join(shots, 'navigation-workbench.png'), animations: 'disabled' })
      for (const name of copy.destinations.slice(1)) {
        const destination = nav.getByRole('button', { name, exact: true })
        if (width === 390) await destination.tap()
        else await destination.click()
        await expect.poll(() => current.textContent()).toBe(name)
        expect(await geometry(), `${copy.locale} ${width}px, ${name}`).toEqual(initial)
      }
      if (width === 390) {
        const search = page.getByRole('searchbox', { name: copy.search, exact: true })
        await search.fill('test navigation search')
        await search.press('Enter')
        const results = page.getByRole('region', { name: copy.search, exact: true })
        await results.waitFor()
        const bounds = await results.boundingBox()
        expect(bounds).not.toBeNull()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
        await search.press('Escape')
        await results.waitFor({ state: 'hidden' })
        expect(await geometry(), `${copy.locale} after closing search`).toEqual(initial)
      }
      const glossary = page.getByRole('button', { name: copy.glossary, exact: true })
      await glossary.click()
      const dialog = page.getByRole('dialog', { name: copy.glossary, exact: true })
      await dialog.waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => glossary.evaluate(element => element === document.activeElement)).toBe(true)
      if (shots && (width === 1480 || width === 390)) {
        await page.screenshot({ path: join(shots, `navigation-automation-${language}-${width}.png`), animations: 'disabled' })
      }
      if (width === 390) {
        await page.getByRole('tab', { name: copy.settings, exact: true }).press('Enter')
        const settings = page.getByRole('tabpanel', { name: copy.settings, exact: true })
        await settings.getByRole('textbox', { name: copy.repository, exact: true }).waitFor()
        expect(await settings.evaluate((panel) => {
          const scrollport = panel.closest('.dt-page')!
          scrollport.scrollTo({ top: scrollport.scrollHeight, behavior: 'instant' })
          return scrollport.scrollTop
        })).toBeGreaterThan(0)
        expect(await geometry(), `${copy.locale} after scrolling settings`).toEqual(initial)
      }
      const workbench = nav.getByRole('button', { name: copy.destinations[0], exact: true })
      await workbench.press('Enter')
      await expect.poll(() => current.textContent()).toBe(copy.destinations[0])
      expect(await workbench.evaluate(element => element === document.activeElement)).toBe(true)
      expect(await geometry(), `${copy.locale} ${width}px, back to workbench`).toEqual(initial)
    } finally {
      await page.close()
    }
  }
})
