/** Codex Desktop owns folder trust, its visible project directory and its legacy-to-server ID assignments. */
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { desktopWorkspace, existingCodexDirectory, foldedProjectName, type CodexProject } from './codex-projects.ts'
import type { ManagedProjectChoice } from './contracts.ts'
import { LocalError } from './native.ts'

const projection = `(. ["app-server-project-id-by-legacy-project-id-by-host"] // {}) as $hosts |
  (. ["local-projects"] // {}) | to_entries | map(.key as $id | .value |
    if .id == $id then {id, name, roots: .rootPaths, nativeIds: ([$hosts[] | .[$id] // empty] | unique)}
    else error("Invalid desktop project identity") end)`
const rowsValue = z.array(z.object({ id: z.string().min(1), name: z.string(),
  roots: z.array(z.string()), nativeIds: z.array(z.string().min(1)) }))
type DesktopRow = z.infer<typeof rowsValue>[number]
type Bound = { id: string; name: string; cwd: string }
const desktopSettings = z.object({ key: z.string(), value: z.string() })
const desktopProjects = z.record(z.string(), z.object({ id: z.string().min(1), name: z.string(), rootPaths: z.array(z.string()) }))
const desktopMappings = z.record(z.string(), z.record(z.string(), z.string().min(1)))

function sqliteProjectRows(path: string): DesktopRow[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db.prepare(`SELECT key, value FROM settings WHERE scope = 'global'
      AND key IN ('local-projects', 'app-server-project-id-by-legacy-project-id-by-host')`).all()
    const values = new Map(rows.map((raw) => {
      const { key, value } = desktopSettings.parse(raw)
      return [key, value] as const
    }))
    const projects = desktopProjects.parse(JSON.parse(values.get('local-projects') ?? '{}'))
    const hosts = Object.values(desktopMappings.parse(JSON.parse(values.get('app-server-project-id-by-legacy-project-id-by-host') ?? '{}')))
    return Object.entries(projects).map(([id, project]) => {
      if (project.id !== id) throw new LocalError('projectUnavailable')
      const nativeIds = hosts.map(host => Object.hasOwn(host, id) ? host[id] : undefined).filter(nativeId => nativeId !== undefined)
      return { id, name: project.name, roots: project.rootPaths, nativeIds: [...new Set(nativeIds)] }
    })
  } finally { db.close() }
}

interface NativeProjects {
  list(signal: AbortSignal): Promise<CodexProject[]>
  bind(desktop: CodexProject, signal: AbortSignal): Promise<CodexProject>
}

async function canonicalRoots<Row extends CodexProject>(row: Row): Promise<Row> {
  const roots = await Promise.all(row.roots.map(existingCodexDirectory))
  return { ...row, roots: [...new Set(roots.filter(path => path !== undefined))] }
}

function unique<Value>(values: Value[]): Value | undefined {
  if (values.length > 1) throw new LocalError('projectAmbiguous')
  return values[0]
}

function chooseRoot(project: CodexProject, preferred: string | undefined): string {
  const root = unique(project.roots.filter(path => preferred === undefined || path === preferred))
  if (!root) throw new LocalError('badDirectory')
  return root
}

/** Matches Desktop's registered folders to the currently selected local App Server before starting managed threads. */
export class DesktopCodexProjects {
  private readonly recovered = new Map<string, string>()
  private readonly allocating = new Map<string, Promise<string>>()
  private cache: { revision: string; rows: DesktopRow[] } | undefined
  private pending: { cwd: string; opened: Promise<void>; expires: AbortSignal } | undefined
  private readonly path: string
  private readonly sqlitePath: string

  /**
   * @param runtime - Managed local subprocess owner.
   * @param native - Local App Server project operations.
   * @param home - Desktop's Codex home.
   */
  constructor(private readonly runtime: Pick<SubprocessRuntime, 'spawn'>, private readonly native: NativeProjects,
    home = join(homedir(), '.codex')) {
    this.path = join(home, '.codex-global-state.json')
    this.sqlitePath = join(home, '.codex-global-state.sqlite')
  }

