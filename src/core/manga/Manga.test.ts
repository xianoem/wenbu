import { fileURLToPath } from 'node:url'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  type Scope,
  Stream,
} from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcTest } from 'effect/rpc'
import { OpenGallery } from '#contract/Background'
import {
  defaultMangaSettings,
  type MangaQueue,
  MangaRpc,
  type MangaRun,
  type MangaSettings,
} from '#contract/Manga'
import type { Plugin } from '#contract/Plugins'
import { reserveBytes } from '#contract/Storage'
import { Background } from '../background/Background'
import { type CompletionRequest, LlmClient } from '../llm/LlmClient'
import { PresetReferences } from '../llm/PresetReferences'
import * as Database from '../platform/Database'
import { DiskSpace } from '../platform/DiskSpace'
import { Plugins } from '../plugins/Plugins'
import { linesReply } from './__fixtures__/bookReply'
import { MangaRpcLive, recentPages } from './Manga'
import { MangaTranslation } from './MangaTranslation'
import { MangaRuntime } from './MangaRuntime'

const fakeWorker = fileURLToPath(new URL('./__fixtures__/fake-worker.mjs', import.meta.url))

const installedPlugin: Plugin = {
  id: 'manga-image-translator',
  name: 'manga-image-translator',
  description: '',
  project: '',
  license: 'GPL-3.0',
  sourceLabel: '',
  sourceUrl: '',
  platforms: ['win32'],
  supported: true,
  enabled: true,
  installed: {
    version: '1',
    sizeBytes: 1,
    installedAt: '2026-10-24T00:00:00Z',
    test: { passed: true, message: '', testedAt: '2026-10-24T00:00:00Z' },
  },
}

type Reply = (request: CompletionRequest) => string

