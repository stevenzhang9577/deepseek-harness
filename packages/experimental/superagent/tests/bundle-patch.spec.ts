/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { matching } from './fixtures/matching.ts'
import { requireValue } from '../src/core/errors.ts'
import { join } from 'node:path'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { expect, it } from 'vitest'
import { ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

type Row = ReturnType<typeof composeEntries>[number]
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
function patched(): Row[] {
  const patches = loadOverlayPatches('dsh-superagent test', join(import.meta.dirname, '..', 'cordis.patch.yml'))
  return composeEntries([patches])
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] =>
  rows.flatMap(row => [row, ...(Array.isArray(row.config) ? flat(row.config) : [])])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) =>
  requireValue(rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] }).find(config => config?.id === id))

it('keeps the supervisor tool-free at composition and gives local read tasks only filesystem reading tools', () => {
  const rows = patched()
  const tools = (preset: string) => flat(presetOf(rows, preset).plugins)
    .filter(row => row.name?.startsWith('@deepseek-ai/dsh-tool-')).map(row => row.name)
  expect(tools('dsh-superagent-chat')).toEqual([])
  expect(tools('dsh-superagent-read')).toEqual(['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'])
  expect(tools('dsh-superagent-assistant')).toContain('@deepseek-ai/dsh-tool-subagent')
})

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', () => {
  const rows = patched()
  expect(rows.map(row => row.id)).toEqual([
    'dsh-superagent',
    'dsh-superagent-worker-preset',
    'dsh-superagent-assistant-preset',
    'dsh-superagent-chat-preset',
    'dsh-superagent-read-preset',
    'dsh-superagent-router-preset',
  ])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map((row): unknown => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([matching.objectContaining({ fetch: false })])
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([
    matching.objectContaining({ provider: 'spawn', agentPreset: 'dsh-superagent-assistant' }),
  ])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of [
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner',
    '@deepseek-ai/dsh-agent-instructions',
  ])
    expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of [
    '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools',
    '@deepseek-ai/dsh-tool-schedule',
    '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-workflow-ptc',
  ])
    expect(names).not.toContain(name)
})

it('isolates the process provider of each managed preset and keeps the delegated shell deadline', () => {
  const rows = patched()
  const assistant = 'dsh-superagent-assistant'
  for (const id of [ROUTER_PRESET, WORKER_PRESET, assistant]) {
    const shell = requireValue(presetOf(rows, id).plugins.find(row => row.id === 'shell'))
    expect(shell.isolate).toEqual({ shell: true, subprocess: true })
    expect(shell.config).toEqual(matching.arrayContaining([
      matching.objectContaining({ name: '@deepseek-ai/dsh-superagent/worker-subprocess' }),
      matching.objectContaining({ name: '@deepseek-ai/dsh-bash-sandbox', config: matching.objectContaining({
        timeoutMs: id === assistant ? 60000 : 5000,
      }) }),
    ]))
  }
})

it("defines the router preset the main Session runs under: the worker's 5-second shell and job waits, and only the tools it uses", () => {
  const rows = patched()
  const router = presetOf(rows, ROUTER_PRESET),
    worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map((row): unknown => row.config)
  for (const name of [
    '@deepseek-ai/dsh-bash-sandbox',
    '@deepseek-ai/dsh-pwsh-sandbox',
    '@deepseek-ai/dsh-tool-jobs',
  ]) {
    expect(named(plugins, name), name).toEqual(named(flat(worker.plugins), name))
  }
  // The tools its allow list keeps: skill, bash, read, read_image and the job tools; the file tools only read.
  for (const name of [
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-agent-instructions',
    '@deepseek-ai/dsh-time-context',
    '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner',
  ])
    expect(named(plugins, name).length, name).toBeGreaterThan(0)
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  const names = plugins.map(row => row.name)
  for (const name of [
    '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools',
    '@deepseek-ai/dsh-tool-schedule',
    '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-workflow-ptc',
  ])
    expect(names, name).not.toContain(name)
})