  private async metadata(signal: AbortSignal): Promise<DesktopRow[]> {
    signal.throwIfAborted()
    try {
      const sqlite = await stat(this.sqlitePath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      signal.throwIfAborted()
      // Desktop can commit changes to the WAL without updating the main database's timestamp.
      if (sqlite?.isFile()) return sqliteProjectRows(this.sqlitePath)
      if (sqlite) throw new LocalError('projectUnavailable')
      const file = await stat(this.path, { bigint: true }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (!file) return []
      if (!file.isFile()) throw new LocalError('projectUnavailable')
      const revision = `${file.ino}:${file.size}:${file.mtimeNs}`
      if (this.cache?.revision === revision) return this.cache.rows
      // The Host receives only project display fields and the IDs associated with registered projects.
      const child = this.runtime.spawn({ argv: ['/usr/bin/jq', '-ce', projection, this.path], cwd: homedir(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), graceMs: 500,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4 * 1024 * 1024 }, stderr: 'pipe' } })
      child.stderr?.resume()
      const exit = await child.done
      const output = child.collected.stdout?.readFrom(0)
      if (exit.exitCode !== 0 || !output || output.lossy) throw new LocalError('projectUnavailable')
      const rows = rowsValue.parse(JSON.parse(output.text))
      this.cache = { revision, rows }
      return rows
    } catch (error) {
      signal.throwIfAborted()
      throw error instanceof LocalError ? error : new LocalError('projectUnavailable', error)
    }
  }

  private async desktopRows(signal: AbortSignal): Promise<DesktopRow[]> {
    return Promise.all((await this.metadata(signal)).map(canonicalRoots))
  }

  private async nativeRows(signal: AbortSignal): Promise<CodexProject[]> {
    return Promise.all((await this.native.list(signal)).map(canonicalRoots))
  }

  private mapped(row: DesktopRow, native: CodexProject[]): CodexProject[] {
    const mapped = native.filter(project => row.nativeIds.includes(project.id))
    return mapped.length ? mapped : native.filter(project => project.id === this.recovered.get(row.id))
  }

  private visibleProject(row: DesktopRow, rows: DesktopRow[], native: CodexProject[]): CodexProject | undefined {
    const [match, next] = this.mapped(row, native).filter(project => project.roots.some(path => row.roots.includes(path)))
    if (!match || next) return undefined
    const roots = row.roots.filter(path => match.roots.includes(path)
      && !rows.some(other => other.id !== row.id && other.roots.includes(path)))
    return roots.length ? { id: match.id, name: row.name, roots } : undefined
  }

  private workspace(base: string, name: string, rows: DesktopRow[], signal: AbortSignal): Promise<string> {
    const key = JSON.stringify([base, foldedProjectName(name)])
    const running = this.allocating.get(key)
    if (running) return running
    const allocation = desktopWorkspace(base, name, rows.flatMap(row => row.roots), signal)
      .finally(() => { this.allocating.delete(key) })
    this.allocating.set(key, allocation)
    return allocation
  }

  /**
   * List projects with an unambiguous Desktop folder and native assignment.
   * @param signal - Caller lifetime.
   * @returns Native IDs and usable roots of projects registered in Desktop.
   */
  async projects(signal: AbortSignal): Promise<CodexProject[]> {
    const [rows, native] = await Promise.all([this.desktopRows(signal), this.nativeRows(signal)])
    return rows.flatMap(row => this.visibleProject(row, rows, native) ?? [])
  }

