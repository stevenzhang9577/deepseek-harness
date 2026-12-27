/** Native Codex project lookup, creation, and selection of an existing local working directory. */
import { lstat, mkdir, opendir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { z } from 'zod'
import { key } from '../core/ids.ts'
import type { ManagedProjectChoice } from './contracts.ts'
import { LocalError } from './native.ts'

const projectValue = z.object({ id: z.string().min(1), name: z.string(),
  roots: z.array(z.object({ path: z.string() })).transform(roots => roots.map(root => root.path)) })
const projectPage = z.object({ data: z.array(projectValue), nextCursor: z.string().min(1).nullish() })
const projectResponse = z.object({ project: projectValue })
/** Native project metadata or a desktop project with verified native identity. */
export type CodexProject = z.infer<typeof projectValue>

/**
 * Normalize project names for lookup across Desktop and the App Server.
 * @param name - Display name.
 * @returns Case-insensitive lookup key.
 */
export const foldedProjectName = (name: string): string => name.trim().normalize('NFKC').toLowerCase()

/**
 * Read every page in the App Server's project order.
 * @param peer - Initialized App Server connection.
 * @param signal - Project operation lifetime.
 * @returns Native project identities, names and registered root paths.
 */
export async function listCodexProjects(peer: JsonRpcLineTransport, signal: AbortSignal): Promise<CodexProject[]> {
  const projects = new Map<string, CodexProject>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = projectPage.parse(await peer.request('project/list', cursor === undefined ? {} : { cursor }, signal))
    for (const project of page.data) projects.set(project.id, project)
    cursor = page.nextCursor ?? undefined
    if (cursor !== undefined) {
      if (cursors.has(cursor)) throw new LocalError('projectUnavailable')
      cursors.add(cursor)
    }
  } while (cursor !== undefined)
  return [...projects.values()]
}

function byName(projects: CodexProject[], folded: string): CodexProject | undefined {
  const matches = projects.filter(project => foldedProjectName(project.name) === folded)
  if (matches.length > 1) throw new LocalError('projectAmbiguous')
  return matches[0]
}

/**
 * Check a native project root or previously selected workspace on the local filesystem.
 * @param path - Directory to resolve.
 * @returns Its canonical absolute path if it exists and can be resolved.
 */
export async function existingCodexDirectory(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return undefined
  try {
    const cwd = await realpath(path)
    return (await stat(cwd)).isDirectory() ? cwd : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'ELOOP') return undefined
    throw new LocalError('badDirectory', error)
  }
}

async function managedDirectory(base: string, component: string, signal: AbortSignal, matchDisplayName = false): Promise<string> {
  signal.throwIfAborted()
  if (!isAbsolute(base)) throw new LocalError('badDirectory')
  try {
    await mkdir(base, { recursive: true, mode: 0o700 })
    if (!(await lstat(base)).isDirectory()) throw new LocalError('badDirectory')
    const parent = await realpath(base)
    let existing: string | undefined
    if (matchDisplayName) {
      const folded = foldedProjectName(component)
      for await (const entry of await opendir(parent)) {
        if (foldedProjectName(entry.name) !== folded) continue
        if (existing !== undefined) throw new LocalError('projectAmbiguous')
        existing = entry.name
      }
    }
    const path = join(parent, existing ?? component)
    await mkdir(path, { recursive: true, mode: 0o700 })
    const cwd = await realpath(path)
    if (!(await lstat(path)).isDirectory() || dirname(cwd) !== parent) throw new LocalError('badDirectory')
    return cwd
  } catch (error) {
    throw error instanceof LocalError ? error : new LocalError('badDirectory', error)
  }
}

/**
 * Create a workspace whose basename Codex Desktop can use as its visible project name.
 * @param base - Managed project parent directory.
 * @param name - Owner's requested display name.
 * @param registered - Canonical folders already registered in Desktop.
 * @param signal - Caller lifetime.
 * @returns A registered or empty canonical directory beneath the managed parent.
 */
