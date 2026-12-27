import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

export const galleryRoute = '/api/academic-gallery'
export const coverPath = 'thumbnails/cover.jpg'
export const digestPattern = /^[a-f0-9]{64}$/

const mediaTypes = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
}))

export function assetType(name) {
  return mediaTypes.get(extname(name).toLowerCase())
}

export function assetSegment(name) {
  return name.length > 0 && !name.startsWith('.') && !/[\\/:\u0000-\u001f\u007f]/u.test(name)
}

export function galleryRoot() {
  return resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'academic-gallery')
}

function paperSource(input) {
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use a paper URL with HTTP or HTTPS and no credentials.')
  }
  url.hash = ''
  if (url.hostname === 'arxiv.org' || url.hostname === 'www.arxiv.org') {
    const match = /^\/(?:abs|pdf)\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(v\d+)?(?:\.pdf)?\/?$/i.exec(url.pathname)
    if (match) {
      return { key: `arxiv:${match[1].toLowerCase()}`, url: `https://arxiv.org/abs/${match[1]}${match[2] || ''}` }
    }
  }
  if (url.hostname === 'doi.org' || url.hostname === 'dx.doi.org') {
    const doi = decodeURIComponent(url.pathname.slice(1)).toLowerCase()
    if (doi.startsWith('10.') && doi.includes('/')) return { key: `doi:${doi}`, url: url.href }
  }
  return { key: url.href, url: url.href }
}

function shortText(value, limit, label) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > limit) {
    throw new Error(`${label} must contain 1–${limit} characters.`)
  }
  return value.trim()
}

async function readJson(path, missing) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return missing
    throw error
  }
}

async function copySite(source, stage) {
  const hash = createHash('sha256')
  let bytes = 0
  let files = 0
  let cover = false

  async function copyDirectory(from, to, prefix, depth) {
    if (depth > 16) throw new Error('The build has more than 16 nested folders.')
    const names = (await readdir(from)).sort()
    for (const name of names) {
      if (name === '.gitkeep' || name === '.DS_Store') continue
      if (!assetSegment(name)) throw new Error(`Unsupported build asset name: ${name}`)
      const input = join(from, name)
      const target = join(to, name)
      const relative = prefix + name
      const stat = await lstat(input)
      if (stat.isDirectory()) {
        await mkdir(target, { mode: 0o700 })
        await copyDirectory(input, target, `${relative}/`, depth + 1)
        continue
      }
      if (!stat.isFile() || !assetType(name)) throw new Error(`Unsupported build asset: ${relative}`)
      bytes += stat.size
      files += 1
      if (files > 2_000 || bytes > 512 * 1024 * 1024) throw new Error('The build exceeds 2,000 files or 512 MiB.')
      await copyFile(input, target)
      if ((await lstat(target)).size !== stat.size) throw new Error(`Build asset changed during import: ${relative}`)
      hash.update(JSON.stringify([relative, stat.size]) + '\n')
      for await (const chunk of createReadStream(target)) hash.update(chunk)
      if (relative === coverPath) cover = true
    }
  }

  await copyDirectory(source, stage, '', 0)
  return { revision: hash.digest('hex'), cover }
}

async function editLibrary(root, work) {
  const lock = new DatabaseSync(join(root, '.catalog-lock.sqlite'))
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        lock.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (error.errcode !== 5 || attempt >= 100) throw error
        await delay(25)
      }
    }
    return await work()
  } finally {
    lock.close()
  }
}

