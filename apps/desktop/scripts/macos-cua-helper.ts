/** Prepare the macOS Computer Use application in Desktop's private runtime tree. */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cuaApplicationDigest, readCuaApplication } from '../../../scripts/cua-helper/payload.ts'
import { downloadRuntimeNpmPackage } from '../../../scripts/primary-runtime/prepare.ts'
import { matchingArchitecture } from './native-package-builds.mjs'

const provider = '@deepseek-ai/dsh-cua-macos'
const published = {
  name: provider,
  version: '0.3.0-rc.1',
  url: 'https://registry.npmjs.org/@deepseek-ai/dsh-cua-macos/-/dsh-cua-macos-0.3.0-rc.1.tgz',
  integrity: 'sha512-BIIECmFrFqlxwPaod5zb0MEhfuFEfqlrFgXVOPIG3OVZDftg3R8LCcTnPrwi1fhuayhqp9No0dDVxQdXj3ND8A==',
}

/**
 * Reuse the pinned publisher signature for matching sources or compile an ad-hoc application for a local build.
 * @param root - Freshly materialized Desktop runtime.
 * @param arch - Target Mac CPU.
 * @param version - Desktop release version.
 * @param scratch - Private packaging directory outside the runtime.
 * @param cache - Integrity-checked download cache.
 * @returns Resolves after the target helper is available for runtime verification.
 */
export async function prepareLocalMacOSCuaHelper(
  root: string, arch: 'arm64' | 'x64', version: string, scratch: string, cache: string,
): Promise<void> {
  const native = join(root, 'node_modules', provider, 'native')
  const platform = `darwin-${arch}`
  const directory = join(native, 'bin', platform)
  if (existsSync(join(directory, 'current.json'))) return
  if (version === published.version) {
    const extracted = join(scratch, 'published-cua')
    await downloadRuntimeNpmPackage(published, extracted, cache)
    const original = join(extracted, 'native')
    if (readFileSync(join(original, 'protocol.schema.json')).equals(readFileSync(join(native, 'protocol.schema.json')))
      && cuaApplicationDigest(join(original, 'Sources')) === cuaApplicationDigest(join(native, 'Sources'))) {
      const source = join(original, 'bin', platform)
      readCuaApplication(source)
      cpSync(source, directory, { recursive: true })
      return
    }
  }
  const script = resolve(import.meta.dirname, '../../../packages/computer-use/cua-macos/native/build_app.py')
  execFileSync('/usr/bin/xcrun', ['python3', script, '--arch', arch === 'x64' ? 'x86_64' : arch,
    '--scratch-path', join(scratch, 'swift-cua'), '--output-directory', directory, '--variant', 'release', '--identity', '-'],
  { stdio: 'inherit' })
}

/**
 * Check the selected application on disk, including its capture process and signed resources.
 * @param root - Prepared dsh directory or the physical app.asar.unpacked/dsh directory.
 * @param arch - Target Mac CPU.
 * @throws If the receipt, executables, content digest or signature fail verification.
 */
export function verifyMacOSCuaHelper(root: string, arch: string): void {
  const directory = join(root, 'node_modules', provider, 'native/bin', `darwin-${arch}`)
  const { application } = readCuaApplication(directory)
  for (const path of ['Contents/MacOS/dsh-cua-native', 'Contents/Helpers/dsh-app-cast-helper']) {
    if (!matchingArchitecture(readFileSync(join(application, path)), { platform: 'darwin', arch })) {
      throw new Error(`desktop runtime: expected ${arch} Computer Use executable at ${path}`)
    }
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', application])
}
