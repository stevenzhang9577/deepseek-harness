/** Codex Desktop project registration with isolated registries and a recorded Launch Services command. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { expect, it, onTestFinished, vi } from 'vitest'
import { desktopWorkspace, type CodexProject } from '../src/local/codex-projects.ts'
import { DesktopCodexProjects } from '../src/local/desktop-projects.ts'

type Row = { id: string; name: string; rootPaths: string[] }
type Hosts = Record<string, Record<string, string>>
const signal = new AbortController().signal

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-codex-desktop-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'native'), base = join(root, 'workspaces'), state = join(home, '.codex-global-state.json')
  await mkdir(home)
  let rows: Row[] = [], hosts: Hosts = {}
  const store = async (entries: Row[], mappings: Hosts) => {
    rows = entries; hosts = mappings
    await writeFile(state, JSON.stringify({ 'private-history': ['excluded sentinel'],
      'local-projects': Object.fromEntries(rows.map(row => [row.id, row])), 'app-server-project-id-by-legacy-project-id-by-host': hosts }))
  }
  await store([], {})
  const projects: CodexProject[] = []
  const open = vi.fn<(cwd: string) => Promise<void>>(async () => {})
  const native = { list: vi.fn(async () => projects), bind: vi.fn(async (row: CodexProject) => {
    const project = { ...row, id: 'bound-' + row.id }
    projects.push(project)
    return project
  }) }
  const reads: string[] = []
  const spawn = vi.fn<SubprocessRuntime['spawn']>((spec) => {
    let text = ''
    const done = (async () => {
      if (spec.argv[0] === '/usr/bin/open') {
        const link = new URL(String(spec.argv[3]))
        expect(spec.argv.slice(0, 3)).toEqual(['/usr/bin/open', '-b', 'com.openai.codex'])
        expect([link.protocol, link.hostname, link.pathname]).toEqual(['codex:', 'threads', '/new'])
        expect(link.searchParams.get('path')).toBe(spec.cwd)
        await open(spec.cwd)
      } else {
        expect(spec.argv[0]).toBe('/usr/bin/jq')
        expect(spec.argv[3]).toBe(state)
        if (existsSync('/usr/bin/jq')) text = execFileSync('/usr/bin/jq', [...spec.argv.slice(1)], { encoding: 'utf8' })
        else text = JSON.stringify(rows.map(row => ({ id: row.id, name: row.name, roots: row.rootPaths,
          nativeIds: Object.values(hosts).flatMap(host => host[row.id] ? [host[row.id]] : []) })))
        reads.push(text)
      }
      return { exitCode: 0, signal: null }
    })()
    return { stdin: undefined, stdout: undefined, stderr: undefined, control: undefined, done,
      collected: { stdout: { readFrom: () => ({ text, lossy: false, nextOffset: Buffer.byteLength(text) }) } },
      terminate() {}, waitForExit: async () => { await done; return true } }
  })
  const adapter = new DesktopCodexProjects({ spawn }, native, home)
  return { root, home, base, state, store, projects, native, open, spawn, reads, adapter }
}

it('lists and resolves a registered project on its actual host mapping without opening Desktop or creating a project', async () => {
  const f = await fixture(), cwd = join(f.root, 'folder with space')
  await mkdir(cwd)
  const selected = { id: 'desktop-id', name: '桌面实际显示名', rootPaths: [cwd] }
  await f.store([selected], { 'remote:test': { 'desktop-id': 'unrelated' }, 'device:unpredictable': { 'desktop-id': 'right' } })
  f.projects.push({ id: 'unrelated', name: 'Remote', roots: [f.home] }, { id: 'right', name: 'Backend label', roots: [cwd] },
    { id: 'bare', name: 'Backend only', roots: [cwd] })
  const stateBefore = readFileSync(f.state)
  await expect(f.adapter.projects(signal)).resolves.toEqual([{ id: 'right', name: selected.name, roots: [cwd] }])
  for (const choice of [{ id: 'right' }, { id: 'desktop-id' }, { name: selected.name }, { name: 'Requested label', directory: cwd }])
    await expect(f.adapter.resolve(choice, f.base, signal)).resolves.toEqual({ id: 'right', name: selected.name, cwd })
  await expect(f.adapter.verify('right', cwd, signal)).resolves.toBeUndefined()
  await expect(f.adapter.verify('bare', cwd, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  await expect(f.adapter.resolve({ id: 'unrelated' }, f.base, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(f.open).not.toHaveBeenCalled()
  expect(f.native.bind).not.toHaveBeenCalled()
  expect(f.reads.join('')).not.toContain('excluded sentinel')
  expect(readFileSync(f.state)).toEqual(stateBefore)
  await f.store([{ ...selected, rootPaths: [f.home] }], { original: { 'desktop-id': 'right' }, other: { 'desktop-id': 'unrelated' } })
  await expect(f.adapter.resolve({ id: 'right' }, f.base, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  await expect(f.adapter.resolve({ id: 'unrelated' }, f.base, signal)).resolves.toMatchObject({ id: 'unrelated', cwd: f.home })
})

it('prefers the current global SQLite directory to stale JSON and sees projects registered in the WAL', async () => {
  const f = await fixture(), cwd = join(f.root, 'New desktop project'), old = join(f.root, 'Retired project')
  await Promise.all([mkdir(cwd), mkdir(old)])
  await f.store([{ id: 'old', name: 'Retired', rootPaths: [old] }], { local: { old: 'old-native' } })
  f.projects.push({ id: 'old-native', name: 'Retired', roots: [old] }, { id: 'new-native', name: 'Backend label', roots: [cwd] })
  const db = new DatabaseSync(join(f.home, '.codex-global-state.sqlite'))
  try {
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;`)
    const save = db.prepare('INSERT INTO settings VALUES (?, ?, ?)')
    save.run('other', 'local-projects', 'invalid')
    save.run('global', 'unrelated', 'invalid')
    await expect(f.adapter.projects(signal)).resolves.toEqual([])
    save.run('global', 'local-projects', JSON.stringify({ registered: { id: 'registered', name: 'Desktop name', rootPaths: [cwd] } }))
    save.run('global', 'app-server-project-id-by-legacy-project-id-by-host', JSON.stringify({ local: { registered: 'new-native' } }))
    await expect(f.adapter.projects(signal)).resolves.toEqual([{ id: 'new-native', name: 'Desktop name', roots: [cwd] }])
    await expect(f.adapter.resolve({ name: 'Desktop name' }, f.base, signal)).resolves.toEqual({ id: 'new-native', name: 'Desktop name', cwd })
    expect(f.spawn).not.toHaveBeenCalled()
    expect(f.native.bind).not.toHaveBeenCalled()
  } finally { db.close() }
})

it('opens an unregistered backend directory once and adopts the ID assigned through Desktop', async () => {
  const f = await fixture(), cwd = join(f.root, '真实项目 & 数据 #1')
  await mkdir(cwd)
  f.projects.push({ id: 'orphan', name: '旧后端名', roots: [cwd] })
  await expect(f.adapter.projects(signal)).resolves.toEqual([])
  const beforeOpen = vi.fn()
  await expect(f.adapter.resolve({ id: 'orphan' }, f.base, signal, () => { throw new Error('Cannot save batch') }))
    .rejects.toThrow('Cannot save batch')
  expect(f.open).not.toHaveBeenCalled()
  const waiting = Promise.withResolvers<undefined>(), trusted = Promise.withResolvers<undefined>()
  f.open.mockImplementation(async () => { expect(beforeOpen).toHaveBeenCalledOnce(); waiting.resolve(undefined); await trusted.promise })
  const first = f.adapter.resolve({ id: 'orphan' }, f.base, signal, beforeOpen)
  await waiting.promise
  const second = f.adapter.resolve({ name: '新用户标签', directory: cwd }, f.base, signal)
  await expect(f.adapter.resolve({ name: 'Another pending project' }, f.base, signal)).rejects.toMatchObject({ reason: 'desktopProjectPending' })
  expect(f.native.bind).not.toHaveBeenCalled()
  expect(f.open).toHaveBeenCalledExactlyOnceWith(cwd)
  f.projects.push({ id: 'actual-server', name: 'Any backend label', roots: [cwd] })
  await f.store([{ id: 'actual-desktop', name: basename(cwd), rootPaths: [cwd] }], { arbitrary: { 'actual-desktop': 'actual-server' } })
  trusted.resolve(undefined)
  for (const request of [first, second]) await expect(request).resolves.toEqual({ id: 'actual-server', name: basename(cwd), cwd })
  expect(f.native.bind).not.toHaveBeenCalled()
  expect(f.open).toHaveBeenCalledOnce()
})

it('uses the registered legacy ID and real root when Desktop has not yet populated its backend mapping', async () => {
  const f = await fixture(), cwd = join(f.base, '分析 Project')
  f.open.mockImplementation(async (opened) => {
    expect(opened).toBe(cwd)
    expect(f.native.bind).not.toHaveBeenCalled()
    await f.store([{ id: 'desktop-generated', name: basename(cwd), rootPaths: [cwd] }], {})
  })
  await expect(f.adapter.resolve({ name: '分析 Project' }, f.base, signal))
    .resolves.toEqual({ id: 'bound-desktop-generated', name: '分析 Project', cwd })
  expect(f.native.bind.mock.calls[0]?.[0]).toMatchObject({ id: 'desktop-generated', name: '分析 Project', roots: [cwd] })
  await expect(f.adapter.verify('bound-desktop-generated', cwd, signal)).resolves.toBeUndefined()
  expect(f.native.bind).toHaveBeenCalledOnce()
  expect(f.open).toHaveBeenCalledOnce()
})

it('opens the only root listed for a Desktop project when the server has a subset of its folders', async () => {
  const { root, base, store, projects, adapter, native, open } = await fixture()
  const active = join(root, 'active'), other = join(root, 'other')
  await Promise.all([mkdir(active), mkdir(other)])
  await store([{ id: 'desk', name: 'Multi', rootPaths: [other, active] }], { local: { desk: 'server' } })
  projects.push({ id: 'server', name: 'Multi', roots: [active] })
  await expect(adapter.projects(signal)).resolves.toEqual([{ id: 'server', name: 'Multi', roots: [active] }])
  await expect(adapter.resolve({ id: 'server' }, base, signal)).resolves.toEqual({ id: 'server', name: 'Multi', cwd: active })
  await expect(adapter.resolve({ id: 'server', root: other }, base, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(native.bind).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it('rejects ambiguous root ownership and resolves multi-root projects only with a selected root', async () => {
  const f = await fixture(), left = join(f.root, 'left'), right = join(f.root, 'right'), alias = join(f.root, 'alias')
  await Promise.all([mkdir(left), mkdir(right)])
  await symlink(left, alias, 'junction')
  const row = { id: 'desk', name: 'Multi', rootPaths: [left, alias, right] }
  await f.store([row], { scope: { desk: 'server' } })
  f.projects.push({ id: 'server', name: 'Multi', roots: [left, right] })
  await expect(f.adapter.resolve({ id: 'server' }, f.base, signal)).rejects.toMatchObject({ reason: 'projectAmbiguous' })
  await expect(f.adapter.resolve({ id: 'desk', root: alias }, f.base, signal)).resolves.toMatchObject({ id: 'server', cwd: left })
  await f.store([row, { id: 'second', name: 'Other', rootPaths: [alias] }], { scope: { desk: 'server', second: 'other' } })
  await expect(f.adapter.resolve({ id: 'desk', root: left }, f.base, signal)).rejects.toMatchObject({ reason: 'projectAmbiguous' })
  await expect(f.adapter.verify('server', left, signal)).rejects.toMatchObject({ reason: 'projectAmbiguous' })
  expect(f.open).not.toHaveBeenCalled()
})

it('rejects a mismatched backend mapping or idempotency receipt before opening a thread', async () => {
  const f = await fixture(), cwd = f.root
  const row = { id: 'desk', name: 'Desktop', rootPaths: [cwd] }
  await f.store([row], { scope: { desk: 'wrong' } })
  f.projects.push({ id: 'wrong', name: 'Desktop', roots: [f.home] })
  await expect(f.adapter.verify('wrong', cwd, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
  expect(f.native.bind).not.toHaveBeenCalled()
  await f.store([row], {})
  f.native.bind.mockResolvedValue({ id: 'wrong', name: 'Wrong', roots: [f.home] })
  await expect(f.adapter.resolve({ name: 'Desktop' }, f.base, signal)).rejects.toMatchObject({ reason: 'projectUnavailable' })
})

it('keeps a readable basename, reuses empty managed directories and refuses unrelated content or a symlink', async () => {
  const f = await fixture()
  const cwd = await desktopWorkspace(f.base, '原始名字 & Notes', [], signal)
  expect(cwd).toBe(join(f.base, '原始名字 & Notes'))
  await expect(desktopWorkspace(f.base, '原始名字 & Notes', [], signal)).resolves.toBe(cwd)
  await expect(desktopWorkspace(f.base, '原始名字 & NOTES', [], signal)).resolves.toBe(cwd)
  await writeFile(join(cwd, 'unrelated'), 'keep')
  await expect(f.adapter.resolve({ name: '原始名字 & Notes' }, f.base, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
  await symlink(f.home, join(f.base, 'alias'), 'junction')
  await expect(f.adapter.resolve({ name: 'alias' }, f.base, signal)).rejects.toMatchObject({ reason: 'badDirectory' })
  const lossy = await desktopWorkspace(f.base, '../研究///计划:*?', [], signal)
  expect(basename(lossy)).toBe('研究-计划')
  expect(dirname(dirname(lossy))).toBe(f.base)
  expect(await desktopWorkspace(f.base, '../研究///计划:*?', [], signal)).toBe(lossy)
  expect(await desktopWorkspace(f.base, '研究-计划', [], signal)).not.toBe(lossy)
  expect(readFileSync(join(cwd, 'unrelated'), 'utf8')).toBe('keep')
  expect(f.open).not.toHaveBeenCalled()
})

it('releases a timed-out folder confirmation and lets a deliberate retry reopen the original folder', async () => {
  const f = await fixture(), leases: AbortController[] = []
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== 20_000) return timeout(ms)
    const lease = new AbortController()
    leases.push(lease)
    return lease.signal
  })
  onTestFinished(() => { clock.mockRestore() })
  const opened = Promise.withResolvers<undefined>()
  f.open.mockImplementation(async () => { opened.resolve(undefined) })
  const request = f.adapter.resolve({ name: 'Pending' }, f.base, signal)
  const rejected = expect(request).rejects.toMatchObject({ reason: 'desktopProjectPending' })
  await opened.promise
  leases[0]?.abort()
  await rejected
  expect(f.native.bind).not.toHaveBeenCalled()
  f.open.mockImplementation(async cwd => f.store([{ id: 'desk', name: basename(cwd), rootPaths: [cwd] }], {}))
  await expect(f.adapter.resolve({ name: 'Pending' }, f.base, signal)).resolves.toMatchObject({ id: 'bound-desk' })
  expect(f.open.mock.calls).toEqual([[join(f.base, 'Pending')], [join(f.base, 'Pending')]])
  f.open.mockImplementation(async cwd => f.store([{ id: 'next', name: basename(cwd), rootPaths: [cwd] }], {}))
  await expect(f.adapter.resolve({ name: 'Next' }, f.base, signal)).resolves.toMatchObject({ id: 'bound-next' })
})
