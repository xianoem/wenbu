import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Redacted,
  Schema,
  Stream,
} from 'effect'
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from 'effect/http'
import { KeyValueStore } from 'effect/persistence'
import { RpcTest } from 'effect/rpc'
import { SqlClient } from 'effect/sql'
import { defaultBackgroundSettings, OpenGallery } from '#contract/Background'
import { ClipboardLink, SourceSession } from '#contract/CoreMessages'
import {
  canResume,
  defaultDownloadSettings,
  DownloadJob,
  DownloadSettings,
  DownloadsRpc,
  type DownloadsState,
} from '#contract/Downloads'
import { reserveBytes } from '#contract/Storage'
import { Background } from '../background/Background'
import { Credentials } from '../llm/Credentials'
import { MangaTranslation } from '../manga/MangaTranslation'
import * as Database from '../platform/Database'
import { DiskSpace } from '../platform/DiskSpace'
import * as SettingsStore from '../platform/SettingsStore'
import { ClipboardLinks } from './ClipboardLinks'
import { DownloadsRpcLive } from './Downloads'
import { Pacing } from './GallerySource'
import { SignInWindows } from './SignInWindows'

type Reply = Response | 'offline' | 'silent' | undefined

type Route = (url: string, request: HttpClientRequest.HttpClientRequest) => Reply

const image = (type = 'image/jpeg') =>
  new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': type } })

const html = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=UTF-8' } })

const nhentaiGallery = {
  id: 123,
  title: { english: 'Summer: Festival', japanese: '夏祭り' },
  tags: [
    { type: 'artist', name: 'koari' },
    { type: 'language', name: 'translated' },
  ],
  pages: [
    { number: 1, path: 'galleries/9/1.jpg' },
    { number: 2, path: 'galleries/9/2.png' },
    { number: 3, path: 'galleries/9/3.jpg' },
  ],
}

const nhentai: Route = (url) => {
  if (url === 'https://nhentai.net/api/v2/galleries/123') {
    return Response.json(nhentaiGallery)
  }

  if (/^https:\/\/i\d\.nhentai\.net\/galleries\/9\/\d\.png$/.test(url)) {
    return image('image/png')
  }

  return /^https:\/\/i\d\.nhentai\.net\/galleries\/9\/\d\.jpg$/.test(url) ? image() : undefined
}

const exGallery = `
  <h1 id="gn">Office &amp; Diaries</h1><h1 id="gj">オフィス日記</h1>
  <td class="gdt1">Length:</td><td class="gdt2">2 pages</td>
  <div id="td_artist:sato_ken" class="gtl"></div>
  <a href="https://e-hentai.org/s/aaaaaaaaaa/777-1">1</a>
  <a href="https://e-hentai.org/s/bbbbbbbbbb/777-2">2</a>`

const exPage = (number: number) => `
  <img id="img" src="https://h.hath.network/resampled/${number}.webp" />
  <a href="https://e-hentai.org/fullimg/777/${number}/xyz/${number}.jpg">Download original 2290 x 3028 5.35 MiB source</a>`

const exhentai =
  (gp: 'enough' | 'none'): Route =>
  (url) => {
    if (url === 'https://e-hentai.org/g/777/0123456789/') {
      return html(exGallery)
    }

    const page = /^https:\/\/e-hentai\.org\/s\/\w+\/777-(\d)$/.exec(url)

    if (page !== null) {
      return html(exPage(Number(page[1])))
    }

    if (url.startsWith('https://e-hentai.org/fullimg/')) {
      return gp === 'enough'
        ? image()
        : html(
            '<p>Downloading original files of this gallery requires GP, and you do not have enough.</p>',
          )
    }

    if (url.startsWith('https://h.hath.network/resampled/')) {
      return image('image/webp')
    }

    if (url === 'https://e-hentai.org/home.php') {
      return html(
        '<p>You are currently at <strong>10</strong> towards a limit of <strong>5,000</strong>.</p>',
      )
    }

    return url === 'https://exhentai.org/' ? new Response('') : undefined
  }

const signedInWindow = SourceSession.make({
  source: 'exhentai',
  cookies: [
    { name: 'ipb_member_id', value: '42', domain: '.e-hentai.org' },
    { name: 'ipb_pass_hash', value: 'hash', domain: '.e-hentai.org' },
  ],
  userAgent: 'Test Browser',
  storage: {},
})

