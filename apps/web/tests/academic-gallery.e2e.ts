/** Check a linked Academic Gallery bundle against the current Host, sidebar and local reader. */
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'

const bundle = fileURLToPath(new URL('../../../integrations/academic-gallery', import.meta.url))

it.skipIf(webSnapshotMode() === 'record')('opens an imported tutorial from the linked Academic Gallery panel', async () => {
  const web = await launchWebScaffold({ profile: { packages: [{ dir: bundle, enabled: true }], hmr: false } })
  onTestFinished(() => web.close())
  const project = join(web.workspaceCwd, 'tutorial')
  await mkdir(join(project, 'dist'), { recursive: true })
  await writeFile(join(project, 'dist/index.html'), '<h1>Local tutorial</h1>')
  await promisify(execFile)(process.execPath, [join(bundle, 'import.mjs'), project,
    '--title', 'Reading example', '--source', 'https://example.org/paper'], { env: { ...process.env, DSH_HOME: web.harnessHome } })
  const catalog = await web.hostFetch('/api/academic-gallery')
  expect(catalog.status).toBe(200)
  expect(await catalog.json()).toMatchObject({ papers: [{ title: 'Reading example' }], invalid: [] })
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(15_000)
  await page.goto(web.authenticatedUrl)
  await page.getByRole('button', { name: 'Academic Gallery', exact: true }).click()
  await page.getByRole('heading', { name: 'Reading example' }).waitFor()
  const search = page.getByRole('searchbox')
  await search.fill('unlisted')
  await page.getByText('No papers match this search.').waitFor()
  await search.clear()
  const link = await page.getByRole('link', { name: 'Open tutorial', exact: true }).getAttribute('href')
  if (!link || new URL(link).hostname !== '127.0.0.1') throw new Error('Expected a local tutorial URL')
  await page.goto(link)
  await page.getByRole('heading', { name: 'Local tutorial' }).waitFor()
})
