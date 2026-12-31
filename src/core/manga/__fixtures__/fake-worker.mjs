// Speaks the manga worker protocol without Python. Each page asks for one translation; a page
// whose translation fails is reported failed. `crash` in the options makes the worker die.
// Editor operations answer at once: a scan finds two lines, clean and render write their output,
// breaks offers one layout, and a source with "broken" in its name fails. A warm message is written to
// FAKE_WARM_FILE and answered as done; with FAKE_WARM_RELEASE it reports one of three shapes done and
// reports the second and finishes only once that file exists. With FAKE_SILENT it never gets ready.
// With FAKE_READS_AHEAD it reads every page before it waits for a translation, and doubts page 2.
// With FAKE_SAVES it writes the pages it finishes.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
const waiting = new Map()
let nextId = 0
let cancelled = false

if (process.env.FAKE_SILENT === undefined) {
  send({ event: 'ready', protocol: Number(process.env.FAKE_PROTOCOL ?? 2) })
}

const translate = (run, page, texts, details = {}) =>
  new Promise((resolve) => {
    nextId += 1
    waiting.set(nextId, resolve)
    send({ event: 'translate', run, id: nextId, page, texts, ...details })
  })

const finishPage = (run, page, output, reply) => {
  if (reply.error) {
    send({ event: 'page-failed', run, page, message: reply.error })
  } else {
    if (process.env.FAKE_SAVES !== undefined) {
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(output, 'new')
    }

    send({ event: 'page-done', run, page, output, regions: reply.translations.length })
  }
}

const runAhead = async (run, pages) => {
  const replies = pages.map((_, page) => {
    send({ event: 'page-started', run, page })

    const reply = translate(run, page, [`text ${page}`], {
      panels: [0],
      unsure: page === 1 ? [0] : [],
    })

    send({ event: 'stage', run, page, stage: 'translating' })

    return reply
  })

  send({ event: 'pages-read', run })

  for (const page of pages.keys()) {
    send({ event: 'stage', run, page, stage: 'cleaning' })
    send({ event: 'stage', run, page, stage: 'translating' })
  }

  await Promise.all(
    replies.map(async (reply, page) => finishPage(run, page, pages[page].output, await reply)),
  )

  send({ event: 'run-done', run, cancelled, seconds: 1.5 })
}

const run = async ({ run, options, pages }) => {
  cancelled = false

  if (options.crash) {
    process.stderr.write('CUDA error: out of memory\n')
    process.exit(3)
  }

  send({ event: 'loading-models', run })
  send({ event: 'models-loaded', run, device: 'cuda' })

  if (process.env.FAKE_READS_AHEAD !== undefined) {
    await runAhead(run, pages)

    return
  }

  for (const [page] of pages.entries()) {
    if (cancelled) {
      send({ event: 'run-done', run, cancelled: true })

      return
    }

    send({ event: 'page-started', run, page, source: pages[page].source })
    send({ event: 'stage', run, page, stage: 'detecting' })

    // oxlint-disable-next-line no-await-in-loop -- pages run one after another, like the real worker.
    const reply = await translate(run, page, [`text ${page}`])

    if (cancelled) {
      send({ event: 'run-done', run, cancelled: true })

      return
    }

    finishPage(run, page, pages[page].output, reply)
  }

  send({ event: 'run-done', run, cancelled: false, done: pages.length, failed: 0, seconds: 1.5 })
}

let modelsLoaded = false

const scanned = {
  width: 100,
  height: 200,
  blocks: [
    {
      box: [60, 10, 90, 60],
      area: [52, 4, 98, 70],
      text: 'ねえ、',
      fg: [0, 0, 0],
      bg: [255, 255, 255],
      fontSize: 20,
      vertical: true,
    },
    {
      box: [10, 120, 40, 190],
      area: null,
      text: '聞いてる？',
      fg: [0, 0, 0],
      bg: [255, 255, 255],
      fontSize: 20,
      vertical: true,
    },
  ],
}

const editor = ({ id, op, source, output, blocks }) => {
  if (!modelsLoaded) {
    modelsLoaded = true
    send({ event: 'loading-models', run: `editor-${id}` })
    send({ event: 'models-loaded', run: `editor-${id}`, device: 'cuda' })
  }

  if (String(source).includes('broken')) {
    send({ event: 'editor-failed', id, message: 'The page could not be read.' })

    return
  }

  if (op === 'scan') {
    send({ event: 'editor-done', id, result: scanned })

    return
  }

  if (op === 'breaks') {
    send({
      event: 'editor-done',
      id,
      result: { candidates: [{ lines: ['HEY,', 'YOU'], fontSize: 20 }] },
    })

    return
  }

  mkdirSync(dirname(output), { recursive: true })

  // A rendered page records what it was lettered with, so tests can read it back.
  const lettered =
    op === 'render'
      ? ` ${JSON.stringify(blocks.map((block) => [block.translation, block.lettering?.size]))}`
      : ''

  writeFileSync(output, `${op} ${source}${lettered}`)
  send({ event: 'editor-done', id, result: {} })
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)

  if (message.type === 'run') {
    void run(message)
  } else if (message.type === 'translated') {
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  } else if (message.type === 'editor') {
    editor(message)
  } else if (message.type === 'warm') {
    writeFileSync(process.env.FAKE_WARM_FILE ?? 'warm.json', JSON.stringify(message))

    const release = process.env.FAKE_WARM_RELEASE

    if (release === undefined) {
      send({ event: 'warm-done', seconds: 0 })
    } else {
      send({ event: 'warm-progress', done: 1, total: 3 })

      const timer = setInterval(() => {
        if (existsSync(release)) {
          clearInterval(timer)
          send({ event: 'warm-progress', done: 2, total: 3 })
          send({ event: 'warm-done', seconds: 1 })
        }
      }, 20)

      timer.unref()
    }
  } else if (message.type === 'cancel') {
    cancelled = true

    for (const resolve of waiting.values()) {
      resolve({ error: 'cancelled' })
    }

    waiting.clear()
  }
}