const setup = Effect.fn(function* (
  options: {
    reply?: Reply
    installed?: boolean
    freeBytes?: number
    /** Makes the worker warm up and hold the warm-up until this file exists. */
    warmUntil?: string
    /** Makes the worker start but never get ready. */
    silentWorker?: boolean
    /** Uses the engine that reads the whole folder before it needs a translation. */
    readsAhead?: boolean
    /** Makes the worker write the pages it finishes. */
    savesPages?: boolean
    /** Galleries the queue still holds from the last time Wenbu ran. */
    queued?: ReadonlyArray<string>
  } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const folder = path.join(root, 'gallery')
  const requests = yield* Ref.make<ReadonlyArray<CompletionRequest>>([])
  const installed = options.installed ?? true

  const reply: Reply = options.reply ?? ((request) => linesReply(request.prompt))

  yield* fs.makeDirectory(folder)

  for (const page of ['1.jpg', '2.jpg', '3.jpg']) {
    yield* fs.writeFileString(path.join(folder, page), '')
  }

  const galleries: Record<string, string> = {}

  for (const name of options.queued ?? []) {
    const gallery = path.join(root, name)

    galleries[name] = gallery
    yield* fs.makeDirectory(gallery)
    yield* fs.writeFileString(path.join(gallery, '1.jpg'), '')
  }

  const savedQueue = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore

      const queue = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        folders: Object.entries(galleries).map(([id, gallery]) => ({
          id,
          folder: gallery,
          pages: { total: 1, left: 1 },
        })),
        held: false,
        finished: 0,
      })

      yield* store.set('manga-queue', queue)
    }),
  )

  const llm = Layer.succeed(LlmClient)({
    model: () => Effect.die('The Game Guide model is not used here.'),
    complete: (request) =>
      Ref.update(requests, (all) => [...all, request]).pipe(
        Effect.as({
          text: reply(request),
          usage: { inputTokens: 10, outputTokens: 5 },
          costUsd: 0.01,
        }),
      ),
    describe: () => Effect.succeed({ presetName: 'Manga', modelName: 'Fake 1' }),
  })

  const plugins = Layer.succeed(Plugins)({
    state: Stream.make({ plugins: installed ? [installedPlugin] : [], checking: false }),
    installedFolder: () =>
      Effect.succeed(installed ? Option.some(path.join(root, 'plugin')) : Option.none()),
    check: Effect.void,
    install: () => Effect.void,
    cancel: () => Effect.void,
    remove: () => Effect.void,
    test: () => Effect.void,
    enable: () => Effect.void,
    mangaEngine: Effect.succeed(
      installed
        ? Option.some({
            engine: options.readsAhead === true ? 'manga-engine' : 'manga-image-translator',
            folder: path.join(root, 'plugin'),
            nvidia: Option.none(),
          })
        : Option.none(),
    ),
  })

  const warmEnv =
    options.warmUntil === undefined
      ? {}
      : {
          FAKE_WARM_FILE: path.join(root, 'warm.json'),
          FAKE_WARM_RELEASE: path.join(root, options.warmUntil),
        }

  const runtime = MangaRuntime.layer(
    () => ({
      command: process.execPath,
      args: [fakeWorker],
      env: {
        ...warmEnv,
        ...(options.silentWorker === true ? { FAKE_SILENT: '1' } : {}),
        ...(options.readsAhead === true ? { FAKE_READS_AHEAD: '1' } : {}),
        ...(options.savesPages === true ? { FAKE_SAVES: '1' } : {}),
      },
      warm: options.warmUntil !== undefined,
    }),
    { idle: '1 minute' },
  )

  const layer = MangaRpcLive.pipe(
    Layer.provideMerge(PresetReferences.layer),
    Layer.provideMerge(Background.layer),
    Layer.provideMerge(MangaTranslation.layer),
    Layer.provide(
      Layer.mergeAll(llm, plugins, runtime, DiskSpace.fixed(options.freeBytes ?? 100 * 1024 ** 3)),
    ),
    Layer.provide(savedQueue),
    Layer.provideMerge(KeyValueStore.layerSql({ table: 'settings' })),
    Layer.provide(Database.layer(':memory:')),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ WENBU_RESOURCES_DIR: root, WENBU_DATA_DIR: root }),
      ),
    ),
  )

  const context = yield* Layer.build(layer)
  const client = yield* RpcTest.makeClient(MangaRpc).pipe(Effect.provideContext(context))

  const settle = (runId: string) =>
    client.watchMangaRuns().pipe(
      Stream.map((runs) => runs.find((run) => run.id === runId)),
      Stream.filter((run): run is MangaRun => run !== undefined && run.status !== 'running'),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

  const translate = Effect.fnUntraced(function* (gallery: string) {
    const [known = []] = yield* client.watchMangaRuns().pipe(Stream.take(1), Stream.runCollect)
    const refused = yield* client.addMangaFolders({ folders: [gallery] })

    expect(refused).toEqual([])

    return yield* client.watchMangaRuns().pipe(
      Stream.map((runs) => runs.find((run) => known.every((before) => before.id !== run.id))),
      Stream.filter((run) => run !== undefined),
      Stream.runHead,
      Effect.map((run) => Option.getOrThrow(run).id),
    )
  })

  const finishedRuns = (count: number) =>
    client.watchMangaRuns().pipe(
      Stream.filter(
        (runs) => runs.length === count && runs.every((run) => run.status !== 'running'),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )

  const queueWhen = (wanted: (queue: MangaQueue) => boolean) =>
    client
      .watchMangaQueue()
      .pipe(Stream.filter(wanted), Stream.runHead, Effect.map(Option.getOrThrow))

  const withPreset = (change: Partial<MangaSettings> = {}) =>
    client.saveMangaSettings({ ...defaultMangaSettings, presetId: 'preset-1', ...change })

  return {
    client,
    folder,
    root,
    galleries,
    translate,
    finishedRuns,
    queueWhen,
    requests,
    settle,
    withPreset,
    references: Context.get(context, PresetReferences),
    background: Context.get(context, Background),
    mangaTranslation: Context.get(context, MangaTranslation),
    store: Context.get(context, KeyValueStore.KeyValueStore),
  }
})