const CredentialsTest = Layer.effect(
  Credentials,
  Credentials.make({
    key: Redacted.make('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='),
    protection: 'os',
  }),
)

const fakeHttp = (route: Route, requests: Array<string>) =>
  Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) => {
      requests.push(request.url)

      const reply = route(request.url, request)

      if (reply === 'silent') {
        return Effect.never
      }

      if (reply === 'offline') {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: 'offline' }),
          }),
        )
      }

      return Effect.succeed(
        HttpClientResponse.fromWeb(request, reply ?? new Response('missing', { status: 404 })),
      )
    }),
  )

interface Options {
  readonly route: Route
  readonly settings?: Partial<DownloadSettings>
  readonly saved?: ReadonlyArray<DownloadJob>
  readonly window?: SourceSession
  readonly freeBytes?: number
}

const encodeJob = Schema.encodeEffect(Schema.fromJsonString(DownloadJob))

const setup = Effect.fn(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const folder = path.join(root, 'Downloads')
  const requests: Array<string> = []

  const storage = yield* Layer.build(
    KeyValueStore.layerSql({ table: 'settings' }).pipe(
      Layer.provideMerge(Database.layer(':memory:')),
    ),
  )

  const settings: DownloadSettings = { ...defaultDownloadSettings, folder, ...options.settings }

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* SettingsStore.make(
      yield* KeyValueStore.KeyValueStore,
      DownloadSettings,
      defaultDownloadSettings,
    ).set('downloads', settings)

    for (const job of options.saved ?? []) {
      yield* sql`INSERT INTO download_jobs ${sql.insert({
        id: job.id,
        created_at: job.createdAt,
        status: job.status,
        job: yield* encodeJob(job),
      })}`
    }
  }).pipe(Effect.provideContext(storage), Effect.orDie)

  const windows = Layer.succeed(SignInWindows)({
    open: () =>
      Effect.succeed(
        options.window ??
          SourceSession.make({ source: 'exhentai', cookies: [], userAgent: '', storage: {} }),
      ),
    forget: () => Effect.void,
  })

  const links = yield* Queue.unbounded<ClipboardLink>()

  const layer = DownloadsRpcLive.pipe(
    Layer.provideMerge(Background.layer),
    Layer.provideMerge(MangaTranslation.layer),
    Layer.provide([
      ClipboardLinks.fromQueue(links),
      fakeHttp(options.route, requests),
      windows,
      CredentialsTest,
      Layer.succeed(Pacing)(0),
      Layer.succeedContext(storage),
      DiskSpace.fixed(options.freeBytes ?? 100 * 1024 ** 3),
    ]),
  )

  const context = yield* Layer.build(layer)
  const client = yield* RpcTest.makeClient(DownloadsRpc).pipe(Effect.provideContext(context))
  const background = Context.get(context, Background)
  const mangaTranslation = Context.get(context, MangaTranslation)

  const copy = (url: string, requested: boolean) =>
    Queue.offer(links, ClipboardLink.make({ url, requested }))

  const until = (predicate: (state: DownloadsState) => boolean) =>
    client
      .watchDownloads()
      .pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout('10 seconds'),
      )

  const settle = (id: string) =>
    Effect.map(
      until((state) =>
        state.jobs.some((job) => job.id === id && !['queued', 'running'].includes(job.status)),
      ),
      (state) => Option.getOrThrow(Option.fromNullishOr(state.jobs.find((job) => job.id === id))),
    )

  return {
    client,
    folder,
    path,
    fs,
    requests,
    until,
    settle,
    background,
    copy,
    mangaTranslation,
  }
})

const watchLinks = (background: Background['Service']) =>
  background.saveSettings({ ...defaultBackgroundSettings, watchLinks: true })

const sameTitle: Route = (url, request) => {
  if (url === 'https://nhentai.net/api/v2/galleries/124') {
    return Response.json({
      ...nhentaiGallery,
      id: 124,
      pages: [{ number: 1, path: 'galleries/8/1.webp' }],
    })
  }

  return url.endsWith('/galleries/8/1.webp') ? image('image/webp') : nhentai(url, request)
}

