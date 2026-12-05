import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { assetSegment, assetType, digestPattern } from './library.mjs'

function end(response, status) {
  response.writeHead(status, { 'cache-control': 'no-store' }).end()
}

export async function startViewer(root, logger) {
  const bind = '127.0.0.1'
  const token = randomBytes(24).toString('base64url')
  const sites = join(root, 'sites')
  const server = createServer((request, response) => {
    void serve(request, response).catch(error => {
      if (!response.destroyed) {
        logger.warn('Academic Gallery could not read a tutorial asset:', error)
        if (response.headersSent) response.destroy()
        else end(response, 500)
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, bind, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', error => logger.warn('Academic Gallery viewer:', error))
  const host = `${bind}:${server.address().port}`
  const base = `http://${host}/${token}`

  async function serve(request, response) {
    if (request.headers.host !== host) return end(response, 404)
    if (request.method !== 'GET' && request.method !== 'HEAD') return end(response, 405)
    const [, requestedToken, revision, ...pieces] = (request.url || '').split('?', 1)[0].split('/')
    if (requestedToken !== token || !digestPattern.test(revision) || !pieces.length) return end(response, 404)
    let parts
    try {
      parts = pieces.map(decodeURIComponent)
    } catch (error) {
      if (error instanceof URIError) return end(response, 404)
      throw error
    }
    const type = assetType(parts.at(-1))
    if (!type || !parts.every(assetSegment)) return end(response, 404)

    let path
    let info
    try {
      const canonicalSites = await realpath(sites)
      path = join(canonicalSites, revision, ...parts)
      if (await realpath(path) !== path) return end(response, 404)
      info = await stat(path)
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return end(response, 404)
      throw error
    }
    if (!info.isFile()) return end(response, 404)

    const allowed = `${base}/${revision}/`
    response.writeHead(200, {
      'content-type': type,
      'content-length': info.size,
      'cache-control': 'private, max-age=3600, immutable',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': [
        'sandbox allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
        "default-src 'none'",
        `script-src ${allowed}`,
        `style-src ${allowed} 'unsafe-inline'`,
        `img-src ${allowed} data: blob:`,
        `font-src ${allowed} data:`,
        `media-src ${allowed} blob:`,
        `connect-src ${allowed}`,
        `worker-src ${allowed} blob:`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    })
    if (request.method === 'HEAD') response.end()
    else await pipeline(createReadStream(path), response)
  }

  return {
    link: (revision, path) => `${base}/${revision}/${path}`,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}