const test = <E>(
  name: string,
  body: Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>,
) => it.effect(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 20_000)

describe('Manga', () => {
  test(
    'saves settings and refuses ones that make no sense',
    Effect.gen(function* () {
      const { client, withPreset } = yield* setup()

      expect((yield* withPreset({ outputFolderName: ' done ' })).outputFolderName).toBe('done')
      expect((yield* client.getMangaSettings()).presetId).toBe('preset-1')

      const error = yield* Effect.flip(withPreset({ minFontSize: 50, maxFontSize: 20 }))

      expect(error.field).toBe('maxFontSize')
      expect((yield* Effect.flip(withPreset({ textColor: 'black' }))).field).toBe('textColor')
      expect((yield* withPreset({ textColor: '#1a1a1a' })).textColor).toBe('#1a1a1a')
    }),
  )

  test(
    'keeps settings saved before a setting existed',
    Effect.gen(function* () {
      const { client, store } = yield* setup()
      const { textColor: _textColor, borderColor: _borderColor, ...older } = defaultMangaSettings

      const saved = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        ...older,
        presetId: 'preset-1',
      })

      yield* store.set('manga-translation', saved)

      expect(yield* client.getMangaSettings()).toMatchObject({
        presetId: 'preset-1',
        textColor: 'auto',
        borderColor: '#ffffff',
      })
    }),
  )

  test(
    'holds the queue when the drive cannot hold the translated pages',
    Effect.gen(function* () {
      const { client, folder, withPreset, queueWhen } = yield* setup({ freeBytes: reserveBytes })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      yield* fs.writeFile(path.join(folder, '1.jpg'), new Uint8Array(10))
      yield* withPreset()
      yield* client.addMangaFolders({ folders: [folder] })

      const queue = yield* queueWhen(({ held }) => held)

      expect(queue.folders.map((queued) => queued.folder)).toEqual([folder])
      expect(queue.problem?.space).toMatchObject({ freeBytes: reserveBytes })
    }),
  )

  test(
    'stops the run when the drive fills up before a page',
    Effect.gen(function* () {
      const { folder, withPreset, settle, translate } = yield* setup({
        freeBytes: reserveBytes,
      })

      yield* withPreset()

      const run = yield* settle(yield* translate(folder))

      expect(run).toMatchObject({ status: 'failed', space: { freeBytes: reserveBytes } })
    }),
  )

  test(
    'adds the folders it can and says why it refused the rest',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { client, folder, root, withPreset, queueWhen } = yield* setup({ silentWorker: true })
      const empty = path.join(root, 'empty')
      const page = path.join(folder, '1.jpg')

      yield* fs.makeDirectory(empty)
      yield* withPreset()
      yield* client.holdMangaQueue({ held: true })

      const refused = yield* client.addMangaFolders({ folders: [folder, empty, page, folder] })

      expect(refused).toEqual([
        { folder: empty, message: 'The folder has no manga pages.' },
        { folder: page, message: 'Choose a folder, not a file.' },
        { folder, message: 'The folder is already in the queue.' },
      ])

      expect((yield* queueWhen(({ folders }) => folders.length === 0)).held).toBe(false)

      expect(yield* client.addMangaFolders({ folders: [folder] })).toEqual([
        { folder, message: 'The folder is already in the queue.' },
      ])
    }),
  )

  test(
    'translates the folders one after another, in the order the user left them',
    Effect.gen(function* () {
      const { client, galleries, withPreset, queueWhen, finishedRuns } = yield* setup({
        queued: ['a', 'b', 'c'],
      })

      yield* withPreset()

      const waiting = yield* queueWhen(({ folders }) => folders.length === 3)

      expect(waiting.held).toBe(true)
      yield* client.moveQueuedFolder({ queuedId: 'c', to: 0 })
      yield* client.removeQueuedFolder({ queuedId: 'a' })
      yield* client.holdMangaQueue({ held: false })

      const runs = yield* finishedRuns(2)

      expect(runs.map((run) => run.folder)).toEqual([galleries.b, galleries.c])
      expect(runs.map((run) => run.status)).toEqual(['translated', 'translated'])
      expect(runs[0]?.cover?.endsWith('1.jpg')).toBe(true)
      expect(yield* queueWhen(({ finished }) => finished === 0)).toMatchObject({ folders: [] })
    }),
  )

  test(
    'goes on with the next folder when one is gone',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { client, galleries, withPreset, finishedRuns } = yield* setup({ queued: ['a', 'b'] })

      yield* withPreset()
      yield* fs.remove(galleries.a ?? '', { recursive: true })
      yield* client.holdMangaQueue({ held: false })

      expect(yield* finishedRuns(2)).toMatchObject([
        { folder: galleries.b, status: 'translated' },
        { folder: galleries.a, status: 'failed', error: 'The folder could not be found.' },
      ])
    }),
  )

  test(
    'holds the queue when the drive fills up during a folder',
    Effect.gen(function* () {
      const { client, galleries, withPreset, queueWhen, finishedRuns } = yield* setup({
        queued: ['a', 'b'],
        freeBytes: reserveBytes,
      })

      yield* withPreset()
      yield* client.holdMangaQueue({ held: false })

      expect(yield* finishedRuns(1)).toMatchObject([{ folder: galleries.a, status: 'failed' }])

      const queue = yield* queueWhen(({ held }) => held)

      expect(queue.folders.map((queued) => queued.folder)).toEqual([galleries.b])
      expect(queue.problem?.space).toMatchObject({ freeBytes: reserveBytes })
    }),
  )

  test(
    'holds the queue when the preset is gone, and keeps the folder',
    Effect.gen(function* () {
      const { client, queueWhen } = yield* setup({ queued: ['a'] })

      yield* client.holdMangaQueue({ held: false })

      expect(yield* queueWhen(({ problem }) => problem !== undefined)).toMatchObject({
        held: true,
        folders: [{ id: 'a' }],
        problem: { message: 'Choose a preset in Settings › Translation › Manga.' },
      })
    }),
  )

  test(
    'retries only the pages that failed, even when runs overwrite',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      let broken = true

      const { client, folder, requests, settle, translate, withPreset, finishedRuns } =
        yield* setup({
          reply: (request) =>
            broken && request.prompt.includes('PAGE 2') && !request.prompt.includes('PAGE 3')
              ? 'Sorry, I cannot.'
              : linesReply(request.prompt),
        })

      yield* withPreset({ existingPages: 'overwrite', retryAttempts: 1 })

      const run = yield* settle(yield* translate(folder))

      expect(run).toMatchObject({ status: 'partial', pages: { done: 2, failed: 1 } })

      yield* fs.makeDirectory(path.join(folder, 'translated'))

      for (const page of ['1.jpg', '2.jpg', '3.jpg']) {
        yield* fs.writeFileString(path.join(folder, 'translated', page), 'EN')
      }

      broken = false
      yield* Ref.set(requests, [])
      yield* client.retryMangaRun({ runId: run.id })

      expect((yield* finishedRuns(2))[0]).toMatchObject({
        status: 'translated',
        pages: { total: 3, done: 1, skipped: 2 },
      })

      expect(yield* Ref.get(requests)).toHaveLength(1)
    }),
  )

  test(
    'needs a preset and the plugin before it starts',
    Effect.gen(function* () {
      const { client, folder, withPreset } = yield* setup({ installed: false })

      expect(yield* Effect.flip(client.addMangaFolders({ folders: [folder] }))).toMatchObject({
        field: 'presetId',
      })

      yield* withPreset()

      expect(yield* Effect.flip(client.addMangaFolders({ folders: [folder] }))).toMatchObject({
        reason: 'plugin-missing',
      })
    }),
  )

  test(
    'shows the engine preparing for the graphics card while a run goes on',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const { client, folder, root, settle, withPreset, translate } = yield* setup({
        warmUntil: 'release',
      })

      yield* withPreset()

      const runId = yield* translate(folder)

      const warming = yield* client.watchMangaRuntime().pipe(
        Stream.filter((state) => state.warming !== undefined),
        Stream.runHead,
      )

      expect(Option.map(warming, (state) => state.warming)).toEqual(
        Option.some({ done: 1, total: 3 }),
      )

      yield* settle(runId)

      const listening = yield* Deferred.make<void>()

      const next = yield* client.watchMangaRuntime().pipe(
        Stream.tap(() => Deferred.succeed(listening, undefined)),
        Stream.filter((state) => state.warming?.done === 2),
        Stream.runHead,
        Effect.forkChild,
      )

      yield* Deferred.await(listening)
      yield* fs.writeFileString(path.join(root, 'release'), '')

      expect(Option.isSome(yield* Fiber.join(next))).toBe(true)
    }),
  )

  test(
    'translates every page with the preset, after the pages before it',
    Effect.gen(function* () {
      const { folder, requests, settle, withPreset, translate } = yield* setup()

      yield* withPreset()

      const run = yield* settle(yield* translate(folder))
      const sent = yield* Ref.get(requests)

      expect(run).toMatchObject({ status: 'translated', pages: { total: 3, done: 3, failed: 0 } })
      expect(run.recentPages).toBeUndefined()

      expect(sent.map((request) => request.prompt)).toEqual([
        'SCRIPT\nPAGE 1\n1 text0\n\nTASK\nTranslate lines 1.',
        'SCRIPT\nPAGE 1\n1 text0\nPAGE 2\n2 text1\n\nTASK\nTranslate lines 2.',
        'SCRIPT\nPAGE 1\n1 text0\nPAGE 2\n2 text1\nPAGE 3\n3 text2\n\nTASK\nTranslate lines 3.',
      ])

      expect(sent[0]?.system).toContain('native-level English')
      expect(run.usage).toEqual({ inputTokens: 30, outputTokens: 15, costUsd: 0.03 })
    }),
  )

  test(
    'reads the whole book before it asks for the translation',
    Effect.gen(function* () {
      const { folder, requests, settle, withPreset, translate } = yield* setup({ readsAhead: true })

      yield* withPreset()

      const run = yield* settle(yield* translate(folder))
      const sent = yield* Ref.get(requests)

      expect(run).toMatchObject({ status: 'translated', pages: { total: 3, done: 3, failed: 0 } })
      expect(sent).toHaveLength(1)
      expect(sent[0]?.prompt).toContain('PAGE 1\n1 text0\nPAGE 2\n2 text1 (?)\nPAGE 3\n3 text2')
      expect(sent[0]?.prompt).toContain('First write the cast')
      expect(run.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: 0.01 })
    }),
  )

  test(
    'translates the chapters of a folder as books of their own',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { root, requests, settle, withPreset, translate } = yield* setup({ readsAhead: true })
      const series = path.join(root, 'series')

      for (const chapter of ['Chapter 1', 'Chapter 2']) {
        yield* fs.makeDirectory(path.join(series, chapter), { recursive: true })
        yield* fs.writeFileString(path.join(series, chapter, '1.jpg'), '')
        yield* fs.writeFileString(path.join(series, chapter, '2.jpg'), '')
      }

      yield* withPreset()

      const run = yield* settle(yield* translate(series))

      expect(run).toMatchObject({ status: 'translated', pages: { done: 4 } })
      expect(yield* Ref.get(requests)).toHaveLength(2)
    }),
  )

  test(
    'counts the pages that are read and cleaned while the book is translated',
    Effect.gen(function* () {
      const { client, folder, settle, withPreset, translate } = yield* setup({ readsAhead: true })

      yield* withPreset()

      const progress = yield* client.watchMangaRuns().pipe(
        Stream.map((runs) => runs[0]?.pages),
        Stream.filter((pages) => pages?.cleaned !== undefined),
        Stream.runHead,
        Effect.forkChild,
      )

      yield* settle(yield* translate(folder))

      const pages = Option.getOrThrow(yield* Fiber.join(progress))

      expect(pages?.cleaned).toBeGreaterThan(0)
      expect(pages?.read).toBeGreaterThanOrEqual(pages?.cleaned ?? 0)
    }),
  )

  test(
    'tells the user when a run finishes',
    Effect.gen(function* () {
      const { folder, settle, withPreset, background, translate } = yield* setup()
      const notices = yield* background.notices

      yield* withPreset()
      yield* settle(yield* translate(folder))

      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      expect(shown?.title).toMatch(/is translated$/)
      expect(shown?.body).toBe('3 of 3 pages')
    }),
  )

  test(
    'translates a folder of chapters into each chapter and opens the first one',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { root, settle, withPreset, background, translate } = yield* setup()
      const anthology = path.join(root, 'anthology')
      const notices = yield* background.notices

      for (const chapter of ['Opening', 'Finale']) {
        yield* fs.makeDirectory(path.join(anthology, chapter), { recursive: true })
        yield* fs.writeFileString(path.join(anthology, chapter, '1.jpg'), '')
      }

      yield* withPreset()

      const run = yield* settle(yield* translate(anthology))
      const [shown] = yield* notices.pipe(Stream.take(1), Stream.runCollect)

      expect(run).toMatchObject({ status: 'translated', outputFolder: anthology })

      expect(shown?.target).toEqual(
        OpenGallery.make({
          folder: path.join(anthology, 'Finale'),
          page: 0,
          version: 'translated',
        }),
      )

      expect(shown?.buttons.at(-1)).toMatchObject({ path: anthology })
    }),
  )

  test(
    'asks again when a reply misses lines, then gives the page up',
    Effect.gen(function* () {
      const { folder, requests, settle, withPreset, translate } = yield* setup({
        reply: () => 'Sorry, I cannot.',
      })

      yield* withPreset({ retryAttempts: 2 })

      const run = yield* settle(yield* translate(folder))

      expect(run.status).toBe('failed')
      expect(run.pages.failed).toBe(3)

      expect(run.problems[0]).toEqual({
        page: '1.jpg',
        message: 'The reply did not have every numbered line.',
      })

      expect((yield* Ref.get(requests)).length).toBe(6)
    }),
  )

  test(
    'skips pages that already have a translation',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { folder, settle, withPreset, translate } = yield* setup()

      yield* withPreset()
      yield* fs.makeDirectory(path.join(folder, 'translated'))
      yield* fs.writeFileString(path.join(folder, 'translated', '1.jpg'), '')

      const run = yield* settle(yield* translate(folder))

      expect(run.pages).toEqual({ total: 3, done: 2, failed: 0, skipped: 1 })
    }),
  )

  test(
    'keeps presets it uses from being deleted unnoticed',
    Effect.gen(function* () {
      const { references, withPreset } = yield* setup()

      yield* withPreset()

      expect(yield* references.areasUsing(new Set(['preset-1']))).toEqual(['Manga translation'])
    }),
  )
})

