import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { galleryStorage, importPaper, listPapers, removeRevision } from './library.mjs'
import { startViewer } from './viewer.mjs'

test('archives a built tutorial, replaces its arXiv record and keeps old reader links working', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'academic-gallery-test-'))
  const root = join(temporary, 'library')
  const project = join(temporary, 'paper_output')
  const built = join(project, 'dist')
  await mkdir(join(built, 'assets'), { recursive: true })
  await writeFile(join(built, 'index.html'), '<script type="module" src="./assets/lesson.js"></script>')
  await writeFile(join(built, 'assets', 'lesson.js'), 'document.title = "first"')
  await writeFile(join(built, 'assets', '.gitkeep'), '')
  await writeFile(join(project, 'outlines.json'), JSON.stringify({ title: '论文导读', pages: [{ title: '正文' }] }))

  try {
    assert.deepEqual(await listPapers(root), [])
    const source = 'https://arxiv.org/abs/2005.14165v4'
    const copies = await Promise.all([importPaper(project, { source }, root), importPaper(project, { source }, root)])
    const [entry] = await listPapers(root)
    assert.equal(copies[0].revision, copies[1].revision)
    assert.equal(entry.pages, 2)
    assert.equal((await importPaper(project, { source }, root)).updatedAt, entry.updatedAt)
    await writeFile(join(built, 'assets', 'lesson.js'), 'document.title = "second"')
    const next = await importPaper(project, { source: 'https://arxiv.org/pdf/2005.14165v5' }, root)
    assert.equal(next.id, entry.id)
    assert.notEqual(next.revision, entry.revision)
    const damaged = join(root, 'entries', `${'a'.repeat(64)}.json`)
    await writeFile(damaged, '{')
    const storage = await galleryStorage(root)
    assert.equal(storage.invalid.length, 1)
    assert.equal(storage.revisions.length, 2)
    assert.equal(storage.bytes > 0, true)
    assert.deepEqual(storage.revisions.find(item => item.revision === entry.revision).previous, [entry.title])
    await assert.rejects(removeRevision(root, entry.revision, entry.revision), /Repair invalid/)
    await assert.rejects(removeRevision(root, '../sites', '../sites'), /Confirm/)
    assert.deepEqual((await listPapers(root)).map(paper => paper.source), ['https://arxiv.org/abs/2005.14165v5'])
    await rm(damaged)
    await assert.rejects(removeRevision(root, next.revision, next.revision), /not in use/)
    await assert.rejects(removeRevision(root, entry.revision, 'other'), /Confirm/)

    const forbiddenFile = join(temporary, 'private.txt')
    await writeFile(forbiddenFile, 'private')
    await symlink(forbiddenFile, join(built, 'link.txt'))
    await assert.rejects(importPaper(project, { source }, root), /Unsupported build asset/)
    assert.equal((await listPapers(root))[0].revision, next.revision)
    await symlink(forbiddenFile, join(root, 'sites', next.revision, 'link.txt'))

    await rm(project, { recursive: true })
    const viewer = await startViewer(root, { warn: assert.fail })
    try {
      const link = viewer.link(next.revision, 'index.html')
      const response = await fetch(link)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts/)
      assert.equal(await response.text(), await readFile(join(root, 'sites', next.revision, 'index.html'), 'utf8'))
      assert.equal(await (await fetch(viewer.link(entry.revision, 'assets/lesson.js'))).text(), 'document.title = "first"')
      assert.equal(await (await fetch(viewer.link(next.revision, 'assets/lesson.js'))).text(), 'document.title = "second"')
      assert.equal((await fetch(viewer.link(next.revision, 'link.txt'))).status, 404)
      assert.equal((await fetch(viewer.link(next.revision, 'assets/.gitkeep'))).status, 404)
      await removeRevision(root, entry.revision, entry.revision)
      assert.equal((await galleryStorage(root)).revisions.length, 1)
      assert.equal((await fetch(viewer.link(next.revision, '%2e%2e%2fprivate.txt'))).status, 404)
      assert.equal((await fetch(new URL('/index.html', link))).status, 404)
      assert.equal((await fetch(link, { method: 'POST' })).status, 405)
      assert.equal((await fetch(link, { method: 'HEAD' })).status, 200)
    } finally {
      await viewer.close()
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
