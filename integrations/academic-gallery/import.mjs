import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { importPaper } from './library.mjs'

const usage = 'node import.mjs <project-dir> --source <paper-url> [--title <title>] [--english-title <title>] [--summary <summary>]'

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      title: { type: 'string' },
      'english-title': { type: 'string' },
      summary: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(usage)
  } else {
    if (positionals.length !== 1 || !values.source) throw new Error(usage)
    const entry = await importPaper(resolve(positionals[0]), {
      source: values.source,
      title: values.title,
      englishTitle: values['english-title'],
      summary: values.summary,
    })
    console.log(JSON.stringify({ id: entry.id, title: entry.title, revision: entry.revision, updatedAt: entry.updatedAt }))
  }
} catch (error) {
  console.error(`Academic Gallery: ${error.message}`)
  process.exitCode = 1
}