describe('recentPages', () => {
  const pages = ['1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg', '6.jpg'].map((name) => ({
    name,
    source: name,
    output: name,
    translated: false,
  }))

  it('shows the last finished pages, the ones in progress and the next one', () => {
    const tracked = new Map([
      [0, { status: 'done' as const, startedAt: 0, regions: 7, seconds: 9.8 }],
      [1, { status: 'done' as const, startedAt: 0, regions: 0, seconds: 1 }],
      [2, { status: 'failed' as const, startedAt: 0, message: 'No reply.', seconds: 4 }],
      [3, { status: 'done' as const, startedAt: 0, regions: 3, seconds: 5 }],
      [4, { status: 'running' as const, startedAt: 0, stage: 'lettering' as const }],
    ])

    expect(recentPages(pages, tracked, [0, 1, 2, 3])).toEqual([
      { name: '2.jpg', status: 'done', regions: 0, seconds: 1 },
      { name: '3.jpg', status: 'failed', message: 'No reply.', seconds: 4 },
      { name: '4.jpg', status: 'done', regions: 3, seconds: 5 },
      { name: '5.jpg', status: 'running', stage: 'lettering' },
      { name: '6.jpg', status: 'pending' },
    ])
  })

  it('shows one of the pages that wait for the translation, after those in progress', () => {
    const waiting = { status: 'running' as const, startedAt: 0, stage: 'translating' as const }

    const tracked = new Map([
      [0, { ...waiting, waitingSince: 5 }],
      [1, { ...waiting, waitingSince: 6 }],
      [2, { status: 'running' as const, startedAt: 0, stage: 'reading' as const }],
    ])

    expect(recentPages(pages, tracked, [])).toEqual([
      { name: '3.jpg', status: 'running', stage: 'reading' },
      { name: '1.jpg', status: 'running', stage: 'translating' },
      { name: '4.jpg', status: 'pending' },
    ])
  })

  it.live('cancels a run whose worker is still starting', () =>
    Effect.gen(function* () {
      const { client, folder, settle, withPreset, translate } = yield* setup({ silentWorker: true })

      yield* withPreset()

      const runId = yield* translate(folder)

      yield* client.watchMangaRuntime().pipe(
        Stream.filter((state) => state.status === 'starting'),
        Stream.runHead,
      )

      yield* client.cancelMangaRun({ runId })

      expect((yield* settle(runId).pipe(Effect.timeout('10 seconds'))).status).toBe('cancelled')

      const again = yield* translate(folder)

      yield* client.cancelMangaRun({ runId: again })

      expect((yield* settle(again).pipe(Effect.timeout('10 seconds'))).status).toBe('cancelled')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the translations Wenbu 0.8 made and reads the one chapter there is', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { root, requests, settle, withPreset, translate } = yield* setup()
      const series = path.join(root, 'series')
      const earlier = path.join(series, 'translated', 'Chapter 1')

      yield* withPreset()
      yield* fs.makeDirectory(earlier, { recursive: true })
      yield* fs.makeDirectory(path.join(series, 'Chapter 1'))
      yield* fs.writeFileString(path.join(series, 'Chapter 1', '1.jpg'), '')
      yield* fs.writeFileString(path.join(earlier, '1.jpg'), 'EN')

      const run = yield* settle(yield* translate(series))

      expect(run).toMatchObject({
        status: 'translated',
        readFolder: path.join(series, 'Chapter 1'),
        pages: { total: 1, skipped: 1 },
      })

      expect(yield* Ref.get(requests)).toHaveLength(0)

      expect(yield* fs.readFileString(path.join(series, 'Chapter 1', 'translated', '1.jpg'))).toBe(
        'EN',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // File times are real, so these tests need the real clock.
  const liveTest = <E>(
    name: string,
    body: Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>,
  ) => it.live(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 20_000)

  const translatedBefore = Effect.fnUntraced(function* (
    folder: string,
    names: ReadonlyArray<string>,
  ) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const translated = path.join(folder, 'translated')

    yield* fs.makeDirectory(translated, { recursive: true })

    for (const name of names) {
      yield* fs.writeFileString(path.join(translated, name), 'old')
      yield* fs.utimes(path.join(translated, name), 1_700_000_000, 1_700_000_000)
    }

    const saved = Effect.gen(function* () {
      const found = (yield* fs.readDirectory(translated)).toSorted()

      return yield* Effect.forEach(found, (name) =>
        Effect.map(fs.readFileString(path.join(translated, name)), (text) => `${name} ${text}`),
      )
    })

    return { saved }
  })

  liveTest(
    'retranslates a whole gallery without its chapter folders, even when runs skip',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { client, folder, withPreset, finishedRuns } = yield* setup({ savesPages: true })
      const { saved } = yield* translatedBefore(folder, ['1.jpg', '2.jpg', '3.jpg'])

      yield* fs.makeDirectory(path.join(folder, 'Extra'))
      yield* fs.writeFileString(path.join(folder, 'Extra', '1.jpg'), '')
      yield* withPreset({ existingPages: 'skip' })
      yield* client.retranslateMangaFolder({ folder })

      expect((yield* finishedRuns(1))[0]).toMatchObject({
        status: 'translated',
        folder,
        outputFolder: path.join(folder, 'translated'),
        pages: { total: 3, done: 3, skipped: 0 },
      })

      expect(yield* saved).toEqual(['1.jpg new', '2.jpg new', '3.jpg new'])
      expect(yield* fs.exists(path.join(folder, 'Extra', 'translated'))).toBe(false)
    }),
  )

  liveTest(
    'keeps the old translation of a page that fails, and retries only that page',
    Effect.gen(function* () {
      let broken = true

      const { client, folder, withPreset, finishedRuns } = yield* setup({
        savesPages: true,
        reply: (request) =>
          broken && request.prompt.includes('PAGE 2') && !request.prompt.includes('PAGE 3')
            ? 'Sorry, I cannot.'
            : linesReply(request.prompt),
      })

      const { saved } = yield* translatedBefore(folder, ['1.jpg', '2.jpg', '3.jpg'])

      yield* withPreset({ existingPages: 'skip', retryAttempts: 1 })
      yield* client.retranslateMangaFolder({ folder })

      const [run] = yield* finishedRuns(1)

      expect(run).toMatchObject({ status: 'partial', pages: { done: 2, failed: 1 } })
      expect(yield* saved).toEqual(['1.jpg new', '2.jpg old', '3.jpg new'])

      broken = false
      yield* client.retryMangaRun({ runId: run?.id ?? '' })

      expect((yield* finishedRuns(2))[0]).toMatchObject({
        status: 'translated',
        pages: { total: 3, done: 1, skipped: 2 },
      })

      expect(yield* saved).toEqual(['1.jpg new', '2.jpg new', '3.jpg new'])
    }),
  )

  liveTest(
    'replaces translations saved in another format',
    Effect.gen(function* () {
      const { client, folder, withPreset, finishedRuns } = yield* setup({ savesPages: true })
      const { saved } = yield* translatedBefore(folder, ['1.jpg', '2.webp', '9.jpg'])

      yield* withPreset({ outputFormat: 'png' })
      yield* client.retranslateMangaFolder({ folder })
      yield* finishedRuns(1)

      expect(yield* saved).toEqual(['1.png new', '2.png new', '3.png new', '9.jpg old'])
    }),
  )

  test(
    'refuses to retranslate a gallery without original pages, or one already waiting',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { client, folder, root, withPreset } = yield* setup()
      const empty = path.join(root, 'empty')

      yield* fs.makeDirectory(path.join(empty, 'translated'), { recursive: true })
      yield* fs.writeFileString(path.join(empty, 'translated', '1.jpg'), 'old')
      yield* withPreset()
      yield* client.holdMangaQueue({ held: true })

      expect(yield* Effect.flip(client.retranslateMangaFolder({ folder: empty }))).toMatchObject({
        reason: 'invalid',
      })

      yield* client.addMangaFolders({ folders: [folder, path.join(root, 'empty')] })
      yield* client.holdMangaQueue({ held: true })

      expect(yield* Effect.flip(client.retranslateMangaFolder({ folder }))).toMatchObject({
        reason: 'conflict',
      })
    }),
  )

  test(
    'knows which galleries the queue holds',
    Effect.gen(function* () {
      const path = yield* Path.Path

      const { galleries, mangaTranslation, root } = yield* setup({ queued: ['series'] })
      const translator = Option.getOrThrow(yield* mangaTranslation.translator)
      const series = galleries['series'] ?? ''

      expect(yield* translator.busy(series)).toBe(true)
      expect(yield* translator.busy(path.join(series, 'Chapter 1'))).toBe(true)
      expect(yield* translator.busy(path.join(root, 'series 2'))).toBe(false)
      expect(yield* translator.busy(root)).toBe(false)
    }),
  )
})
