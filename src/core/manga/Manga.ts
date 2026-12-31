import {
  Cause,
  Clock,
  Config,
  Crypto,
  DateTime,
  Effect,
  Fiber,
  FiberHandle,
  FileSystem,
  Option,
  Context,
  Path,
  Result,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { SqlClient, SqlSchema } from 'effect/sql'
import {
  defaultMangaSettings,
  languageName,
  MangaError,
  MangaQueue,
  MangaRpc,
  MangaRun,
  MangaRuntimeState,
  MangaSettings,
  type PageStage,
  type QueuedFolder,
  type RecentPage,
} from '#contract/Manga'
import { NotEnoughSpace, type SpaceShortfall } from '#contract/Storage'
import { OpenGallery } from '#contract/Background'
import { NoticeOpen, NoticeReveal } from '#contract/CoreMessages'
import { Background, type Notice } from '../background/Background'
import { LlmClient } from '../llm/LlmClient'
import { PresetReferences } from '../llm/PresetReferences'
import { DiskSpace, nextFileBytes } from '../platform/DiskSpace'
import * as SettingsStore from '../platform/SettingsStore'
import { Plugins } from '../plugins/Plugins'
import { gatherBooks } from './BookPages'
import {
  type BookOptions,
  type PageText,
  type RequestLimits,
  requestLimits,
  translateBook,
  translateLonePage,
} from './BookTranslator'
import { warmOnEngineChange } from './EngineWarmup'
import { MangaTranslation } from './MangaTranslation'
import { firstPage, isValidFolderName, listPages, type MangaPage, pagesFrom } from './MangaPages'
import { added, emptyQueue, finishedOne, held, moved, removed, reopened, taken } from './MangaQueue'
import { type MangaWorker, MangaRuntime, RunEvent, type RunHandle } from './MangaRuntime'
import { workerOptions } from './MangaOptions'

const RunRow = Schema.Struct({ run: Schema.fromJsonString(MangaRun) })

const encodeRun = Schema.encodeEffect(Schema.fromJsonString(MangaRun))

export const mangaSettingsKey = 'manga-translation'

const queueKey = 'manga-queue'

const historyLimit = 200

const problemLimit = 50

/** The timeout setting is for a request of about this many lines. */
const linesPerTimeout = 20

const stageLabels: Record<PageStage, string> = {
  detecting: 'finding text',
  reading: 'reading text',
  translating: 'translating',
  cleaning: 'cleaning',
  lettering: 'lettering',
}

const invalid = (field: string, message: string) =>
  new MangaError({ reason: 'invalid', field, message })

const isHexColor = (value: string) => /^#[\da-f]{6}$/i.test(value)

const between = (value: number, min: number, max: number) =>
  Number.isInteger(value) && value >= min && value <= max

const sanitize = (settings: MangaSettings) =>
  Effect.gen(function* () {
    const outputFolderName = settings.outputFolderName.trim()
    const font = settings.font.trim()

    if (!isValidFolderName(outputFolderName)) {
      return yield* invalid(
        'outputFolderName',
        'Enter a folder name without slashes or special characters.',
      )
    }

    if (font === '') {
      return yield* invalid('font', 'Choose a font.')
    }

    if (
      !between(settings.minFontSize, 6, 200) ||
      !between(settings.maxFontSize, settings.minFontSize, 300)
    ) {
      return yield* invalid(
        'maxFontSize',
        'The largest size must be at least the smallest, and both between 6 and 300.',
      )
    }

    if (settings.textColor !== 'auto' && !isHexColor(settings.textColor)) {
      return yield* invalid('textColor', 'Choose a text colour.')
    }

    if (!isHexColor(settings.borderColor)) {
      return yield* invalid('borderColor', 'Choose an outline colour.')
    }

    if (!between(settings.timeoutSeconds, 5, 900)) {
      return yield* invalid('timeoutSeconds', 'Use a timeout between 5 and 900 seconds.')
    }

    if (!between(settings.retryAttempts, 1, 10)) {
      return yield* invalid('retryAttempts', 'Use between 1 and 10 attempts.')
    }

    if (!between(settings.parallelRequests, 1, 16)) {
      return yield* invalid('parallelRequests', 'Use between 1 and 16 requests at once.')
    }

    if (!between(settings.pagesAhead, 1, 8)) {
      return yield* invalid('pagesAhead', 'Use between 1 and 8 pages ahead.')
    }

    if (!between(settings.outputQuality, 1, 100)) {
      return yield* invalid('outputQuality', 'Use a quality between 1 and 100.')
    }

    return { ...settings, presetId: settings.presetId.trim(), outputFolderName, font }
  })

export const readableError = (message: string) => message.replace(/^\w+\.\w+: /, '')

interface TrackedPage {
  readonly status: 'running' | 'done' | 'failed'
  /** Later than its real start by the time it waited. */
  readonly startedAt: number
  readonly stage?: PageStage
  /** Set while the page is read and waits to be cleaned, or for its translation. */
  readonly waitingSince?: number
  readonly cleaned?: boolean
  readonly regions?: number
  readonly seconds?: number
  readonly message?: string
}

const finishedShown = 3

export const recentPages = (
  pages: ReadonlyArray<MangaPage>,
  tracked: ReadonlyMap<number, TrackedPage>,
  finishedOrder: ReadonlyArray<number>,
): ReadonlyArray<RecentPage> => {
  const nameOf = (page: number) => pages[page]?.name ?? `page ${page + 1}`

  const finished = finishedOrder.slice(-finishedShown).map((page): RecentPage => {
    const { status, regions, seconds, message } = tracked.get(page) ?? { status: 'done' }

    return {
      name: nameOf(page),
      status: status === 'failed' ? 'failed' : 'done',
      ...(regions === undefined ? {} : { regions }),
      ...(seconds === undefined ? {} : { seconds }),
      ...(message === undefined ? {} : { message }),
    }
  })

  const inProgress = [...tracked]
    .filter(([, page]) => page.status === 'running')
    .toSorted(([left], [right]) => left - right)

  const working = inProgress.filter(([, page]) => page.waitingSince === undefined)
  const waiting = inProgress.filter(([, page]) => page.waitingSince !== undefined)

  const running = [...working, ...waiting.slice(0, 1)].map(([page, { stage }]): RecentPage => ({
    name: nameOf(page),
    status: 'running',
    ...(stage === undefined ? {} : { stage }),
  }))

  const next = pages.findIndex((_, page) => !tracked.has(page))

  return [
    ...finished,
    ...running,
    ...(next === -1 ? [] : [{ name: nameOf(next), status: 'pending' as const }]),
  ]
}

type WantedFolder = Pick<QueuedFolder, 'folder' | 'retryPages' | 'redoBefore'>

interface Ready {
  readonly settings: MangaSettings
  readonly presetName: string
  readonly limits: RequestLimits
  readonly plugin: MangaWorker
}

type Outcome =
  | { readonly cancelled: boolean; readonly seconds: number | undefined }
  | { readonly error: string }

interface Usage {
  inputTokens: number
  outputTokens: number
  costUsd: number | undefined
}

export const MangaRpcLive = MangaRpc.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const llm = yield* LlmClient
    const plugins = yield* Plugins
    const runtime = yield* MangaRuntime
    const crypto = yield* Crypto.Crypto
    const fs = yield* FileSystem.FileSystem
    const disk = yield* DiskSpace
    const resources = yield* Config.String('WENBU_RESOURCES_DIR')
    const dataDir = yield* Config.String('WENBU_DATA_DIR')
    const files = yield* Effect.context<Path.Path | FileSystem.FileSystem>()
    const background = yield* Background
    const mangaTranslation = yield* MangaTranslation

    const keyValues = yield* KeyValueStore.KeyValueStore
    const store = SettingsStore.make(keyValues, MangaSettings, defaultMangaSettings)
    const queueStore = SettingsStore.make(keyValues, MangaQueue, emptyQueue)

    const queue = yield* SubscriptionRef.make(
      reopened(yield* Effect.orDie(queueStore.get(queueKey))),
    )

    yield* SubscriptionRef.changes(queue).pipe(
      Stream.runForEach((current) => Effect.orDie(queueStore.set(queueKey, current))),
      Effect.forkScoped,
    )

    yield* Effect.forkScoped(warmOnEngineChange(plugins, runtime))

    const active = yield* FiberHandle.make()
    const handle = yield* SubscriptionRef.make<Option.Option<RunHandle>>(Option.none())

    const now = Effect.map(DateTime.now, DateTime.formatIso)

    const recentRuns = SqlSchema.findAll({
      Request: Schema.Number,
      Result: RunRow,
      execute: (limit) => sql`SELECT run FROM manga_runs ORDER BY started_at DESC LIMIT ${limit}`,
    })

    const save = Effect.fnUntraced(function* (run: MangaRun) {
      const json = yield* encodeRun(run)

      yield* sql`INSERT INTO manga_runs ${sql.insert({
        id: run.id,
        started_at: run.startedAt,
        status: run.status,
        run: json,
      })} ON CONFLICT(id) DO UPDATE SET status = excluded.status, run = excluded.run`
    }, Effect.orDie)

    for (const { run } of yield* Effect.orDie(recentRuns(historyLimit))) {
      if (run.status === 'running') {
        const { activity: _activity, recentPages: _recentPages, ...rest } = run

        yield* save(
          MangaRun.make({
            ...rest,
            status: 'failed',
            error: 'Wenbu closed before this run finished. Retry it to translate the rest.',
          }),
        )
      }
    }

    const runs = yield* SubscriptionRef.make<ReadonlyArray<MangaRun>>(
      (yield* Effect.orDie(recentRuns(historyLimit))).map((row) => row.run),
    )

    const update = (id: string, change: (run: MangaRun) => MangaRun) =>
      SubscriptionRef.update(runs, (all) => all.map((run) => (run.id === id ? change(run) : run)))

    /** Keeps the pages done so far, for when Wenbu closes before the run ends. */
    const saveCurrent = Effect.fnUntraced(function* (id: string) {
      const run = (yield* SubscriptionRef.get(runs)).find((candidate) => candidate.id === id)

      yield* run === undefined ? Effect.void : save(run)
    })

    const getSettings = Effect.orDie(store.get(mangaSettingsKey))

    const hasNoCover = (run: MangaRun) => run.cover === undefined && run.status !== 'running'

    // Runs from before 0.12 have no cover yet.
    yield* Effect.gen(function* () {
      const settings = yield* getSettings

      for (const { id, folder } of (yield* SubscriptionRef.get(runs)).filter(hasNoCover)) {
        const cover = yield* firstPage(folder, settings.outputFolderName)

        if (Option.isSome(cover)) {
          yield* update(id, (run) => MangaRun.make({ ...run, cover: cover.value }))
          yield* saveCurrent(id)
        }
      }
    }).pipe(Effect.provideContext(files), Effect.forkScoped)

    yield* (yield* PresetReferences).register({
      area: 'Manga translation',
      uses: (presetIds) => Effect.map(getSettings, (settings) => presetIds.has(settings.presetId)),
      clear: (presetIds) =>
        Effect.flatMap(getSettings, (settings) =>
          presetIds.has(settings.presetId)
            ? Effect.orDie(store.set(mangaSettingsKey, { ...settings, presetId: '' }))
            : Effect.void,
        ),
    })

    const enabledEngine = Effect.flatMap(plugins.mangaEngine, (engine) =>
      Option.match(engine, {
        onNone: () =>
          Effect.fail(
            new MangaError({
              reason: 'plugin-missing',
              message: 'Install a manga engine on the Plugins page first.',
            }),
          ),
        onSome: Effect.succeed,
      }),
    )

    /** Removes a page's translations in other formats, now that its new one is saved. */
    const replaceOthers = Effect.fnUntraced(
      function* (page: MangaPage | undefined) {
        if (page?.replaces === undefined || !(yield* fs.exists(page.output))) {
          return
        }

        yield* Effect.forEach(page.replaces, (file) => fs.remove(file, { force: true }), {
          discard: true,
        })
      },
      Effect.ignore({ log: 'Warn' }),
    )

    /** Copies translations from where Wenbu 0.8 kept them, so Galleries finds them too. */
    const bringOver = Effect.fnUntraced(function* (pages: ReadonlyArray<MangaPage>) {
      const { dirname } = Context.get(files, Path.Path)

      for (const page of pages) {
        if (page.earlier !== undefined) {
          yield* fs.makeDirectory(dirname(page.output), { recursive: true }).pipe(
            Effect.andThen(fs.copyFile(page.earlier, page.output)),
            Effect.mapError(
              () =>
                new MangaError({
                  reason: 'failed',
                  message: `The earlier translation of ${page.name} could not be copied.`,
                }),
            ),
          )
        }
      }
    })

    const bookOptions = Effect.fnUntraced(function* (
      { settings, limits }: Ready,
      usage: Usage,
      answer: BookOptions['answer'],
    ) {
      const turns = yield* Semaphore.make(settings.parallelRequests)

      const ask: BookOptions['ask'] = Effect.fnUntraced(function* ({ system, prompt, lines }) {
        const timeouts = Math.max(1, lines / linesPerTimeout)

        const completion = yield* llm
          .complete({
            presetId: settings.presetId,
            feature: 'manga',
            system,
            prompt,
            timeout: `${Math.ceil(settings.timeoutSeconds * timeouts)} seconds`,
          })
          .pipe(
            turns.withPermits(1),
            Effect.mapError(
              (error) =>
                new MangaError({ reason: 'failed', message: readableError(error.message) }),
            ),
          )

        usage.inputTokens += completion.usage.inputTokens
        usage.outputTokens += completion.usage.outputTokens

        if (completion.costUsd !== undefined) {
          usage.costUsd = (usage.costUsd ?? 0) + completion.costUsd
        }

        return completion.text
      })

      return {
        language: languageName(settings.targetLanguage),
        attempts: settings.retryAttempts,
        parallel: settings.parallelRequests,
        limits,
        ask,
        answer,
      } satisfies BookOptions
    })

    const runOptions = (settings: MangaSettings, folder: string) =>
      Effect.flatMap(plugins.installedFolder('screen-ai'), (screenAi) =>
        workerOptions(settings, folder, { resources, dataDir, screenAi }),
      ).pipe(Effect.provideContext(files))

    const execute = Effect.fnUntraced(function* (
      runId: string,
      ready: Ready,
      pages: ReadonlyArray<MangaPage>,
    ) {
      const { settings, plugin } = ready
      const readsAhead = plugin.engine === 'manga-engine'
      const { dirname } = Context.get(files, Path.Path)
      const bookOf = pages.map((page) => dirname(page.source))
      const books = gatherBooks(bookOf)
      const texts = new Map<number, PageText>()
      const requestIds = new Map<number, number>()
      const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: undefined }
      const problems: Array<{ page: string; message: string }> = []
      const nameOf = (page: number) => pages[page]?.name ?? `page ${page + 1}`
      const tracked = new Map<number, TrackedPage>()
      const finishedOrder: Array<number> = []
      let done = 0
      let failed = 0
      let space: SpaceShortfall | undefined

      const publishUsage = update(runId, (run) =>
        MangaRun.make({
          ...run,
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
          },
        }),
      )

      const pagesRead = () =>
        [...texts.keys()].filter((page) => tracked.get(page)?.status === 'running').length

      const pagesCleaned = () =>
        [...tracked.values()].filter((page) => page.status === 'running' && page.cleaned).length

      const progress = (activity?: string) =>
        update(runId, (run) => {
          const { activity: _previous, ...rest } = run
          const { read: _read, cleaned: _cleaned, ...counts } = run.pages
          const read = readsAhead ? pagesRead() : 0
          const cleaned = readsAhead ? pagesCleaned() : 0

          return MangaRun.make({
            ...rest,
            pages: {
              ...counts,
              done,
              failed,
              ...(read === 0 ? {} : { read }),
              ...(cleaned === 0 ? {} : { cleaned }),
            },
            problems: [...problems],
            recentPages: recentPages(pages, tracked, finishedOrder),
            ...(activity === undefined ? {} : { activity }),
          })
        })

      const enter = (page: number, stage: PageStage) =>
        Effect.map(Clock.currentTimeMillis, (millis) => {
          const { waitingSince = millis, ...current } = tracked.get(page) ?? {
            status: 'running' as const,
            startedAt: millis,
          }

          tracked.set(page, {
            ...current,
            startedAt: current.startedAt + millis - waitingSince,
            stage,
            ...(current.stage === 'cleaning' ? { cleaned: true } : {}),
            ...(readsAhead && stage === 'translating' ? { waitingSince: millis } : {}),
          })
        })

      const finishPage = (page: number, patch: Partial<TrackedPage>) =>
        Effect.flatMap(Clock.currentTimeMillis, (millis) => {
          const current = tracked.get(page) ?? { status: 'running' as const, startedAt: millis }

          tracked.set(page, { ...current, ...patch, seconds: (millis - current.startedAt) / 1000 })
          finishedOrder.push(page)

          return Effect.andThen(progress(), saveCurrent(runId))
        })

      const noteProblem = (page: number, message: string) => {
        if (problems.length < problemLimit) {
          problems.push({ page: nameOf(page), message })
        }
      }

      const run = yield* runtime.run(plugin, {
        options: yield* runOptions(settings, plugin.folder),
        pages: pages.map((page) => ({ source: page.source, output: page.output })),
      })

      yield* SubscriptionRef.set(handle, Option.some(run))

      const options = yield* bookOptions(ready, usage, (page, result) => {
        const id = requestIds.get(page)

        if (id === undefined) {
          return Effect.void
        }

        const reply = Result.match(result, {
          onSuccess: (translations) => ({ translations }),
          onFailure: (error) => ({ error: error.message }),
        })

        return Effect.andThen(run.answer(id, reply), publishUsage)
      })

      const translateGathered = (book: ReadonlyArray<PageText>) =>
        book.length === 0
          ? Effect.void
          : Effect.asVoid(Effect.forkScoped(translateBook(book, options)))

      const translateNow = (page: PageText) => {
        const earlier = [...texts.values()]
          .filter((other) => other.page < page.page && bookOf[other.page] === bookOf[page.page])
          .toSorted((left, right) => left.page - right.page)

        return Effect.asVoid(Effect.forkScoped(translateLonePage(page, earlier, options)))
      }

      const ensureSpace = (page: number) =>
        disk.ensure(pages[page]?.output ?? plugin.folder, nextFileBytes).pipe(
          Effect.catchTag('NotEnoughSpace', (error) => {
            space = error.shortfall

            return run.cancel
          }),
        )

      const outcome: { value: Outcome } = { value: { error: 'The run stopped.' } }

      yield* run.events.pipe(
        Stream.runForEach((event) =>
          RunEvent.$match(event, {
            LoadingModels: () => progress('Loading the models'),
            ModelsLoaded: () => progress('Starting'),
            PageStarted: ({ page }) =>
              ensureSpace(page).pipe(
                Effect.andThen(enter(page, 'detecting')),
                Effect.andThen(
                  progress(`Page ${page + 1} of ${pages.length}: ${stageLabels.detecting}`),
                ),
              ),
            Stage: ({ page, stage }) =>
              // The page is written long after it started when its book is read first.
              (readsAhead && stage === 'lettering' ? ensureSpace(page) : Effect.void).pipe(
                Effect.andThen(enter(page, stage)),
                Effect.andThen(
                  progress(`Page ${page + 1} of ${pages.length}: ${stageLabels[stage]}`),
                ),
              ),
            Translate: ({ id, ...page }) =>
              Effect.suspend(() => {
                requestIds.set(page.page, id)
                texts.set(page.page, page)

                return readsAhead ? translateGathered(books.read(page)) : translateNow(page)
              }),
            PagesRead: () => Effect.forEach(books.rest(), translateGathered, { discard: true }),
            PageDone: ({ page, regions }) =>
              Effect.suspend(() => {
                done += 1

                return Effect.logDebug('Manga page done').pipe(
                  Effect.annotateLogs({ page, regions }),
                  Effect.andThen(replaceOthers(pages[page])),
                  Effect.andThen(finishPage(page, { status: 'done', regions })),
                  Effect.andThen(translateGathered(books.settle(page))),
                )
              }),
            PageFailed: ({ page, message }) =>
              Effect.suspend(() => {
                failed += 1
                noteProblem(page, message)

                return Effect.andThen(
                  Effect.logWarning('Manga page failed').pipe(
                    Effect.annotateLogs({ page, error: message }),
                  ),
                  finishPage(page, { status: 'failed', message }),
                ).pipe(Effect.andThen(translateGathered(books.settle(page))))
              }),
            Done: ({ cancelled, seconds }) =>
              Effect.sync(() => (outcome.value = { cancelled, seconds })),
            Failed: ({ message }) => Effect.sync(() => (outcome.value = { error: message })),
          }),
        ),
        Effect.onInterrupt(() => run.cancel),
        Effect.scoped,
        Effect.ensuring(SubscriptionRef.set(handle, Option.none())),
      )

      return { outcome: outcome.value, done, failed, space }
    })

    const runNotice = (run: MangaRun): Notice => {
      const name = Context.get(files, Path.Path).basename(run.folder)
      const pages = `${run.pages.done} of ${run.pages.total} pages`

      const target = OpenGallery.make({
        folder: run.readFolder ?? run.folder,
        page: 0,
        version: 'translated',
      })

      if (run.status === 'translated' || run.status === 'partial') {
        return {
          kind: 'runs',
          title:
            run.status === 'translated' ? `${name} is translated` : `${name} is partly translated`,
          body: pages,
          target,
          buttons: [
            NoticeOpen.make({ label: 'Read', target }),
            NoticeReveal.make({ label: 'Show in folder', path: run.outputFolder }),
          ],
        }
      }

      return {
        kind: 'runs',
        title: `Translating ${name} stopped`,
        body: run.error ?? pages,
        buttons: [],
      }
    }

    yield* SubscriptionRef.changes(runs).pipe(
      Stream.runForEach((all) =>
        background.track(
          'manga',
          all
            .filter((run) => run.status === 'running')
            .map((run) => ({
              id: run.id,
              kind: 'manga' as const,
              title: Context.get(files, Path.Path).basename(run.folder),
              done: run.pages.done,
              total: run.pages.total,
            })),
        ),
      ),
      Effect.forkScoped,
    )

    const finish = Effect.fnUntraced(function* (
      runId: string,
      result: {
        status: MangaRun['status']
        seconds?: number | undefined
        error?: string | undefined
        space?: SpaceShortfall | undefined
      },
    ) {
      const finishedAt = yield* now

      yield* update(runId, (run) => {
        const {
          activity: _activity,
          error: _error,
          seconds: _seconds,
          recentPages: _recentPages,
          ...rest
        } = run

        return MangaRun.make({
          ...rest,
          status: result.status,
          finishedAt,
          ...(result.seconds === undefined ? {} : { seconds: result.seconds }),
          ...(result.error === undefined ? {} : { error: result.error }),
          ...(result.space === undefined ? {} : { space: result.space }),
        })
      })

      const run = (yield* SubscriptionRef.get(runs)).find((candidate) => candidate.id === runId)

      if (run !== undefined) {
        yield* save(run)
      }

      if (run !== undefined && result.status !== 'cancelled') {
        yield* background.notify(runNotice(run))
      }

      yield* (result.status === 'failed' ? Effect.logWarning : Effect.logInfo)(
        'Manga run finished',
      ).pipe(
        Effect.annotateLogs({
          run: runId,
          status: result.status,
          done: run?.pages.done,
          failed: run?.pages.failed,
          seconds: result.seconds,
          error: result.error,
        }),
      )
    })

    const readyToRun = Effect.gen(function* () {
      const settings = yield* getSettings

      if (settings.presetId === '') {
        return yield* invalid('presetId', 'Choose a preset in Settings › Translation › Manga.')
      }

      const preset = yield* llm
        .describe(settings.presetId)
        .pipe(
          Effect.mapError(() =>
            invalid('presetId', 'The chosen preset no longer exists. Choose another.'),
          ),
        )

      return {
        settings,
        presetName: `${preset.presetName} · ${preset.modelName}`,
        limits: requestLimits(preset),
        plugin: yield* enabledEngine,
      }
    })

    const wantedPages = (
      { retryPages, redoBefore }: WantedFolder,
      settings: MangaSettings,
      pages: ReadonlyArray<MangaPage>,
    ) => {
      if (redoBefore !== undefined) {
        return pagesFrom(pages, redoBefore).pipe(Effect.provideContext(files))
      }

      if (retryPages !== undefined) {
        return Effect.succeed(
          pages.filter((page) => !page.translated || retryPages.includes(page.name)),
        )
      }

      return Effect.succeed(
        settings.existingPages === 'skip' ? pages.filter((page) => !page.translated) : pages,
      )
    }

    const pagesFor = Effect.fnUntraced(function* (wanted: WantedFolder, settings: MangaSettings) {
      const { outputFolder, pages } = yield* listPages(wanted.folder.trim(), settings, {
        subfolders: wanted.redoBefore === undefined,
      }).pipe(Effect.provideContext(files))

      if (pages.length === 0) {
        return yield* new MangaError({
          reason: 'invalid',
          message: 'The folder has no manga pages.',
        })
      }

      return { outputFolder, pages, todo: yield* wantedPages(wanted, settings, pages) }
    })

    const newRun = Effect.fnUntraced(function* (
      queued: QueuedFolder,
      { settings, presetName }: Ready,
      details: Pick<MangaRun, 'outputFolder' | 'pages'> & {
        readonly cover?: string | undefined
        readonly readFolder?: string | undefined
      },
    ) {
      const cover = details.cover ?? queued.cover

      return MangaRun.make({
        id: yield* Effect.orDie(crypto.randomUUIDv7()),
        folder: queued.folder,
        outputFolder: details.outputFolder,
        ...(details.readFolder === undefined ? {} : { readFolder: details.readFolder }),
        ...(cover === undefined ? {} : { cover }),
        status: 'running',
        startedAt: yield* now,
        ...(queued.redoBefore === undefined ? {} : { redoBefore: queued.redoBefore }),
        presetName,
        targetLanguage: settings.targetLanguage,
        pages: details.pages,
        activity: 'Starting the manga worker',
        usage: { inputTokens: 0, outputTokens: 0 },
        problems: [],
      })
    })

    /** Takes the folder out of the queue as its run appears, or not at all. */
    const begin = Effect.fnUntraced(function* (queued: QueuedFolder, run: MangaRun) {
      if (!(yield* SubscriptionRef.modify(queue, (current) => taken(current, queued.id)))) {
        return false
      }

      yield* SubscriptionRef.update(runs, (all) => [run, ...all].slice(0, historyLimit))
      yield* save(run)

      return true
    })

    const holdQueue = (problem: NonNullable<MangaQueue['problem']>) =>
      SubscriptionRef.update(queue, (current) => held(current, true, problem))

    const translateFolder = Effect.fn('Manga.translateFolder')(function* (queued: QueuedFolder) {
      const ready = yield* readyToRun
      const { settings } = ready

      const found = yield* pagesFor(queued, settings).pipe(
        Effect.tap(({ outputFolder, pages, todo }) =>
          Effect.gen(function* () {
            const sourceBytes = yield* Effect.forEach(todo, (page) =>
              fs.stat(page.source).pipe(
                Effect.map((info) => Number(info.size)),
                Effect.orElseSucceed(() => 0),
              ),
            )

            yield* disk.ensure(outputFolder, 2 * sourceBytes.reduce((sum, size) => sum + size, 0))

            if (settings.existingPages === 'skip') {
              yield* bringOver(pages)
            }
          }),
        ),
        Effect.map((work) => Result.succeed(work)),
        Effect.catchTag('MangaError', (error) => Effect.succeed(Result.fail(error))),
      )

      if (Result.isFailure(found)) {
        const { total, left } = queued.pages

        const run = yield* newRun(queued, ready, {
          outputFolder: queued.folder,
          pages: { total, done: 0, failed: 0, skipped: total - left },
        })

        if (yield* begin(queued, run)) {
          yield* finish(run.id, { status: 'failed', error: found.failure.message })
        }

        return
      }

      const { outputFolder, pages, todo } = found.success
      const skipped = pages.length - todo.length
      const path = Context.get(files, Path.Path)
      const firstGallery = path.dirname(pages[0]?.source ?? queued.folder)
      const inSubfolder = path.resolve(firstGallery) !== path.resolve(queued.folder)

      const run = yield* newRun(queued, ready, {
        outputFolder,
        cover: pages[0]?.source,
        readFolder: inSubfolder ? firstGallery : undefined,
        pages: { total: pages.length, done: 0, failed: 0, skipped },
      })

      if (!(yield* begin(queued, run))) {
        return
      }

      yield* Effect.logInfo('Manga run started').pipe(
        Effect.annotateLogs({
          run: run.id,
          pages: pages.length,
          todo: todo.length,
          skipped,
          target: settings.targetLanguage,
        }),
      )

      if (todo.length === 0) {
        yield* finish(run.id, { status: 'translated' })

        return
      }

      const workflow = execute(run.id, ready, todo).pipe(
        Effect.matchCauseEffect({
          onSuccess: ({ outcome, done, failed, space }) => {
            if (space !== undefined) {
              const { message } = new NotEnoughSpace(space)

              return Effect.andThen(
                finish(run.id, { status: done > 0 ? 'partial' : 'failed', error: message, space }),
                holdQueue({ message, space }),
              )
            }

            if ('error' in outcome) {
              return finish(run.id, {
                status: done > 0 ? 'partial' : 'failed',
                error: outcome.error,
              })
            }

            if (outcome.cancelled) {
              return finish(run.id, { status: 'cancelled', seconds: outcome.seconds })
            }

            return finish(run.id, {
              status: failed > 0 ? (done > 0 ? 'partial' : 'failed') : 'translated',
              seconds: outcome.seconds,
              ...(failed > 0 && done === 0 ? { error: 'No page could be translated.' } : {}),
            })
          },
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause)
              ? finish(run.id, { status: 'cancelled' })
              : Effect.andThen(
                  Cause.hasDies(cause)
                    ? Effect.logError('Manga run failed unexpectedly', cause)
                    : Effect.void,
                  finish(run.id, {
                    status: 'failed',
                    error: Option.match(Cause.findErrorOption(cause), {
                      onNone: () => 'Something went wrong. Try again.',
                      onSome: (error) => error.message,
                    }),
                  }),
                ),
        }),
      )

      yield* Fiber.await(yield* FiberHandle.run(active, workflow))
    })

    const translateNext = Effect.gen(function* () {
      const next = yield* SubscriptionRef.changes(queue).pipe(
        Stream.filter((current) => !current.held && current.folders.length > 0),
        Stream.runHead,
      )

      const queued = Option.getOrUndefined(next)?.folders[0]

      if (queued === undefined) {
        return
      }

      yield* translateFolder(queued)
      yield* SubscriptionRef.update(queue, (current) => finishedOne(current))
    }).pipe(
      Effect.catchTags({
        MangaError: ({ message }) => holdQueue({ message }),
        NotEnoughSpace: ({ message, shortfall }) => holdQueue({ message, space: shortfall }),
      }),
      Effect.catchDefect((defect) =>
        Effect.andThen(
          Effect.logError('Manga queue stopped unexpectedly', defect),
          holdQueue({ message: 'Something went wrong. Try again.' }),
        ),
      ),
    )

    yield* Effect.forkScoped(Effect.forever(translateNext))

    const enqueue = Effect.fnUntraced(function* (wanted: WantedFolder, settings: MangaSettings) {
      const { pages, todo } = yield* pagesFor(wanted, settings)
      const path = Context.get(files, Path.Path)
      const cover = pages[0]?.source

      const sameFolder = (other: string) =>
        path.resolve(other).toLowerCase() === path.resolve(wanted.folder).toLowerCase()

      const queued: QueuedFolder = {
        id: yield* Effect.orDie(crypto.randomUUIDv7()),
        ...wanted,
        pages: { total: pages.length, left: todo.length },
        ...(cover === undefined ? {} : { cover }),
      }

      const running = (yield* SubscriptionRef.get(runs)).some(
        (run) => run.status === 'running' && sameFolder(run.folder),
      )

      const accepted = yield* SubscriptionRef.modify(queue, (current) =>
        running || current.folders.some((other) => sameFolder(other.folder))
          ? [false, current]
          : [true, added(current, queued)],
      )

      if (!accepted) {
        return yield* new MangaError({
          reason: 'conflict',
          message: 'The folder is already in the queue.',
        })
      }
    })

    const add = Effect.fn('Manga.add')(function* (folders: ReadonlyArray<string>) {
      const { settings } = yield* readyToRun

      const refused = yield* Effect.forEach(folders, (folder) =>
        enqueue({ folder: folder.trim() }, settings).pipe(
          Effect.as([]),
          Effect.catchTag('MangaError', ({ message }) => Effect.succeed([{ folder, message }])),
        ),
      )

      return refused.flat()
    })

    const retry = Effect.fn('Manga.retry')(function* (runId: string) {
      const { settings } = yield* readyToRun
      const run = (yield* SubscriptionRef.get(runs)).find((candidate) => candidate.id === runId)

      if (run === undefined) {
        return yield* new MangaError({
          reason: 'not-found',
          message: 'This run is no longer in the history.',
        })
      }

      yield* enqueue(
        run.redoBefore === undefined
          ? { folder: run.folder, retryPages: run.problems.map((problem) => problem.page) }
          : { folder: run.folder, redoBefore: run.redoBefore },
        settings,
      )
    })

    const retranslate = Effect.fn('Manga.retranslate')(function* (folder: string) {
      const { settings } = yield* readyToRun

      yield* enqueue({ folder: folder.trim(), redoBefore: yield* now }, settings)
    })

    const busy = Effect.fnUntraced(function* (gallery: string) {
      const path = Context.get(files, Path.Path)
      const wanted = path.resolve(gallery).toLowerCase()
      const waiting = (yield* SubscriptionRef.get(queue)).folders
      const running = (yield* SubscriptionRef.get(runs)).filter((run) => run.status === 'running')

      return [...running, ...waiting].some(({ folder, redoBefore }) => {
        const inUse = path.resolve(folder).toLowerCase()

        return (
          inUse === wanted || (redoBefore === undefined && wanted.startsWith(`${inUse}${path.sep}`))
        )
      })
    })

    const cancel = Effect.fn('Manga.cancel')(function* (runId: string) {
      const current = (yield* SubscriptionRef.get(runs)).find((run) => run.id === runId)
      const run = yield* SubscriptionRef.get(handle)

      if (current?.status !== 'running') {
        return
      }

      if (Option.isSome(run)) {
        return yield* run.value.cancel
      }

      const starting = yield* FiberHandle.get(active)

      if (Option.isSome(starting)) {
        yield* Fiber.interrupt(starting.value)
        yield* finish(runId, { status: 'cancelled' })
      }
    })

    const remove = Effect.fn('Manga.remove')(function* (runId: string) {
      const current = (yield* SubscriptionRef.get(runs)).find((run) => run.id === runId)

      if (current?.status === 'running') {
        return yield* new MangaError({ reason: 'conflict', message: 'Cancel the run first.' })
      }

      yield* Effect.orDie(sql`DELETE FROM manga_runs WHERE id = ${runId}`)
      yield* SubscriptionRef.update(runs, (all) => all.filter((run) => run.id !== runId))
    })

    const runtimeState = Stream.zipLatest(plugins.state, runtime.state).pipe(
      Stream.map(([pluginState, state]): MangaRuntimeState => {
        const engineOn = pluginState.plugins.some((plugin) => plugin.enabled === true)

        return engineOn ? state : { status: 'not-installed' }
      }),
      Stream.changesWith(Schema.toEquivalence(MangaRuntimeState)),
    )

    yield* mangaTranslation.register({
      ready: Effect.map(plugins.mangaEngine, Option.isSome),
      translate: Effect.fnUntraced(function* (folder) {
        const [refused] = yield* add([folder])

        if (refused !== undefined) {
          return yield* new MangaError({ reason: 'invalid', message: refused.message })
        }
      }),
      busy,
    })

    return MangaRpc.of({
      getMangaSettings: () => getSettings,
      saveMangaSettings: Effect.fn('Manga.saveSettings')(function* (settings) {
        const clean = yield* sanitize(settings)

        yield* Effect.orDie(store.set(mangaSettingsKey, clean))

        return clean
      }),
      addMangaFolders: ({ folders }) => add(folders),
      retranslateMangaFolder: ({ folder }) => retranslate(folder),
      retryMangaRun: ({ runId }) => retry(runId),
      moveQueuedFolder: ({ queuedId, to }) =>
        SubscriptionRef.update(queue, (current) => moved(current, queuedId, to)),
      removeQueuedFolder: ({ queuedId }) =>
        SubscriptionRef.update(queue, (current) => removed(current, queuedId)),
      holdMangaQueue: ({ held: hold }) =>
        SubscriptionRef.update(queue, (current) => held(current, hold)),
      watchMangaQueue: () => SubscriptionRef.changes(queue),
      cancelMangaRun: ({ runId }) => cancel(runId),
      removeMangaRun: ({ runId }) => remove(runId),
      watchMangaRuns: () => SubscriptionRef.changes(runs),
      watchMangaRuntime: () => runtimeState,
    })
  }),
)
