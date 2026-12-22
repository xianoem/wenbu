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
import { defaultMangaSettings, MangaRpc, type MangaRun, type MangaSettings } from '#contract/Manga'
import type { Plugin } from '#contract/Plugins'
import { NotEnoughSpace, reserveBytes } from '#contract/Storage'
import { Background } from '../background/Background'
import { type CompletionRequest, LlmClient } from '../llm/LlmClient'
import { PresetReferences } from '../llm/PresetReferences'
import * as Database from '../platform/Database'
import { DiskSpace } from '../platform/DiskSpace'
import { Plugins } from '../plugins/Plugins'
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
  } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const folder = path.join(root, 'gallery')
  const requests = yield* Ref.make<ReadonlyArray<CompletionRequest>>([])
  const installed = options.installed ?? true

  const reply: Reply =
    options.reply ?? ((request) => request.prompt.replaceAll(/<\|(\d+)\|>/g, '<|$1|>EN '))

  yield* fs.makeDirectory(folder)

  for (const page of ['1.jpg', '2.jpg', '3.jpg']) {
    yield* fs.writeFileString(path.join(folder, page), '')
  }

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
            engine: 'manga-image-translator' as const,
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
      env: { ...warmEnv, ...(options.silentWorker === true ? { FAKE_SILENT: '1' } : {}) },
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

  const withPreset = (change: Partial<MangaSettings> = {}) =>
    client.saveMangaSettings({ ...defaultMangaSettings, presetId: 'preset-1', ...change })

  return {
    client,
    folder,
    root,
    requests,
    settle,
    withPreset,
    references: Context.get(context, PresetReferences),
    background: Context.get(context, Background),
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
    'refuses to start when the drive cannot hold the translated pages',
    Effect.gen(function* () {
      const { client, folder, withPreset } = yield* setup({ freeBytes: reserveBytes })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      yield* fs.writeFile(path.join(folder, '1.jpg'), new Uint8Array(10))
      yield* withPreset()

      expect(yield* Effect.flip(client.startMangaRun({ folder }))).toBeInstanceOf(NotEnoughSpace)
    }),
  )

  test(
    'stops the run when the drive fills up before a page',
    Effect.gen(function* () {
      const { client, folder, withPreset, settle } = yield* setup({ freeBytes: reserveBytes })

      yield* withPreset()

      const run = yield* settle(yield* client.startMangaRun({ folder }))

      expect(run).toMatchObject({ status: 'failed', space: { freeBytes: reserveBytes } })
    }),
  )

  test(
    'counts the pages of a folder',
    Effect.gen(function* () {
      const { client, folder } = yield* setup()
      const checked = yield* client.checkMangaFolder({ folder })

      expect(checked).toMatchObject({ pages: 3, translatedPages: 0 })
      expect(checked.outputFolder.endsWith('translated')).toBe(true)
    }),
  )

  test(
    'needs a preset and the plugin before it starts',
    Effect.gen(function* () {
      const { client, folder, withPreset } = yield* setup({ installed: false })

      expect(yield* Effect.flip(client.startMangaRun({ folder }))).toMatchObject({
        field: 'presetId',
      })

      yield* withPreset()

      expect(yield* Effect.flip(client.startMangaRun({ folder }))).toMatchObject({
        reason: 'plugin-missing',
      })
    }),
  )

  test(
    'shows the engine preparing for the graphics card while a run goes on',
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { client, folder, root, settle, withPreset } = yield* setup({ warmUntil: 'release' })

      yield* withPreset()

      const runId = yield* client.startMangaRun({ folder })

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
    'translates every page with the preset, in numbered lines',
    Effect.gen(function* () {
      const { client, folder, requests, settle, withPreset } = yield* setup()

      yield* withPreset()

      const run = yield* settle(yield* client.startMangaRun({ folder }))
      const sent = yield* Ref.get(requests)

      expect(run).toMatchObject({ status: 'translated', pages: { total: 3, done: 3, failed: 0 } })
      expect(run.recentPages).toBeUndefined()

      expect(sent.map((request) => request.prompt).toSorted()).toEqual([
        '<|1|>text0',
        '<|1|>text1',
        '<|1|>text2',
      ])

      expect(sent[0]?.system).toContain('into English')
      expect(run.usage).toEqual({ inputTokens: 30, outputTokens: 15, costUsd: 0.03 })
    }),
  )

  test(
    'tells the user when a run finishes',
    Effect.gen(function* () {
      const { client, folder, settle, withPreset, background } = yield* setup()
      const notices = yield* background.notices

      yield* withPreset()
      yield* settle(yield* client.startMangaRun({ folder }))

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
      const { client, root, settle, withPreset, background } = yield* setup()
      const anthology = path.join(root, 'anthology')
      const notices = yield* background.notices

      for (const chapter of ['Opening', 'Finale']) {
        yield* fs.makeDirectory(path.join(anthology, chapter), { recursive: true })
        yield* fs.writeFileString(path.join(anthology, chapter, '1.jpg'), '')
      }

      yield* withPreset()

      const run = yield* settle(yield* client.startMangaRun({ folder: anthology }))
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
      const { client, folder, requests, settle, withPreset } = yield* setup({
        reply: () => 'Sorry, I cannot.',
      })

      yield* withPreset({ retryAttempts: 2 })

      const run = yield* settle(yield* client.startMangaRun({ folder }))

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
      const { client, folder, settle, withPreset } = yield* setup()

      yield* withPreset()
      yield* fs.makeDirectory(path.join(folder, 'translated'))
      yield* fs.writeFileString(path.join(folder, 'translated', '1.jpg'), '')

      const run = yield* settle(yield* client.startMangaRun({ folder }))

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

  it.live('cancels a run whose worker is still starting', () =>
    Effect.gen(function* () {
      const { client, folder, settle, withPreset } = yield* setup({ silentWorker: true })

      yield* withPreset()

      const runId = yield* client.startMangaRun({ folder })

      yield* client.watchMangaRuntime().pipe(
        Stream.filter((state) => state.status === 'starting'),
        Stream.runHead,
      )

      yield* client.cancelMangaRun({ runId })

      expect((yield* settle(runId).pipe(Effect.timeout('10 seconds'))).status).toBe('cancelled')

      const again = yield* client.startMangaRun({ folder })

      yield* client.cancelMangaRun({ runId: again })

      expect((yield* settle(again).pipe(Effect.timeout('10 seconds'))).status).toBe('cancelled')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the translations Wenbu 0.8 made and reads the one chapter there is', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { client, root, requests, settle, withPreset } = yield* setup()
      const series = path.join(root, 'series')
      const earlier = path.join(series, 'translated', 'Chapter 1')

      yield* withPreset()
      yield* fs.makeDirectory(earlier, { recursive: true })
      yield* fs.makeDirectory(path.join(series, 'Chapter 1'))
      yield* fs.writeFileString(path.join(series, 'Chapter 1', '1.jpg'), '')
      yield* fs.writeFileString(path.join(earlier, '1.jpg'), 'EN')

      const run = yield* settle(yield* client.startMangaRun({ folder: series }))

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
})