  private async open(cwd: string, signal: AbortSignal): Promise<void> {
    const url = new URL('codex://threads/new')
    url.searchParams.set('path', cwd)
    try {
      const child = this.runtime.spawn({ argv: ['/usr/bin/open', '-b', 'com.openai.codex', url.href], cwd,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), graceMs: 500,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } })
      child.stdout?.resume()
      child.stderr?.resume()
      if ((await child.done).exitCode !== 0) throw new LocalError('codexOpenFailed')
    } catch (error) {
      signal.throwIfAborted()
      throw error instanceof LocalError ? error : new LocalError('codexOpenFailed', error)
    }
  }

  private async register(cwd: string, signal: AbortSignal, beforeOpen?: () => void): Promise<DesktopRow> {
    const rows = await this.desktopRows(signal)
    const prior = this.pending
    if (prior && (prior.expires.aborted || rows.some(row => row.roots.includes(prior.cwd)))) this.pending = undefined
    const registered = unique(rows.filter(row => row.roots.includes(cwd)))
    if (registered) return registered
    beforeOpen?.()
    if (this.pending && this.pending.cwd !== cwd) throw new LocalError('desktopProjectPending')
    if (!this.pending) {
      const opening = { cwd, opened: this.open(cwd, signal), expires: AbortSignal.timeout(20_000) }
      this.pending = opening
      void opening.opened.catch(() => { if (this.pending === opening) this.pending = undefined })
    }
    const pending = this.pending
    await pending.opened
    const waiting = AbortSignal.any([signal, pending.expires])
    try {
      while (true) {
        const found = unique((await this.desktopRows(waiting)).filter(row => row.roots.includes(cwd)))
        if (found) {
          if (this.pending === pending) this.pending = undefined
          return found
        }
        await delay(350, undefined, { signal: waiting })
      }
    } catch (error) {
      signal.throwIfAborted()
      if (pending.expires.aborted) {
        if (this.pending === pending) this.pending = undefined
        throw new LocalError('desktopProjectPending')
      }
      throw error
    }
  }

  private async assignment(row: DesktopRow, cwd: string, native: CodexProject[], signal: AbortSignal): Promise<Bound> {
    const mapped = this.mapped(row, native)
    let selected = unique(mapped.filter(project => project.roots.includes(cwd)))
    if (!selected) {
      if (mapped.length) throw new LocalError('projectUnavailable')
      selected = await canonicalRoots(await this.native.bind(row, signal))
      if (!selected.roots.includes(cwd)) throw new LocalError('projectUnavailable')
      this.recovered.set(row.id, selected.id)
    }
    return { id: selected.id, name: row.name, cwd }
  }

  /**
   * Register the folder in Desktop before obtaining the corresponding App Server ID.
   * @param choice - Existing project ID or requested visible name, with an optional folder.
   * @param base - Parent for managed folders.
   * @param signal - Caller lifetime.
   * @param beforeOpen - Commit any pending owner request before opening or waiting for desktop registration.
   * @returns Desktop's actual display name, working directory and verified native ID.
   */
  async resolve(choice: ManagedProjectChoice, base: string, signal: AbortSignal, beforeOpen?: () => void): Promise<Bound> {
    const path = 'id' in choice ? choice.root : choice.directory
    const preferred = path === undefined ? undefined : await existingCodexDirectory(path)
    if (path !== undefined && !preferred) throw new LocalError('badDirectory')
    const [rows, native] = await Promise.all([this.desktopRows(signal), this.nativeRows(signal)])
    const row = unique(rows.filter(item => 'id' in choice ? item.id === choice.id || this.mapped(item, native).some(project => project.id === choice.id)
      : foldedProjectName(item.name) === foldedProjectName(choice.name)))
    let cwd: string
    if (row) {
      const project = preferred === undefined ? this.visibleProject(row, rows, native) ?? row : row
      cwd = chooseRoot(project, preferred)
    } else if ('name' in choice && preferred) cwd = preferred
    else {
      const bare = unique(native.filter(item => 'id' in choice ? item.id === choice.id
        : foldedProjectName(item.name) === foldedProjectName(choice.name)))
      if (bare) cwd = chooseRoot(bare, preferred)
      else if ('name' in choice) cwd = await this.workspace(base, choice.name, rows, signal)
      else throw new LocalError('projectUnavailable')
    }
    const owner = unique(rows.filter(item => item.roots.includes(cwd)))
    if (owner) {
      if ('id' in choice && choice.id !== owner.id && !this.mapped(owner, native)
        .some(project => project.id === choice.id && project.roots.includes(cwd))) throw new LocalError('projectUnavailable')
      return this.assignment(owner, cwd, native, signal)
    }
    const registered = await this.register(cwd, signal, beforeOpen)
    return this.assignment(registered, cwd, await this.nativeRows(signal), signal)
  }

  /**
   * Reject a changed project assignment before opening its thread.
   * @param id - Expected backend assignment.
   * @param cwd - Selected working folder.
   * @param signal - Caller lifetime.
   */
  async verify(id: string, cwd: string, signal: AbortSignal): Promise<void> {
    const [rows, native] = await Promise.all([this.desktopRows(signal), this.nativeRows(signal)])
    const row = unique(rows.filter(item => item.roots.includes(cwd)))
    if (!row || (await this.assignment(row, cwd, native, signal)).id !== id) throw new LocalError('projectUnavailable')
  }
}
