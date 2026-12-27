import { coverPath, galleryRoot, galleryRoute, listPapers } from './library.mjs'
import { startViewer } from './viewer.mjs'

export const name = 'academic-gallery'
export const inject = ['webServer']

export async function apply(ctx) {
  const root = galleryRoot()
  const viewer = await startViewer(root, ctx.logger)
  ctx.effect(() => viewer.close, 'academic gallery: local reader')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: galleryRoute,
    auth: 'required',
    resource: async (_request, peer) => {
      const headers = { 'cache-control': 'no-store' }
      if (peer?.principal.kind !== 'owner') {
        return Response.json({ code: 'owner-required' }, { status: 403, headers })
      }
      try {
        const invalid = []
        const papers = (await listPapers(root, (name, error) => {
          invalid.push(name)
          ctx.logger.warn(`Academic Gallery skipped ${name}`, error)
        })).map(({ revision, cover, history: _history, ...paper }) => ({
          ...paper,
          tutorialUrl: viewer.link(revision, 'index.html'),
          coverUrl: cover ? viewer.link(revision, coverPath) : undefined,
        }))
        return Response.json({ papers, invalid }, { headers })
      } catch (error) {
        ctx.logger.warn('Academic Gallery could not load the library:', error)
        return Response.json({ code: 'library-unavailable' }, { status: 500, headers })
      }
    },
  }), 'academic gallery: library route')
}
