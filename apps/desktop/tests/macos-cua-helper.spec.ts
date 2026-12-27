import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CUA_APPLICATION, sealCuaApplication } from '../../../scripts/cua-helper/payload.ts'
import { downloadRuntimeNpmPackage } from '../../../scripts/primary-runtime/prepare.ts'
import { prepareLocalMacOSCuaHelper, verifyMacOSCuaHelper } from '../scripts/macos-cua-helper.ts'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
vi.mock('../../../scripts/primary-runtime/prepare.ts', () => ({ downloadRuntimeNpmPackage: vi.fn() }))

function fixture() {
  vi.resetAllMocks()
  const root = mkdtempSync(join(tmpdir(), 'desktop-macos-cua-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const native = join(root, 'node_modules/@deepseek-ai/dsh-cua-macos/native')
  mkdirSync(join(native, 'Sources'), { recursive: true })
  writeFileSync(join(native, 'protocol.schema.json'), '{}')
  return { root, native, directory: join(native, 'bin/darwin-arm64') }
}

function applicationIn(directory: string, companionCpu = 0x100000c) {
  const application = join(directory, 'staged', CUA_APPLICATION)
  function executable(cpu: number) {
    const header = Buffer.alloc(8)
    header.writeUInt32LE(0xfeedfacf)
    header.writeUInt32LE(cpu, 4)
    return header
  }
  for (const [name, data] of Object.entries({
    'Info.plist': 'fixture', 'Resources/DSHComputerUse.icns': 'icon', '_CodeSignature/CodeResources': 'seal',
    'MacOS/dsh-cua-native': executable(0x100000c), 'Helpers/dsh-app-cast-helper': executable(companionCpu),
  })) {
    const file = join(application, 'Contents', name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data, { mode: Buffer.isBuffer(data) ? 0o755 : 0o644 })
  }
  return join(directory, sealCuaApplication(directory, application), CUA_APPLICATION)
}

it('rejects an absent helper even if the runtime inventory omitted it', () => {
  const { root } = fixture()
  expect(() => { verifyMacOSCuaHelper(root, 'arm64') }).toThrow('darwin-arm64')
})

it('checks the target CPU of the companion inside a complete generation', () => {
  const { root, directory } = fixture()
  applicationIn(directory, 0x1000007)
  expect(() => { verifyMacOSCuaHelper(root, 'arm64') }).toThrow('dsh-app-cast-helper')
})

it('retains a staged application and propagates a failed signature check', async () => {
  const { root, directory } = fixture()
  const application = applicationIn(directory)
  await prepareLocalMacOSCuaHelper(root, 'arm64', '0.3.0-rc.1', root, root)
  expect(downloadRuntimeNpmPackage).not.toHaveBeenCalled()
  expect(execFileSync).not.toHaveBeenCalled()
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('invalid signature') })
  expect(() => { verifyMacOSCuaHelper(root, 'arm64') }).toThrow('invalid signature')
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/codesign', ['--verify', '--deep', '--strict', application])
})

it('copies the matching signed helper and rejects a changed receipt', async () => {
  const { root, directory } = fixture()
  vi.mocked(downloadRuntimeNpmPackage).mockImplementationOnce((_archive, destination) => {
    mkdirSync(join(destination, 'native/Sources'), { recursive: true })
    writeFileSync(join(destination, 'native/protocol.schema.json'), '{}')
    applicationIn(join(destination, 'native/bin/darwin-arm64'))
    return Promise.resolve()
  })
  await prepareLocalMacOSCuaHelper(root, 'arm64', '0.3.0-rc.1', root, root)
  expect(execFileSync).not.toHaveBeenCalled()
  verifyMacOSCuaHelper(root, 'arm64')
  writeFileSync(join(directory, 'current.json'), JSON.stringify({ bundle: '../outside' }))
  expect(() => { verifyMacOSCuaHelper(root, 'arm64') }).toThrow()
})

it('does not replace a failed integrity check with a locally signed application', async () => {
  const { root } = fixture()
  vi.mocked(downloadRuntimeNpmPackage).mockRejectedValueOnce(new Error('checksum mismatch'))
  await expect(prepareLocalMacOSCuaHelper(root, 'arm64', '0.3.0-rc.1', root, root)).rejects.toThrow('checksum mismatch')
  expect(execFileSync).not.toHaveBeenCalled()
})

it.each(['protocol.schema.json', 'Sources/Main.swift'])('builds locally when %s differs from the published copy', async (file) => {
  const { root, native } = fixture()
  vi.mocked(downloadRuntimeNpmPackage).mockImplementationOnce((_archive, destination) => {
    mkdirSync(join(destination, 'native/Sources'), { recursive: true })
    writeFileSync(join(destination, 'native/protocol.schema.json'), '{}')
    return Promise.resolve()
  })
  writeFileSync(join(native, file), 'changed')
  await prepareLocalMacOSCuaHelper(root, 'arm64', '0.3.0-rc.1', root, root)
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/xcrun', expect.arrayContaining(['--arch', 'arm64']), { stdio: 'inherit' })
})

it('builds from source for an unpinned Intel version without downloading another release', async () => {
  const { root, native } = fixture()
  await prepareLocalMacOSCuaHelper(root, 'x64', '0.4.0', root, root)
  expect(downloadRuntimeNpmPackage).not.toHaveBeenCalled()
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/xcrun', [
    'python3', expect.stringMatching(/build_app\.py$/u), '--arch', 'x86_64',
    '--scratch-path', join(root, 'swift-cua'), '--output-directory', join(native, 'bin/darwin-x64'),
    '--variant', 'release', '--identity', '-',
  ], { stdio: 'inherit' })
})