describe('Downloads', () => {
  for (const saveDetails of [true, false]) {
    it.live(
      `keeps galleries with the same title apart when details are ${saveDetails ? 'saved' : 'not saved'}`,
      () =>
        Effect.gen(function* () {
          const { client, folder, path, fs, settle } = yield* setup({
            route: sameTitle,
            settings: { saveDetails },
          })

          const [first, second] = yield* Effect.all(
            [
              client.startDownload({ url: 'https://nhentai.net/g/123/' }),
              client.startDownload({ url: 'https://nhentai.net/g/124/' }),
            ].map((start) => Effect.flatMap(start, (id) => settle(id))),
            { concurrency: 'unbounded' },
          )

          const folders = [first?.folder ?? '', second?.folder ?? '']

          const again = yield* settle(
            yield* client.startDownload({ url: 'https://nhentai.net/g/124/' }),
          )

          assert.strictEqual(new Set(folders).size, 2)
          assert.include(folders, path.join(folder, 'Summer Festival'))
          assert.include(yield* fs.readDirectory(folders[0] ?? ''), '002.png')
          assert.include(yield* fs.readDirectory(folders[1] ?? ''), '001.webp')
          assert.strictEqual(again.folder, folders[1])
        }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    )
  }

  it.live('downloads every page into a folder named after the gallery', () =>
    Effect.gen(function* () {
      const { client, folder, path, fs, settle } = yield* setup({ route: nhentai })
      const id = yield* client.startDownload({ url: 'https://nhentai.net/g/123/' })
      const job = yield* settle(id)
      const gallery = path.join(folder, 'Summer Festival')

      assert.strictEqual(job.status, 'finished')
      assert.strictEqual(job.title, 'Summer: Festival')
      assert.strictEqual(job.folder, gallery)
      assert.deepStrictEqual(job.pages, { total: 3, done: 3 })

      assert.deepStrictEqual((yield* fs.readDirectory(gallery)).toSorted(), [
        '001.jpg',
        '002.png',
        '003.jpg',
        'info.json',
      ])

      const details = yield* fs.readFileString(path.join(gallery, 'info.json'))

      assert.include(details, '"artists":["koari"]')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('reads a gallery’s title and page count without downloading pages', () =>
    Effect.gen(function* () {
      const { client, requests } = yield* setup({ route: nhentai })
      const preview = yield* client.previewGallery({ url: 'https://nhentai.net/g/123/' })

      assert.deepStrictEqual(preview, { source: 'nhentai', title: 'Summer: Festival', pages: 3 })
      assert.isFalse(requests.some((url) => url.includes('/galleries/9/')))

      const missing = yield* Effect.flip(client.previewGallery({ url: 'https://nhentai.net/g/9/' }))
      const unsupported = yield* Effect.flip(client.previewGallery({ url: 'https://example.com/' }))

      assert.strictEqual(missing.reason, 'not-found')
      assert.strictEqual(unsupported.reason, 'invalid')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('previews an ExHentai gallery from its first page alone', () =>
    Effect.gen(function* () {
      const long: Route = (url) =>
        url.startsWith('https://e-hentai.org/g/777/')
          ? html(exGallery.replace('2 pages', '40 pages'))
          : undefined

      const { client, requests } = yield* setup({ route: long })

      const preview = yield* client.previewGallery({
        url: 'https://e-hentai.org/g/777/0123456789/',
      })

      assert.deepStrictEqual(preview, { source: 'exhentai', title: 'Office & Diaries', pages: 40 })
      assert.deepStrictEqual(requests, ['https://e-hentai.org/g/777/0123456789/'])
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('downloads only the chosen chapters, each into its own folder', () =>
    Effect.gen(function* () {
      const { client, folder, path, fs, requests, settle } = yield* setup({ route: nhentai })

      const id = yield* client.startDownload({
        url: 'https://nhentai.net/g/123/',
        chapters: [
          { from: 3, to: 3 },
          { from: 1, to: 1, name: 'Opening' },
        ],
      })

      const job = yield* settle(id)
      const gallery = path.join(folder, 'Summer Festival')

      assert.strictEqual(job.status, 'finished')
      assert.strictEqual(job.folder, gallery)
      assert.deepStrictEqual(job.pages, { total: 2, done: 2 })

      assert.deepStrictEqual(job.chapters, [
        { from: 1, to: 1, name: 'Opening' },
        { from: 3, to: 3 },
      ])

      assert.deepStrictEqual((yield* fs.readDirectory(gallery)).toSorted(), [
        'Opening',
        'Pages 3–3',
      ])

      assert.deepStrictEqual((yield* fs.readDirectory(path.join(gallery, 'Opening'))).toSorted(), [
        '001.jpg',
        'info.json',
      ])

      assert.deepStrictEqual(
        (yield* fs.readDirectory(path.join(gallery, 'Pages 3–3'))).toSorted(),
        ['001.jpg', 'info.json'],
      )

      const details = yield* fs.readFileString(path.join(gallery, 'Opening', 'info.json'))

      assert.include(details, '"title":"Opening"')
      assert.include(details, '"pages":1')
      assert.isFalse(requests.some((url) => url.endsWith('/9/2.png')))
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('offers to translate every chapter of a chapter download at once', () =>
    Effect.gen(function* () {
      const { client, settle, background, mangaTranslation, folder, path } = yield* setup({
        route: nhentai,
      })

      const translated: Array<string> = []

      yield* mangaTranslation.register({
        ready: Effect.succeed(true),
        translate: (gallery) => Effect.sync(() => translated.push(gallery)),
        busy: () => Effect.succeed(false),
      })

      const notices = yield* background.notices

      yield* settle(
        yield* client.startDownload({
          url: 'https://nhentai.net/g/123/',
          chapters: [
            { from: 1, to: 1 },
            { from: 3, to: 3 },
          ],
        }),
      )

      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.deepStrictEqual(
        shown?.buttons.map((button) => button.label),
        ['Translate', 'Read'],
      )

      yield* background.reply(shown?.id ?? '', 0)

      assert.deepStrictEqual(translated, [path.join(folder, 'Summer Festival')])
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('opens the first chapter from the finished notice', () =>
    Effect.gen(function* () {
      const { client, settle, background, folder, path } = yield* setup({ route: nhentai })
      const notices = yield* background.notices

      yield* settle(
        yield* client.startDownload({
          url: 'https://nhentai.net/g/123/',
          chapters: [{ from: 2, to: 3, name: 'Finale' }],
        }),
      )

      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.strictEqual(shown?.body, '2 pages · in Galleries')

      assert.deepStrictEqual(
        shown?.buttons.map((button) => button.label),
        ['Read', 'Show in folder'],
      )

      assert.deepStrictEqual(
        shown?.target,
        OpenGallery.make({
          folder: path.join(folder, 'Summer Festival', 'Finale'),
          page: 0,
          version: 'original',
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('resumes a chapter from the next page that is not saved yet', () =>
    Effect.gen(function* () {
      const { client, folder, path, fs, requests, settle } = yield* setup({ route: nhentai })
      const chapter = path.join(folder, 'Summer Festival', 'Finale')

      yield* fs.makeDirectory(chapter, { recursive: true })
      yield* fs.writeFile(path.join(chapter, '001.png'), new Uint8Array([9]))

      const job = yield* settle(
        yield* client.startDownload({
          url: 'https://nhentai.net/g/123/',
          chapters: [{ from: 2, to: 3, name: 'Finale' }],
        }),
      )

      const images = requests.filter((url) => url.includes('.nhentai.net/galleries/'))

      assert.deepStrictEqual(job.pages, { total: 2, done: 2 })

      assert.deepStrictEqual(
        images.map((url) => url.slice(-5)),
        ['3.jpg'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  for (const saveDetails of [true, false]) {
    it.live(
      `keeps chapters apart whose names or ranges clash when details are ${saveDetails ? 'saved' : 'not saved'}`,
      () =>
        Effect.gen(function* () {
          const { client, folder, path, fs, settle } = yield* setup({
            route: nhentai,
            settings: { saveDetails },
          })

          const url = 'https://nhentai.net/g/123/'
          const gallery = path.join(folder, 'Summer Festival')

          const pagesIn = (name: string) =>
            Effect.map(fs.readDirectory(path.join(gallery, name)), (names) =>
              names.filter((file) => file !== 'info.json').toSorted(),
            )

          yield* settle(
            yield* client.startDownload({
              url,
              chapters: [
                { from: 1, to: 1, name: 'What' },
                { from: 2, to: 2, name: 'What?' },
              ],
            }),
          )

          assert.deepStrictEqual(yield* pagesIn('What'), ['001.jpg'])
          assert.deepStrictEqual(yield* pagesIn('What (2–2)'), ['001.png'])

          const corrected = yield* settle(
            yield* client.startDownload({ url, chapters: [{ from: 2, to: 3, name: 'What' }] }),
          )

          assert.deepStrictEqual(corrected.pages, { total: 2, done: 2 })
          assert.deepStrictEqual(yield* pagesIn('What (2–3)'), ['001.png', '002.jpg'])
          assert.deepStrictEqual(yield* pagesIn('What'), ['001.jpg'])
        }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    )
  }

  it.live('refuses chapters that overlap or run past the last page', () =>
    Effect.gen(function* () {
      const { client, settle } = yield* setup({ route: nhentai })

      const overlap = yield* Effect.flip(
        client.startDownload({
          url: 'https://nhentai.net/g/123/',
          chapters: [
            { from: 1, to: 2 },
            { from: 2, to: 3 },
          ],
        }),
      )

      const none = yield* Effect.flip(
        client.startDownload({ url: 'https://nhentai.net/g/123/', chapters: [] }),
      )

      assert.strictEqual(overlap.reason, 'invalid')
      assert.strictEqual(overlap.field, 'chapters')
      assert.strictEqual(overlap.message, 'Chapter 2: This chapter shares pages with “Pages 1–2”.')
      assert.strictEqual(none.reason, 'invalid')

      const job = yield* settle(
        yield* client.startDownload({
          url: 'https://nhentai.net/g/123/',
          chapters: [{ from: 2, to: 9 }],
        }),
      )

      assert.strictEqual(job.status, 'failed')
      assert.strictEqual(job.problem?.message, 'Chapter 1: This gallery ends at page 3.')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('tells the user when a download finishes', () =>
    Effect.gen(function* () {
      const { client, settle, background } = yield* setup({ route: nhentai })
      const notices = yield* background.notices

      yield* settle(yield* client.startDownload({ url: 'https://nhentai.net/g/123/' }))

      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.strictEqual(shown?.title, 'Summer: Festival is downloaded')
      assert.strictEqual(shown?.body, '3 pages · in Galleries')

      assert.deepStrictEqual(
        shown?.buttons.map((button) => button.label),
        ['Read', 'Show in folder'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('offers to translate a downloaded gallery when a manga engine is on', () =>
    Effect.gen(function* () {
      const { client, settle, background, mangaTranslation, folder, path } = yield* setup({
        route: nhentai,
      })

      const translated: Array<string> = []

      yield* mangaTranslation.register({
        ready: Effect.succeed(true),
        translate: (gallery) => Effect.sync(() => translated.push(gallery)),
        busy: () => Effect.succeed(false),
      })

      const notices = yield* background.notices

      yield* settle(yield* client.startDownload({ url: 'https://nhentai.net/g/123/' }))

      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.deepStrictEqual(
        shown?.buttons.map((button) => button.label),
        ['Translate', 'Read'],
      )

      yield* background.reply(shown?.id ?? '', 0)

      assert.deepStrictEqual(translated, [path.join(folder, 'Summer Festival')])
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('asks before downloading a gallery link the user copied', () =>
    Effect.gen(function* () {
      const { settle, background, copy, until } = yield* setup({ route: nhentai })
      const notices = yield* background.notices

      yield* watchLinks(background)
      yield* copy('https://nhentai.net/g/123/', false)

      const [asked] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.strictEqual(asked?.title, 'Download this gallery?')

      yield* background.reply(asked?.id ?? '', 0)

      const started = yield* until((state) => state.jobs.length === 1)
      const job = yield* settle(started.jobs[0]?.id ?? '')

      assert.strictEqual(job.status, 'finished')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('downloads a link right away when the user pressed the shortcut', () =>
    Effect.gen(function* () {
      const { background, copy, until } = yield* setup({ route: nhentai })

      yield* copy('https://nhentai.net/g/123/', true)

      const started = yield* until((state) => state.jobs.length === 1)

      assert.strictEqual(started.jobs[0]?.url, 'https://nhentai.net/g/123/')
      assert.isFalse((yield* background.settings).watchLinks)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('ignores copied links that are not galleries', () =>
    Effect.gen(function* () {
      const { background, copy } = yield* setup({ route: nhentai })
      const notices = yield* background.notices

      yield* watchLinks(background)
      yield* copy('https://example.com/article', false)
      yield* copy('https://nhentai.net/g/123/', false)

      const [asked] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      assert.include(asked?.body, 'nhentai.net/g/123')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('stops a download the drive has no room for, and keeps it resumable', () =>
    Effect.gen(function* () {
      const { client, settle } = yield* setup({ route: nhentai, freeBytes: reserveBytes })
      const id = yield* client.startDownload({ url: 'https://nhentai.net/g/123/' })
      const job = yield* settle(id)

      assert.strictEqual(job.status, 'failed')
      assert.strictEqual(job.problem?.reason, 'disk')
      assert.strictEqual(job.problem?.space?.freeBytes, reserveBytes)
      assert.isTrue(canResume(job))
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('resumes from the next page that is not saved yet', () =>
    Effect.gen(function* () {
      const { client, folder, path, fs, requests, settle } = yield* setup({ route: nhentai })
      const gallery = path.join(folder, 'Summer Festival')

      yield* fs.makeDirectory(gallery, { recursive: true })
      yield* fs.writeFile(path.join(gallery, '001.jpg'), new Uint8Array([9]))
      yield* fs.writeFile(path.join(gallery, '002.png'), new Uint8Array([9]))

      const job = yield* settle(yield* client.startDownload({ url: 'https://nhentai.net/g/123/' }))
      const images = requests.filter((url) => url.includes('.nhentai.net/galleries/'))

      assert.strictEqual(job.status, 'finished')
      assert.deepStrictEqual(job.pages, { total: 3, done: 3 })

      assert.deepStrictEqual(
        images.map((url) => url.slice(-5)),
        ['3.jpg'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('tries again when the connection drops', () =>
    Effect.gen(function* () {
      let dropped = false

      const flaky: Route = (url, request) => {
        if (url.endsWith('/2.png') && !dropped) {
          dropped = true

          return 'offline'
        }

        return nhentai(url, request)
      }

      const { client, requests, settle } = yield* setup({ route: flaky })
      const job = yield* settle(yield* client.startDownload({ url: 'https://nhentai.net/g/123/' }))

      assert.strictEqual(job.status, 'finished')
      assert.strictEqual(job.activity, undefined)
      assert.strictEqual(requests.filter((url) => url.endsWith('/2.png')).length, 2)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('fails with the reason once the connection stays down', () =>
    Effect.gen(function* () {
      const offline: Route = (url, request) =>
        url.endsWith('/3.jpg') ? 'offline' : nhentai(url, request)

      const { client, settle } = yield* setup({ route: offline })
      const job = yield* settle(yield* client.startDownload({ url: 'https://nhentai.net/g/123/' }))

      assert.strictEqual(job.status, 'failed')
      assert.strictEqual(job.problem?.reason, 'network')
      assert.deepStrictEqual(job.pages, { total: 3, done: 2 })
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  const runningJob = DownloadJob.make({
    id: 'job-1',
    url: 'https://nhentai.net/g/123/',
    source: 'nhentai',
    title: 'Summer: Festival',
    status: 'running',
    attempt: 1,
    pages: { total: 3, done: 1 },
    bytes: 4,
    activity: 'Reading the gallery',
    reducedQuality: false,
    createdAt: '2026-10-24T10:00:00.000Z',
  })

  it.live('marks a download Wenbu closed during as interrupted, ready to resume', () =>
    Effect.gen(function* () {
      const { client, until, settle } = yield* setup({
        route: nhentai,
        settings: { resumeOnStart: false },
        saved: [runningJob],
      })

      const state = yield* until((current) => current.jobs.length === 1)

      assert.strictEqual(state.jobs[0]?.status, 'interrupted')
      assert.strictEqual(state.jobs[0]?.activity, undefined)

      yield* client.resumeDownload({ jobId: 'job-1' })

      const job = yield* settle('job-1')

      assert.strictEqual(job.status, 'finished')
      assert.strictEqual(job.attempt, 2)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('resumes interrupted downloads on start when the setting is on', () =>
    Effect.gen(function* () {
      const { settle } = yield* setup({ route: nhentai, saved: [runningJob] })
      const job = yield* settle('job-1')

      assert.strictEqual(job.status, 'finished')
      assert.deepStrictEqual(job.pages, { total: 3, done: 3 })
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  const isReady = (state: DownloadsState) =>
    state.accounts.some((account) => account.source === 'exhentai' && account.status === 'ready')

  it.live('downloads ExHentai originals for a signed-in account', () =>
    Effect.gen(function* () {
      const { client, until, settle, requests } = yield* setup({
        route: exhentai('enough'),
        window: signedInWindow,
      })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until(isReady)

      assert.strictEqual(
        state.accounts.find((account) => account.source === 'exhentai')?.detail,
        'Image limits 10 of 5,000 · E-Hentai only',
      )

      const job = yield* settle(
        yield* client.startDownload({ url: 'https://exhentai.org/g/777/0123456789/' }),
      )

      assert.strictEqual(job.status, 'finished')
      assert.strictEqual(job.title, 'Office & Diaries')
      assert.isFalse(job.reducedQuality)
      assert.strictEqual(requests.filter((url) => url.includes('/fullimg/')).length, 2)
      assert.isFalse(requests.some((url) => url.includes('/resampled/')))
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('asks before finishing at reduced quality when GP runs out', () =>
    Effect.gen(function* () {
      const { client, until, settle, folder, path, fs, background } = yield* setup({
        route: exhentai('none'),
        window: signedInWindow,
      })

      yield* client.signInToSource({ source: 'exhentai' })
      yield* until(isReady)

      const id = yield* client.startDownload({ url: 'https://e-hentai.org/g/777/0123456789/' })

      const waiting = yield* until((current) =>
        current.jobs.some((job) => job.id === id && job.status === 'waiting'),
      )

      assert.deepStrictEqual(waiting.jobs.find((job) => job.id === id)?.question, {
        reason: 'not-enough-gp',
        remaining: 2,
      })

      const running = yield* background.activity.pipe(
        Stream.filter((items) => items.length > 0),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout('5 seconds'),
      )

      assert.deepStrictEqual(
        running.map((item) => [item.kind, item.id]),
        [['download', id]],
      )

      yield* client.answerDownload({ jobId: id, accept: true })

      const job = yield* settle(id)

      assert.strictEqual(job.status, 'finished')
      assert.isTrue(job.reducedQuality)

      assert.deepStrictEqual(
        (yield* fs.readDirectory(path.join(folder, 'Office & Diaries'))).toSorted(),
        ['001.webp', '002.webp', 'info.json'],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('cancels a download that is still reading the gallery', () =>
    Effect.gen(function* () {
      const { client, until, settle } = yield* setup({ route: () => 'silent' })
      const id = yield* client.startDownload({ url: 'https://nhentai.net/g/123/' })

      yield* until((state) =>
        state.jobs.some((job) => job.id === id && job.activity === 'Reading the gallery'),
      )

      yield* client.cancelDownload({ jobId: id })

      const job = yield* settle(id)

      assert.strictEqual(job.status, 'cancelled')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('stops when the user declines reduced quality', () =>
    Effect.gen(function* () {
      const { client, until, settle } = yield* setup({ route: exhentai('none') })
      const id = yield* client.startDownload({ url: 'https://e-hentai.org/g/777/0123456789/' })

      const waiting = yield* until((current) =>
        current.jobs.some((job) => job.id === id && job.status === 'waiting'),
      )

      assert.strictEqual(waiting.jobs[0]?.question?.reason, 'signed-out')

      yield* client.answerDownload({ jobId: id, accept: false })

      const job = yield* settle(id)

      assert.strictEqual(job.status, 'cancelled')
      assert.strictEqual(job.question, undefined)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('refuses links it cannot download', () =>
    Effect.gen(function* () {
      const { client } = yield* setup({
        route: nhentai,
        settings: { enabledSources: ['exhentai', 'hdoujin', 'hitomi'] },
      })

      const unsupported = yield* Effect.flip(
        client.startDownload({ url: 'https://example.com/g/1' }),
      )

      const disabled = yield* Effect.flip(
        client.startDownload({ url: 'https://nhentai.net/g/123/' }),
      )

      assert.strictEqual(unsupported.reason, 'invalid')
      assert.strictEqual(disabled.reason, 'disabled')
      assert.strictEqual(disabled.message, 'NHentai is turned off in Settings › Downloads.')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('needs a download folder before starting', () =>
    Effect.gen(function* () {
      const { client } = yield* setup({ route: nhentai, settings: { folder: '' } })
      const error = yield* Effect.flip(client.startDownload({ url: 'https://nhentai.net/g/123/' }))

      assert.strictEqual(error.reason, 'no-folder')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('keeps the account signed out when the browser closes early', () =>
    Effect.gen(function* () {
      const { client, until } = yield* setup({ route: exhentai('enough') })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until((current) =>
        current.accounts.some(
          (account) => account.source === 'exhentai' && account.status === 'signed-out',
        ),
      )

      const account = state.accounts.find((candidate) => candidate.source === 'exhentai')

      assert.strictEqual(account?.message, 'The browser closed before the sign-in finished.')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('counts E-Hentai sending Wenbu to its login page as a failed sign-in', () =>
    Effect.gen(function* () {
      const loginPage: Route = (url, request) =>
        url === 'https://e-hentai.org/home.php'
          ? new Response(null, {
              status: 302,
              headers: { location: 'https://e-hentai.org/bounce_login.php?b=d&bt=1-1' },
            })
          : exhentai('enough')(url, request)

      const { client, until } = yield* setup({ route: loginPage, window: signedInWindow })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until((current) =>
        current.accounts.some(
          (account) => account.source === 'exhentai' && account.status === 'expired',
        ),
      )

      assert.include(
        state.accounts.find((account) => account.source === 'exhentai')?.message,
        'login page',
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('signs in to ExHentai even when home.php words its limits differently', () =>
    Effect.gen(function* () {
      const reworded: Route = (url, request) =>
        url === 'https://e-hentai.org/home.php'
          ? html('<h1>Overview</h1><p>Welcome back</p>')
          : exhentai('enough')(url, request)

      const { client, until } = yield* setup({ route: reworded, window: signedInWindow })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until(isReady)

      assert.strictEqual(
        state.accounts.find((account) => account.source === 'exhentai')?.detail,
        'E-Hentai only',
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  const handshake =
    (igneous: string): Route =>
    (url, request) => {
      const cookie = request.headers['cookie'] ?? ''

      if (url === 'https://exhentai.org/') {
        return cookie.includes('igneous=')
          ? html(igneous === 'mystery' ? '' : '<title>ExHentai.org</title>')
          : new Response(null, {
              status: 302,
              headers: { location: 'https://forums.e-hentai.org/remoteapi.php?ex=token' },
            })
      }

      if (url === 'https://forums.e-hentai.org/remoteapi.php?ex=token') {
        return cookie.includes('ipb_member_id=42')
          ? new Response(null, {
              status: 302,
              headers: { location: 'https://exhentai.org/?poni=token' },
            })
          : undefined
      }

      if (url === 'https://exhentai.org/?poni=token') {
        return new Response(null, {
          status: 302,
          headers: {
            location: '/',
            'set-cookie': `igneous=${igneous}; domain=.exhentai.org; path=/`,
          },
        })
      }

      return exhentai('enough')(url, request)
    }

  it.live('follows exhentai.org through the forum and keeps the cookie it grants', () =>
    Effect.gen(function* () {
      const { client, until, requests } = yield* setup({
        route: handshake('granted'),
        window: signedInWindow,
      })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until(isReady)

      assert.strictEqual(
        state.accounts.find((account) => account.source === 'exhentai')?.detail,
        'Image limits 10 of 5,000 · ExHentai access',
      )

      assert.deepStrictEqual(
        requests.filter((url) => url.includes('exhentai.org') || url.includes('remoteapi')),
        [
          'https://exhentai.org/',
          'https://forums.e-hentai.org/remoteapi.php?ex=token',
          'https://exhentai.org/?poni=token',
          'https://exhentai.org/',
        ],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('reports E-Hentai only for an account ExHentai turns away', () =>
    Effect.gen(function* () {
      const { client, until } = yield* setup({
        route: handshake('mystery'),
        window: signedInWindow,
      })

      yield* client.signInToSource({ source: 'exhentai' })

      const state = yield* until(isReady)

      assert.strictEqual(
        state.accounts.find((account) => account.source === 'exhentai')?.detail,
        'Image limits 10 of 5,000 · E-Hentai only',
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})
