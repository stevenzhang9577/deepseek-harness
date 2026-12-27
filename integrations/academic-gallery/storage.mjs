import { parseArgs } from 'node:util'
import { galleryRoot, galleryStorage, removeRevision } from './library.mjs'

const { values } = parseArgs({ options: { remove: { type: 'string' }, confirm: { type: 'string' } } })
const result = values.remove === undefined
  ? await galleryStorage()
  : await removeRevision(galleryRoot(), values.remove, values.confirm)
console.log(JSON.stringify(result, null, 2))