export async function importPaper(project, options, root = galleryRoot()) {
  const source = paperSource(shortText(options.source, 2048, 'Paper URL'))
  const id = createHash('sha256').update(source.key).digest('hex')
  const outline = await readJson(join(project, 'outlines.json'), null)
  const title = shortText(options.title ?? outline?.title, 300, 'Title')
  const englishTitle = options.englishTitle ? shortText(options.englishTitle, 300, 'English title') : undefined
  const summary = options.summary ? shortText(options.summary, 1000, 'Summary') : undefined
  const pages = Array.isArray(outline?.pages) ? outline.pages.length + 1 : undefined
  const built = join(project, 'dist')
  const builtInfo = await lstat(built).catch(error => {
    if (error.code === 'ENOENT') throw new Error(`Build the tutorial first. Missing ${built}.`, { cause: error })
    throw error
  })
  if (!builtInfo.isDirectory()) throw new Error(`Expected a build directory at ${built}.`)
  const entryHtml = await lstat(join(built, 'index.html'))
  if (!entryHtml.isFile()) throw new Error('The build must contain a regular dist/index.html file.')

  const sites = join(root, 'sites')
  const entries = join(root, 'entries')
  await Promise.all([mkdir(sites, { recursive: true, mode: 0o700 }), mkdir(entries, { recursive: true, mode: 0o700 })])
  const stage = await mkdtemp(join(root, '.import-'))
  try {
    const stageSite = join(stage, 'site')
    await mkdir(stageSite, { mode: 0o700 })
    const { revision, cover } = await copySite(built, stageSite)
    const html = await readFile(join(stageSite, 'index.html'), 'utf8')
    if (/\b(?:href|src)\s*=\s*["']\/(?!\/)/i.test(html)) {
      throw new Error('Build the site with relative asset URLs, such as Vite base "./".')
    }
    return await editLibrary(root, async () => {
      const published = join(sites, revision)
      try {
        await rename(stageSite, published)
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !(await lstat(published)).isDirectory()) throw error
      }
      const file = join(entries, `${id}.json`)
      const entry = { id, revision, source: source.url, title, englishTitle, summary, pages, cover }
      const previous = await readJson(file, null).catch(error => {
        if (!(error instanceof SyntaxError)) throw error
        return null
      })
      if (previous && Object.entries(entry).every(([key, value]) => previous[key] === value)
        && Number.isFinite(Date.parse(previous.updatedAt))) return previous
      const history = new Set(Array.isArray(previous?.history) ? previous.history.filter(validDigest) : [])
      if (validDigest(previous?.revision)) history.add(previous.revision)
      history.delete(revision)
      const updated = { ...entry, history: [...history], updatedAt: new Date().toISOString() }
      const stageEntry = join(stage, 'entry.json')
      await writeFile(stageEntry, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 })
      await rename(stageEntry, file)
      return updated
    })
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

const validDigest = value => typeof value === 'string' && digestPattern.test(value)

export async function listPapers(root, onInvalid = () => {}) {
  const entries = join(root, 'entries')
  const names = await readdir(entries).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const readEntry = async name => {
    const path = join(entries, name)
    if (!(await lstat(path)).isFile()) throw new Error('Expected an entry file')
    const paper = await readJson(path, null)
    if (paper?.id !== name.slice(0, -5) || !validDigest(paper.revision) || typeof paper.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(paper.updatedAt))) {
      throw new Error(`Invalid Academic Gallery entry: ${name}`)
    }
    return {
      id: paper.id,
      revision: paper.revision,
      history: Array.isArray(paper.history) ? paper.history.filter(validDigest) : [],
      title: shortText(paper.title, 300, 'Title'),
      englishTitle: typeof paper.englishTitle === 'string' ? paper.englishTitle : undefined,
      summary: typeof paper.summary === 'string' ? paper.summary : undefined,
      source: paperSource(paper.source).url,
      pages: Number.isSafeInteger(paper.pages) && paper.pages > 0 ? paper.pages : undefined,
      cover: paper.cover === true,
      updatedAt: paper.updatedAt,
    }
  }
  const papers = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name =>
    readEntry(name).catch(error => {
      onInvalid(name, error)
      return null
    })))
  return papers.filter(Boolean).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
}

async function directoryBytes(path) {
  let bytes = 0
  for (const name of await readdir(path)) {
    const file = join(path, name)
    const stats = await lstat(file)
    bytes += stats.isDirectory() ? await directoryBytes(file) : stats.size
  }
  return bytes
}

export async function galleryStorage(root = galleryRoot()) {
  const invalid = []
  const papers = await listPapers(root, name => invalid.push(name))
  const sites = join(root, 'sites')
  const revisions = []
  const directory = await lstat(sites).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (directory && !directory.isDirectory()) throw new Error('The gallery sites path must be a directory.')
  for (const revision of directory ? await readdir(sites) : []) {
    if (!validDigest(revision)) continue
    const path = join(sites, revision)
    if (!(await lstat(path)).isDirectory()) continue
    const current = papers.filter(paper => paper.revision === revision).map(paper => paper.title)
    const previous = papers.filter(paper => paper.history.includes(revision)).map(paper => paper.title)
    revisions.push({ revision, current, previous, bytes: await directoryBytes(path) })
  }
  return { invalid, revisions, bytes: revisions.reduce((total, item) => total + item.bytes, 0) }
}

export async function removeRevision(root, revision, confirmation) {
  if (!validDigest(revision) || confirmation !== revision) throw new Error('Confirm the exact revision digest.')
  return editLibrary(root, async () => {
    const { invalid, revisions } = await galleryStorage(root)
    if (invalid.length) throw new Error('Repair invalid gallery entries before removing revisions.')
    const selected = revisions.find(item => item.revision === revision)
    if (!selected || selected.current.length) throw new Error('Choose an existing revision that is not in use.')
    await rm(join(root, 'sites', revision), { recursive: true })
    return selected
  })
}