export async function desktopWorkspace(base: string, name: string, registered: readonly string[], signal: AbortSignal): Promise<string> {
  const display = name.trim().normalize('NFC')
  const safe = display.replace(/[\\/:*?"<>|\p{Cc}]+/gu, '-').replace(/^[. -]+|[. -]+$/gu, '')
  let component = ''
  for (const character of safe) {
    if (Buffer.byteLength(component + character) > 240) break
    component += character
  }
  if (!component) throw new LocalError('badDirectory')
  // Keep the same visible basename for a lossy normalization without reusing another name's workspace.
  const parent = component === display ? base : await managedDirectory(base, `project-${key(foldedProjectName(display))}`, signal)
  const cwd = await managedDirectory(parent, component, signal, true)
  if (registered.includes(cwd)) return cwd
  try {
    const directory = await opendir(cwd)
    try {
      if (await directory.read() !== null) throw new LocalError('badDirectory')
    } finally { await directory.close() }
  } catch (error) {
    throw error instanceof LocalError ? error : new LocalError('badDirectory', error)
  }
  return cwd
}

/**
 * Recover the backend assignment with the idempotency key generated by Codex Desktop itself.
 * @param peer - Initialized local App Server connection.
 * @param desktop - Registered desktop ID, visible name and roots.
 * @param signal - Caller lifetime.
 * @returns The server's canonical project, including its actual roots.
 */
export async function bindDesktopProject(peer: JsonRpcLineTransport, desktop: CodexProject, signal: AbortSignal): Promise<CodexProject> {
  return projectResponse.parse(await peer.request('project/create', {
    idempotencyKey: desktop.id, name: desktop.name, roots: desktop.roots.map(path => ({ path })),
  }, signal)).project
}

async function projectDirectory(project: CodexProject, preferred: string | undefined, base: string, signal: AbortSignal): Promise<string> {
  if (!project.roots.length && preferred === undefined)
    return managedDirectory(base, `project-${key(project.id)}`, signal)
  let selected: string | undefined
  for (const path of project.roots) {
    const cwd = await existingCodexDirectory(path)
    if (cwd === undefined || (preferred !== undefined && cwd !== preferred)) continue
    if (preferred !== undefined) return cwd
    if (selected !== undefined && selected !== cwd) throw new LocalError('projectAmbiguous')
    selected = cwd
  }
  if (selected !== undefined) return selected
  throw new LocalError('badDirectory')
}

/**
 * Resolve an exact project or create it once under its case-insensitive name. The server assigns its ID.
 * @param peer - Initialized App Server connection.
 * @param choice - An existing ID and optional registered root, or a name and optional existing directory.
 * @param base - Parent directory for new managed workspaces.
 * @param signal - Project operation lifetime.
 * @param rootlessBase - Stable parent directory for projects with no registered roots.
 * @returns The verified native identity and a canonical local working directory.
 */
export async function resolveCodexProject(peer: JsonRpcLineTransport, choice: ManagedProjectChoice, base: string,
  signal: AbortSignal, rootlessBase = base): Promise<{ id: string; name: string; cwd: string }> {
  const path = 'id' in choice ? choice.root : choice.directory
  const preferred = path === undefined ? undefined : await existingCodexDirectory(path)
  if (path !== undefined && preferred === undefined) throw new LocalError('badDirectory')
  let project: CodexProject
  if ('id' in choice) {
    project = projectResponse.parse(await peer.request('project/read', { projectId: choice.id }, signal)).project
    if (project.id !== choice.id) throw new LocalError('projectUnavailable')
  } else {
    const name = choice.name.trim()
    const folded = foldedProjectName(name)
    const known = byName(await listCodexProjects(peer, signal), folded)
    if (known) project = known
    else {
      const idempotencyKey = key('dsh-superagent-project', folded)
      const slug = Array.from(folded.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/gu, '')).slice(0, 32).join('') || 'project'
      const cwd = preferred ?? await managedDirectory(base, `${slug}-${idempotencyKey.slice(0, 12)}`, signal)
      const created = projectResponse.parse(await peer.request('project/create', { name, idempotencyKey, roots: [{ path: cwd }] }, signal)).project
      const visible = byName(await listCodexProjects(peer, signal), folded)
      if (visible?.id !== created.id || foldedProjectName(created.name) !== folded) throw new LocalError('projectUnavailable')
      project = visible
    }
  }
  const cwd = await projectDirectory(project, preferred, rootlessBase, signal)
  signal.throwIfAborted()
  return { id: project.id, name: project.name, cwd }
}
