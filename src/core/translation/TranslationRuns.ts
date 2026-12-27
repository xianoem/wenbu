import {
  Cause,
  DateTime,
  Duration,
  Effect,
  Exit,
  FiberMap,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
  SubscriptionRef,
} from 'effect'
import { SqlSchema } from 'effect/sql'
import { OpenGame } from '#contract/Background'
import { NoticeOpen } from '#contract/CoreMessages'
import {
  type LineChange,
  type LineOrigin,
  type RunStatus,
  type SpendLimit,
  glossaryStepIds,
  type StepId,
  stepIds,
  TranslationError,
  type TranslationPace,
  TranslationRun,
  type TranslationScope,
  type TranslationSettings,
  type TranslationStep,
  type WriteSkip,
} from '#contract/GameTranslation'
import { type Game, isTranslatable } from '#contract/Library'
import type { ModelPrice } from '#contract/Llm'
import type { GlossaryEstimate } from '#contract/GameGlossary'
import { Background, type Notice } from '../background/Background'
import { LlmBatches } from '../llm/LlmBatches'
import { type Completion, LlmClientError, type PresetDescription } from '../llm/LlmClient'
import type { ApplySkipReason } from '../rpgmaker/ApplyTranslations'
import { textProfile } from '../rpgmaker/TextProfile'
import {
  prepareEntries,
  type SkipReason,
  type TextEntry,
  type TranslationItem,
} from '../rpgmaker/TextEntries'
import {
  batchesOf,
  batchPrompt,
  hasNumberedLines,
  keepsFormatting,
  parseNumberedReply,
  systemPrompt,
} from './Batches'
import { batchTokens, costOf, estimateCost, type PromptOf } from './CostEstimate'
import type { GameGlossaryFlow, PreparationUsage } from './GameGlossaryFlow'
import { type FinishedLine, reuseFinished } from './ReuseTranslations'
import { earlierLinesIn } from './Scenes'
import { diffSources, isOutdated, pendingOf } from './SourceDiff'
import { makeLedger, type Spend, type SpendLedger } from './SpendLimit'
import { appliedTranslations } from './TranslationLines'
import {
  asTranslationError,
  count,
  encodeJson,
  failed,
  readableError,
  type TranslationShared,
  withModeValues,
} from './TranslationShared'
import { makeWaitingRuns, type SentBatch } from './WaitingRuns'

const RunRow = Schema.Struct({ run: Schema.fromJsonString(TranslationRun) })

const encodeRun = Schema.encodeEffect(Schema.fromJsonString(TranslationRun))

const noteLimit = 20

interface ScopeEstimate {
  readonly total: ReturnType<typeof estimateCost>
  readonly lines: number
  readonly glossary: Option.Option<GlossaryEstimate>
}

const errorNotes = (errors: ReadonlyMap<string, number>) =>
  [...errors].map(([message, times]) =>
    times === 1 ? message : `${message} (${times.toLocaleString('en-US')} batches)`,
  )

const skipLabels: Record<SkipReason, string> = {
  'coverage-disabled': 'turned off in settings',
  'non-string': 'not text',
  empty: 'empty',
  'plugin-tag': 'plugin tags',
  filename: 'file names',
  number: 'numbers',
  punctuation: 'punctuation only',
  'code-like': 'code values',
  'latin-text': 'already Latin text',
  'used-by-code': 'names the game’s code uses',
  'asset-name': 'names of game files',
  'control-codes': 'control codes only',
}

const applySkipLabels: Record<ApplySkipReason, string> = {
  'source-mismatch': 'changed since extraction',
  'broken-formatting': 'lost control codes or line breaks',
  'missing-location': 'no longer in the file',
}

const spendOf = (
  price: ModelPrice | undefined,
  inputTokens: number,
  outputTokens: number,
): Spend => ({
  usd: price === undefined ? 0 : costOf(price, inputTokens, outputTokens),
  tokens: inputTokens + outputTokens,
})

const limitLabel = (limit: SpendLimit | undefined) =>
  limit?.usd === undefined
    ? `${(limit?.tokens ?? 0).toLocaleString('en-US')}-token`
    : `$${limit.usd.toFixed(2)}`

const translateSummary = (translated: number, total: number, shortfall: string) =>
  translated < total
    ? `${count(translated, 'line')} of ${total.toLocaleString('en-US')} · ${shortfall}`
    : `All ${count(total, 'line')}`

const sanitize = (settings: TranslationSettings) => {
  const targetLanguage = settings.targetLanguage.trim()

  if (targetLanguage === '') {
    return Effect.fail(
      new TranslationError({
        reason: 'invalid',
        field: 'targetLanguage',
        message: 'Enter the language to translate into.',
      }),
    )
  }

  return Effect.succeed(
    withModeValues({ ...settings, targetLanguage, presetId: settings.presetId.trim() }),
  )
}

/** A translation can be longer than its source, so a batch takes at most half the reply limit. */
const fitBatches = (settings: TranslationSettings, maxOutputTokens: number | undefined) => ({
  ...settings,
  chunkTokens: Math.min(
    settings.chunkTokens,
    Math.floor((maxOutputTokens ?? Number.POSITIVE_INFINITY) / 2),
  ),
})

const batchShrink = 4

const isRequestError = Schema.is(LlmClientError)

/** How a run reaches the model when it doesn't simply send its requests now. */
interface RunPlan {
  readonly runId: string
  readonly startsAt?: DateTime.Utc | undefined
  readonly batchPriceShare?: number | undefined
  readonly sent?: SentBatch | undefined
}

const scaled = (range: { readonly low: number; readonly high: number }, factor: number) => ({
  low: range.low * factor,
  high: range.high * factor,
})

const checkEvery = Duration.minutes(1)

const requestRetries = Schedule.exponential('1 second').pipe(Schedule.jittered)

interface StoredTranslation {
  readonly entryId: string
  readonly sourceText: string
  readonly context: string
  readonly translatedText?: string | undefined
  readonly origin: LineOrigin
  readonly locked: boolean
  readonly writeSkipped?: WriteSkip | undefined
  readonly change?: LineChange | undefined
  readonly previousText?: string | undefined
}

const finishedLines = (lines: ReadonlyArray<StoredTranslation>): ReadonlyArray<FinishedLine> =>
  lines.flatMap((line) =>
    line.translatedText === undefined || line.writeSkipped !== undefined || isOutdated(line)
      ? []
      : [
          {
            entryId: line.entryId,
            src: line.sourceText,
            context: line.context,
            text: line.translatedText,
            edited: line.origin !== 'model' || line.locked,
          },
        ],
  )

const withStep = (run: TranslationRun, id: StepId, patch: Partial<TranslationStep>) =>
  TranslationRun.make({
    ...run,
    steps: run.steps.map((step) => (step.id === id ? { ...step, ...patch } : step)),
  })

const freshSteps = (glossaryOn: boolean) =>
  (glossaryOn ? glossaryStepIds : stepIds).map((id) => ({
    id,
    status: 'pending' as const,
    notes: [],
  }))

const linesText = (count: number) => (count === 1 ? '1 line' : `${count} lines`)

const runNotice = (run: TranslationRun, title: string): Notice => {
  const target = OpenGame.make({ gameId: run.gameId })
  const buttons = [NoticeOpen.make({ label: 'Open game', target })]

  if (run.status === 'translated') {
    const cost = run.usage.costUsd === undefined ? '' : ` · $${run.usage.costUsd.toFixed(2)}`

    return {
      kind: 'runs',
      title: `${title} is translated`,
      body: `${linesText(run.lines.translated)}${cost}`,
      target,
      buttons,
    }
  }

  return {
    kind: 'runs',
    title: `Translating ${title} stopped`,
    body: run.error ?? `${run.lines.translated} of ${linesText(run.lines.total)} translated`,
    target,
    buttons,
  }
}

export const makeTranslationRuns = Effect.fnUntraced(function* (
  shared: TranslationShared,
  glossary: GameGlossaryFlow,
) {
  const {
    sql,
    games,
    gameData,
    disk,
    llm,
    crypto,
    lines,
    fileHashes,
    settingsStore,
    fibers,
    now,
    gameOf,
    getSettings,
    describePreset,
    ensureUnchanged,
    recordOriginals,
    writeToGame,
    storeLines,
  } = shared

  const ledgers = new Map<string, SpendLedger>()
  const titles = new Map<string, string>()
  const background = yield* Background
  const llmBatches = yield* LlmBatches
  const waits = yield* makeWaitingRuns
  const waiting = new Set<string>()
  const cancelling = new Set<string>()

  const latest = yield* SubscriptionRef.make<ReadonlyMap<string, TranslationRun | undefined>>(
    new Map(),
  )

  const runsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: RunRow,
    execute: (gameId) =>
      sql`SELECT run FROM translation_runs WHERE game_id = ${gameId} ORDER BY started_at DESC`,
  })

  const unfinishedRuns = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RunRow,
    execute: () => sql`SELECT run FROM translation_runs WHERE status = 'running'`,
  })

  const save = Effect.fnUntraced(function* (run: TranslationRun) {
    const json = yield* encodeRun(run)

    yield* sql`INSERT INTO translation_runs ${sql.insert({
      id: run.id,
      game_id: run.gameId,
      started_at: run.startedAt,
      status: run.status,
      run: json,
    })} ON CONFLICT(id) DO UPDATE SET status = excluded.status, run = excluded.run`
  }, Effect.orDie)

  const publish = (gameId: string, run: TranslationRun | undefined) =>
    SubscriptionRef.update(latest, (runs) => new Map(runs).set(gameId, run))

  const update = (gameId: string, change: (run: TranslationRun) => TranslationRun) =>
    SubscriptionRef.update(latest, (runs) => {
      const run = runs.get(gameId)

      return run === undefined ? runs : new Map(runs).set(gameId, change(run))
    })

  const current = (gameId: string) =>
    Effect.map(SubscriptionRef.get(latest), (runs) => runs.get(gameId))

  yield* SubscriptionRef.changes(latest).pipe(
    Stream.runForEach((runs) =>
      background.track(
        'translation',
        [...runs.values()]
          .filter((run) => run?.status === 'running')
          .flatMap((run) =>
            run === undefined
              ? []
              : [
                  {
                    id: run.id,
                    kind: 'translation' as const,
                    title: titles.get(run.gameId) ?? 'a game',
                    done: run.lines.translated,
                    total: run.lines.total,
                  },
                ],
          ),
      ),
    ),
    Effect.forkScoped,
  )

  const saveStopped = (run: TranslationRun, error: string) =>
    save(
      TranslationRun.make({
        ...run,
        status: 'failed',
        error,
        steps: run.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'cancelled' as const } : step,
        ),
      }),
    )

  const stopWaiting = (runId: string) =>
    Effect.andThen(
      waits.remove(runId),
      Effect.sync(() => waiting.delete(runId)),
    )

  /** Wakes often, because a timer stands still while the computer sleeps. */
  const waitUntil = Effect.fnUntraced(function* (time: DateTime.Utc) {
    while (true) {
      const left = Duration.millis(
        DateTime.toEpochMillis(time) - DateTime.toEpochMillis(yield* DateTime.now),
      )

      if (Duration.toMillis(left) <= 0) {
        return
      }

      yield* Effect.sleep(Duration.min(left, checkEvery))
    }
  })

  const translate = Effect.fnUntraced(function* (
    gameId: string,
    settings: TranslationSettings,
    entries: ReadonlyArray<TextEntry>,
    items: ReturnType<typeof prepareEntries>['items'],
    keptLines: number,
    ledger: SpendLedger,
    price: ModelPrice | undefined,
    promptOf: PromptOf,
    plan: RunPlan,
  ) {
    const translations = new Map<string, string>()
    const errors = new Map<string, number>()
    let translatedLines = keptLines

    const entryIdsOf = new Map(items.map((item) => [item.id, item.entryIds]))
    const sourceOf = new Map(items.map((item) => [item.id, item.src]))

    const requestOf = (batch: ReadonlyArray<TranslationItem>) => ({
      presetId: settings.presetId,
      feature: 'rpg-translation' as const,
      gameId,
      system: systemPrompt,
      prompt: promptOf(batch),
      timeout: `${settings.timeoutSeconds} seconds` as const,
    })

    const accept = Effect.fnUntraced(function* (
      round: number,
      batch: ReadonlyArray<TranslationItem>,
      completion: Completion,
      settled: { actual: Spend },
    ) {
      settled.actual = {
        usd:
          completion.costUsd ??
          spendOf(price, completion.usage.inputTokens, completion.usage.outputTokens).usd,
        tokens: completion.usage.inputTokens + completion.usage.outputTokens,
      }

      const replied = parseNumberedReply(completion, batch, settings)

      // A reply that lost codes goes back for another round; the last round keeps it for review.
      const found =
        round === settings.retryRounds
          ? replied
          : new Map(
              [...replied].filter(([id, text]) =>
                keepsFormatting(sourceOf.get(id) ?? '', text, settings.formatting),
              ),
            )

      for (const [id, text] of found) {
        translations.set(id, text)
        translatedLines += entryIdsOf.get(id)?.length ?? 0
      }

      yield* lines.saveTranslations(
        gameId,
        [...found].flatMap(([id, text]) =>
          (entryIdsOf.get(id) ?? []).map((entryId) => ({ entryId, text })),
        ),
      )

      yield* Effect.logDebug('Batch translated').pipe(
        Effect.annotateLogs({
          round,
          items: batch.length,
          found: found.size,
          inputTokens: completion.usage.inputTokens,
          outputTokens: completion.usage.outputTokens,
        }),
      )

      yield* update(gameId, (run) =>
        withStep(
          TranslationRun.make({
            ...run,
            lines: { ...run.lines, translated: translatedLines },
            usage: {
              inputTokens: run.usage.inputTokens + completion.usage.inputTokens,
              outputTokens: run.usage.outputTokens + completion.usage.outputTokens,
              ...(completion.costUsd === undefined && run.usage.costUsd === undefined
                ? {}
                : { costUsd: (run.usage.costUsd ?? 0) + (completion.costUsd ?? 0) }),
            },
          }),
          'translate',
          {
            summary: `${count(translatedLines, 'line')} of ${entries.length.toLocaleString('en-US')}${round > 1 ? ` · round ${round}` : ''}`,
          },
        ),
      )

      if (!hasNumberedLines(completion.text)) {
        return yield* failed('The reply had none of the lines Wenbu asked for.')
      }
    })

    const noteFailure = Effect.fnUntraced(function* (
      round: number,
      itemCount: number,
      reason: string,
    ) {
      const message = readableError(reason)

      yield* Effect.logWarning('Translation batch failed').pipe(
        Effect.annotateLogs({ round, items: itemCount, error: message }),
      )

      if (!errors.has(message) && errors.size >= noteLimit) {
        return
      }

      errors.set(message, (errors.get(message) ?? 0) + 1)
      yield* update(gameId, (run) => withStep(run, 'translate', { notes: errorNotes(errors) }))
    })

    const reserved = new Map<number, Spend>()

    const submitBatch = Effect.fnUntraced(function* (priceShare: number) {
      const requests: Array<ReadonlyArray<TranslationItem>> = []

      for (const batch of batchesOf(items, settings.chunkTokens)) {
        const tokens = batchTokens(settings, batch, promptOf)
        const full = spendOf(price, tokens.input, tokens.output)
        const estimate = { ...full, usd: full.usd * priceShare }

        if (!(yield* ledger.reserve(estimate))) {
          break
        }

        reserved.set(requests.length, estimate)
        requests.push(batch)
      }

      if (requests.length === 0) {
        return undefined
      }

      return yield* llmBatches
        .submit(
          settings.presetId,
          requests.map((batch) => requestOf(batch)),
        )
        .pipe(
          Effect.map((id): SentBatch => ({ id, requests })),
          Effect.tap((sent) => waits.setBatch(plan.runId, sent)),
          // A batch that is sent but not stored would be paid for and lost.
          Effect.uninterruptible,
        )
    })

    const awaitBatch = Effect.fnUntraced(function* (sent: SentBatch) {
      while (true) {
        const state = yield* llmBatches.check(settings.presetId, sent.id).pipe(
          Effect.retry({
            schedule: Schedule.spaced(checkEvery),
            while: (error) => isRequestError(error) && error.retryable === true,
          }),
        )

        if (state.ended) {
          yield* update(gameId, (run) => TranslationRun.make(Struct.omit(run, ['batch'])))

          return
        }

        yield* update(gameId, (run) =>
          TranslationRun.make({
            ...run,
            batch: { answered: state.done, requests: sent.requests.length },
          }),
        )

        yield* Effect.sleep(checkEvery)
        yield* gameOf(gameId)
      }
    })

    /** Gives the lines whose requests were answered; only those are worth asking again. */
    const translateBatch = Effect.fnUntraced(
      function* (priceShare: number) {
        const sent = plan.sent ?? (yield* submitBatch(priceShare))

        if (sent === undefined) {
          return []
        }

        for (const item of sent.requests.flat()) {
          entryIdsOf.set(item.id, item.entryIds)
          sourceOf.set(item.id, item.src)
        }

        yield* awaitBatch(sent)

        const replies = yield* llmBatches
          .replies(settings.presetId, sent.id, { feature: 'rpg-translation', gameId })
          .pipe(
            Effect.retry({
              schedule: Schedule.spaced(checkEvery),
              while: (error) => isRequestError(error) && error.retryable === true,
            }),
          )

        const answered = new Set<string>()

        yield* Effect.forEach(
          replies,
          Effect.fnUntraced(function* ({ index, completion, error }) {
            const batch = sent.requests[index]

            if (batch === undefined) {
              return
            }

            const estimate = reserved.get(index) ?? { usd: 0, tokens: 0 }
            const settled = { actual: { usd: 0, tokens: 0 } }

            if (completion !== undefined) {
              batch.forEach((item) => answered.add(item.id))

              yield* accept(1, batch, completion, settled).pipe(
                Effect.catch((failure) => noteFailure(1, batch.length, error ?? failure.message)),
              )
            } else {
              yield* noteFailure(1, batch.length, error ?? 'The provider sent no answer.')
            }

            yield* ledger.settle(estimate, settled.actual)
          }),
          { discard: true },
        )

        const run = yield* current(gameId)

        if (run !== undefined) {
          yield* save(run)
        }

        yield* stopWaiting(plan.runId)

        return items.filter((item) => answered.has(item.id))
      },
      Effect.mapError((error) => asTranslationError(error)),
    )

    const asked =
      plan.batchPriceShare === undefined ? items : yield* translateBatch(plan.batchPriceShare)

    const firstRound = plan.batchPriceShare === undefined ? 1 : 2
    const retryable = (yield* ledger.stopped) ? [] : asked

    for (let round = firstRound; round <= settings.retryRounds; round++) {
      const pending = retryable.filter((item) => !translations.has(item.id))

      if (pending.length === 0) {
        break
      }

      const batches = batchesOf(pending, settings.chunkTokens / batchShrink ** (round - 1))

      yield* update(gameId, (run) =>
        withStep(run, 'translate', {
          summary: `${count(translatedLines, 'line')} of ${entries.length.toLocaleString('en-US')} · ${round === 1 ? count(batches.length, 'batch') : `round ${round}, ${count(batches.length, 'batch')} left`}`,
        }),
      )

      const send = (batch: ReadonlyArray<TranslationItem>, settled: { actual: Spend }) =>
        llm.complete(requestOf(batch)).pipe(
          Effect.retry({
            schedule: requestRetries,
            times: 4,
            while: (error) => isRequestError(error) && error.retryable === true,
          }),
          Effect.flatMap((completion) => accept(round, batch, completion, settled)),
          Effect.catch((error) => noteFailure(round, batch.length, error.message)),
        )

      yield* Effect.forEach(
        batches,
        (batch) =>
          Effect.gen(function* () {
            const tokens = batchTokens(settings, batch, promptOf)
            const estimate = spendOf(price, tokens.input, tokens.output)

            if (!(yield* ledger.reserve(estimate))) {
              return
            }

            const settled = { actual: { usd: 0, tokens: 0 } }

            yield* send(batch, settled).pipe(
              Effect.ensuring(Effect.suspend(() => ledger.settle(estimate, settled.actual))),
            )
          }),
        { concurrency: settings.workers, discard: true },
      )

      if (yield* ledger.stopped) {
        break
      }
    }

    return { notes: errorNotes(errors), translatedLines, stopped: yield* ledger.stopped }
  })

  const addUsage = (gameId: string, usage: PreparationUsage) =>
    update(gameId, (run) =>
      TranslationRun.make({
        ...run,
        usage: {
          inputTokens: run.usage.inputTokens + usage.inputTokens,
          outputTokens: run.usage.outputTokens + usage.outputTokens,
          ...(usage.costUsd === undefined && run.usage.costUsd === undefined
            ? {}
            : { costUsd: (run.usage.costUsd ?? 0) + (usage.costUsd ?? 0) }),
        },
      }),
    )

  const usageSpend = (usage: PreparationUsage): Spend => ({
    usd: usage.costUsd ?? 0,
    tokens: usage.inputTokens + usage.outputTokens,
  })

  const glossaryRun = Effect.fnUntraced(function* (
    game: Game,
    settings: TranslationSettings,
    entries: ReadonlyArray<TextEntry>,
    items: ReadonlyArray<TranslationItem>,
    ledger: SpendLedger,
    price: ModelPrice | undefined,
  ) {
    yield* update(game.id, (run) => withStep(run, 'glossary', { status: 'running' }))

    const found = yield* glossary.forRun(
      game,
      settings,
      entries,
      items,
      price,
      (estimate) => ledger.reserve(usageSpend(estimate)),
      (estimate, actual) => ledger.settle(usageSpend(estimate), usageSpend(actual)),
    )

    if (found.prepared !== undefined) {
      yield* addUsage(game.id, found.prepared)
    }

    const characters = found.glossary.filter((entry) => entry.kind === 'character').length
    const terms = found.glossary.length - characters
    const contents = `${count(characters, 'character')} and ${count(terms, 'term')}`

    yield* update(game.id, (run) =>
      withStep(run, 'glossary', {
        status: 'done',
        summary: found.prepared === undefined ? `Using ${contents}` : `Prepared ${contents}`,
      }),
    )

    return found.run
  })

  const runWorkflow = Effect.fnUntraced(function* (
    game: Game,
    settings: TranslationSettings,
    scope: TranslationScope,
    ledger: SpendLedger,
    price: ModelPrice | undefined,
    glossaryOn: boolean,
    plan: RunPlan,
  ) {
    const step = (id: StepId, patch: Partial<TranslationStep>) =>
      update(game.id, (run) => withStep(run, id, patch))

    if (plan.startsAt !== undefined) {
      yield* waitUntil(plan.startsAt)
      yield* gameOf(game.id)
      yield* stopWaiting(plan.runId)

      yield* update(game.id, (run) => TranslationRun.make(Struct.omit(run, ['startsAt'])))
      yield* ensureUnchanged(game)
    }

    yield* step('prepare', { status: 'running' })

    const saved = yield* gameData.saveOriginals(game)

    yield* recordOriginals(game, saved)

    yield* step('prepare', {
      status: 'done',
      summary: {
        saved: 'Saved a copy of the original files',
        unpacked:
          game.engine === 'wolf-rpg'
            ? 'Unpacked the .wolf archives and kept them as the originals'
            : 'Unpacked Game.rgss3a and kept it as the original',
        kept: 'Using the saved original files',
      }[saved],
    })

    yield* step('extract', { status: 'running' })

    const locations = yield* gameData.originalLocations(game)
    const prepared = prepareEntries(locations, settings, yield* gameData.protectedText(game))

    // A WOLF game's text, and with it its message window, is first read here.
    if (game.text === undefined || (game.engine === 'wolf-rpg' && game.text.window === undefined)) {
      const profile = textProfile(locations, game.engine)

      if (profile !== undefined) {
        yield* games.setText(game.id, profile)
      }
    }

    const files = new Set(prepared.entries.map((entry) => entry.file)).size

    const skipNotes = [...prepared.skipped]
      .toSorted(([, left], [, right]) => right - left)
      .map(
        ([reason, skippedCount]) =>
          `Skipped ${count(skippedCount, 'value')}: ${skipLabels[reason]}`,
      )

    const changes =
      prepared.entries.length === 0 ? undefined : yield* storeLines(game, prepared.entries)

    yield* update(game.id, (run) =>
      withStep(
        TranslationRun.make({ ...run, lines: { ...run.lines, total: prepared.entries.length } }),
        'extract',
        {
          status: prepared.entries.length === 0 ? 'failed' : 'done',
          summary: `${count(prepared.entries.length, 'line')} in ${count(files, 'file')}`,
          notes: changes === undefined ? skipNotes : [changes, ...skipNotes],
        },
      ),
    )

    if (prepared.entries.length === 0) {
      return yield* failed('No text to translate was found with the current settings.')
    }

    const pending = yield* lines.pending(game.id, scope)
    const translatedBefore = yield* lines.translations(game.id)

    const items = prepared.items.flatMap((item) => {
      const entryIds = item.entryIds.filter((entryId) => pending.has(entryId))

      return entryIds.length === 0 ? [] : [{ ...item, entryIds }]
    })

    const earlierLinesOf = earlierLinesIn(prepared.entries)

    const sending = glossaryOn
      ? yield* glossaryRun(game, settings, prepared.entries, items, ledger, price)
      : {
          items,
          promptOf: (batch: ReadonlyArray<TranslationItem>) =>
            batchPrompt(settings, batch, earlierLinesOf(batch)),
          speakerOf: undefined,
        }

    const { reused, remaining } = reuseFinished(
      sending.items,
      finishedLines(yield* lines.lines(game.id)),
      sending.speakerOf,
    )

    yield* lines.saveTranslations(game.id, reused)

    const keptLines =
      prepared.entries.filter((entry) => translatedBefore.has(entry.id)).length + reused.length

    yield* step('translate', { status: 'running' })

    const translated = yield* translate(
      game.id,
      settings,
      prepared.entries,
      remaining,
      keptLines,
      ledger,
      price,
      sending.promptOf,
      plan,
    )

    const untranslated = prepared.entries.length - translated.translatedLines
    const limit = yield* ledger.limit

    if (translated.translatedLines === 0) {
      yield* step('translate', { status: 'failed', notes: translated.notes })

      return yield* failed(
        translated.stopped
          ? 'The spending limit was reached before any line was translated.'
          : 'The model translated no lines. Check the preset, then try again.',
      )
    }

    if (translated.stopped) {
      yield* update(game.id, (run) =>
        TranslationRun.make({ ...run, stopped: { reason: 'spend-limit', limit: limit ?? {} } }),
      )
    }

    yield* step('translate', {
      status: untranslated > 0 || translated.stopped ? 'warning' : 'done',
      summary: translateSummary(
        translated.translatedLines,
        prepared.entries.length,
        translated.stopped
          ? `stopped at the ${limitLabel(limit)} limit`
          : `${count(untranslated, 'line')} left after ${count(settings.retryRounds, 'round')}`,
      ),
      notes: translated.notes,
    })

    const stored = yield* lines.translations(game.id)

    const entries = prepared.entries.map((entry) => ({
      ...entry,
      dst: stored.get(entry.id) ?? '',
    }))

    yield* step('apply', { status: 'running' })

    const written = yield* writeToGame(game, settings, entries)

    const keptOriginal = [...written.skipped].map(
      ([reason, keptCount]) =>
        `Kept the original text of ${count(keptCount, 'line')}: ${applySkipLabels[reason]}`,
    )

    yield* update(game.id, (run) =>
      withStep(
        TranslationRun.make({ ...run, lines: { ...run.lines, written: written.written } }),
        'apply',
        {
          status: keptOriginal.length > 0 ? 'warning' : 'done',
          summary:
            written.unchanged === 0
              ? `${count(written.written, 'line')} written`
              : `${count(written.written, 'line')} written · ${written.unchanged.toLocaleString('en-US')} already the same`,
          notes: keptOriginal,
        },
      ),
    )

    const state = untranslated > 0 || keptOriginal.length > 0 ? 'partial' : 'translated'

    yield* games.setTranslation(game.id, state)

    return state satisfies RunStatus
  })

  const abandonBatch = Effect.fnUntraced(function* (gameId: string, runId: string) {
    const stored = yield* waits.find(runId)

    if (stored?.batch == null) {
      return
    }

    yield* llmBatches
      .cancel(stored.settings.presetId, stored.batch.id)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning('Batch not cancelled').pipe(
            Effect.annotateLogs({ game: gameId, error: error.message }),
          ),
        ),
      )

    yield* update(gameId, (run) =>
      withStep(run, 'translate', {
        notes: ['The provider can still charge for requests it had already answered.'],
      }),
    )
  })

  const finish = (
    gameId: string,
    exit: Exit.Exit<RunStatus, TranslationError | { readonly message: string }>,
  ) =>
    Effect.gen(function* () {
      const finishedAt = yield* now
      const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      const runId = (yield* current(gameId))?.id

      if (runId !== undefined && waiting.has(runId)) {
        if (interrupted && !cancelling.has(gameId)) {
          return yield* Effect.logInfo('Game translation waits for the next start').pipe(
            Effect.annotateLogs({ game: gameId }),
          )
        }

        yield* abandonBatch(gameId, runId)
        yield* stopWaiting(runId)
      }

      const error = Exit.isFailure(exit)
        ? Option.match(Cause.findErrorOption(exit.cause), {
            onNone: () => (interrupted ? undefined : 'Something went wrong. Try again.'),
            onSome: (failure) => failure.message,
          })
        : undefined

      const status: RunStatus = Exit.isSuccess(exit)
        ? exit.value
        : interrupted
          ? 'cancelled'
          : 'failed'

      yield* update(gameId, (run) =>
        TranslationRun.make({
          ...run,
          status,
          finishedAt,
          ...(error === undefined ? {} : { error }),
          steps: run.steps.map((step) =>
            step.status === 'running'
              ? { ...step, status: interrupted ? 'cancelled' : 'failed' }
              : step,
          ),
        }),
      )

      const run = yield* current(gameId)

      const gameExists = Exit.isSuccess(yield* Effect.exit(games.get(gameId)))

      if (run !== undefined && gameExists) {
        yield* save(run)
      }

      if (run !== undefined && gameExists && status !== 'cancelled') {
        yield* background.notify(runNotice(run, titles.get(gameId) ?? 'The game'))
      }

      const outcome = {
        game: gameId,
        status,
        translated: run?.lines.translated ?? 0,
        total: run?.lines.total ?? 0,
        inputTokens: run?.usage.inputTokens ?? 0,
        outputTokens: run?.usage.outputTokens ?? 0,
      }

      if (Exit.isFailure(exit) && !interrupted && Cause.hasDies(exit.cause)) {
        return yield* Effect.logError('Game translation failed unexpectedly', exit.cause).pipe(
          Effect.annotateLogs(outcome),
        )
      }

      yield* (status === 'failed' ? Effect.logWarning : Effect.logInfo)(
        'Game translation finished',
      ).pipe(Effect.annotateLogs(error === undefined ? outcome : { ...outcome, error }))
    })

  const setRunSpendLimit = Effect.fn('GameTranslation.setRunSpendLimit')(function* (
    gameId: string,
    limit: SpendLimit,
  ) {
    const ledger = ledgers.get(gameId)

    if (ledger === undefined) {
      return
    }

    yield* ledger.setLimit(limit)
    yield* update(gameId, (run) => TranslationRun.make({ ...run, spendLimit: limit }))
  })

  const estimates = new Map<
    string,
    { readonly key: string; readonly scopes: Record<TranslationScope, ScopeEstimate> }
  >()

  const estimating = yield* Semaphore.make(1)

  const estimateScopes = Effect.fnUntraced(function* (
    game: Game,
    settings: TranslationSettings,
    price: ModelPrice | undefined,
  ) {
    const prepared = prepareEntries(
      yield* gameData
        .originalLocations(game)
        .pipe(Effect.mapError((error) => failed(error.message))),
      settings,
      yield* gameData.protectedText(game),
    )

    const stored = yield* lines.lines(game.id)

    const inFiles =
      stored.length === 0 && game.translation !== 'original'
        ? appliedTranslations(
            prepared.entries,
            yield* gameData.locations(game).pipe(Effect.mapError((error) => failed(error.message))),
          )
        : []

    const translatedInFiles = new Set(inFiles.map((found) => found.entryId))

    const diff = diffSources(stored, prepared.entries)

    const textInFiles = new Map(inFiles.map((found) => [found.entryId, found.text]))

    const finished = finishedLines(
      diff.lines.map((line) => ({
        entryId: line.entry.id,
        sourceText: line.entry.src,
        context: line.entry.context,
        translatedText: line.translatedText ?? textInFiles.get(line.entry.id),
        origin: line.origin,
        locked: line.locked,
        writeSkipped: line.from?.writeSkipped,
        change: line.change,
        previousText: line.previousText,
      })),
    )

    const earlierLinesOf = earlierLinesIn(prepared.entries)

    const scopeOf = Effect.fnUntraced(function* (scope: TranslationScope) {
      const pending =
        stored.length === 0
          ? new Set(
              prepared.entries
                .map((entry) => entry.id)
                .filter((entryId) => !translatedInFiles.has(entryId)),
            )
          : pendingOf(diff, scope)

      const wanted = prepared.items.flatMap((item) => {
        const entryIds = item.entryIds.filter((entryId) => pending.has(entryId))

        return entryIds.length === 0 ? [] : [{ ...item, entryIds }]
      })

      const { remaining: items } = reuseFinished(wanted, finished)

      const cost = estimateCost(settings, items, price, (batch) =>
        batchPrompt(settings, batch, earlierLinesOf(batch)),
      )

      // A failing glossary estimate must not take away the estimate the panel shows today.
      const withGlossary = yield* glossary
        .estimate(game, settings, prepared.entries, items, price, cost)
        .pipe(
          Effect.tapError((error) =>
            Effect.logWarning('Game glossary estimate failed').pipe(
              Effect.annotateLogs({ game: game.id, error: error.message }),
            ),
          ),
          Effect.option,
        )

      const glossaryOn = Option.exists(withGlossary, (found) => found.summary.enabled)

      const total =
        glossaryOn && Option.isSome(withGlossary) ? withGlossary.value.withGlossary : cost

      return {
        total,
        lines: pending.size,
        glossary: Option.map(withGlossary, (found) => found.summary),
      } satisfies ScopeEstimate
    })

    return { missing: yield* scopeOf('missing'), changed: yield* scopeOf('changed') }
  })

  /** Reading a whole game takes seconds, so its estimates are kept until something they use changes. */
  const scopesOf = Effect.fnUntraced(function* (
    game: Game,
    settings: TranslationSettings,
    price: ModelPrice | undefined,
  ) {
    const key = yield* Effect.orDie(
      encodeJson([
        yield* lines.revision(game.id),
        yield* gameData.originalStamp(game).pipe(Effect.mapError((error) => failed(error.message))),
        game.translation,
        settings,
        price ?? null,
        yield* glossary.get(game.id),
      ]),
    )

    const known = estimates.get(game.id)

    if (known?.key === key) {
      return known.scopes
    }

    const scopes = yield* estimateScopes(game, settings, price)

    estimates.set(game.id, { key, scopes })

    return scopes
  }, estimating.withPermits(1))

  const estimate = Effect.fn('GameTranslation.estimate')(function* (
    gameId: string,
    scope: TranslationScope,
  ) {
    const game = yield* gameOf(gameId)

    const saved = yield* getSettings
    const preset = yield* describePreset(saved)
    const settings = fitBatches(saved, preset.maxOutputTokens)
    const found = (yield* scopesOf(game, settings, preset.price))[scope]
    const { total } = found

    const { offPeak, batchPriceShare } = preset

    return {
      scope,
      ...total,
      ...(total.costUsd === undefined || preset.price === undefined || offPeak === undefined
        ? {}
        : {
            offPeak: {
              startsAt: DateTime.formatIso(offPeak.startsAt),
              costUsd: scaled(total.costUsd, offPeak.price.input / preset.price.input),
            },
          }),
      ...(batchPriceShare === undefined
        ? {}
        : {
            batch:
              total.costUsd === undefined
                ? {}
                : { costUsd: scaled(total.costUsd, batchPriceShare) },
          }),
      ...(preset.thinking === true ? { thinking: true } : {}),
      lines: found.lines,
      ...(preset.price === undefined ? {} : { price: preset.price }),
      ...(Option.isSome(found.glossary) ? { glossary: found.glossary.value } : {}),
    }
  })

  const ensureSameLanguage = Effect.fnUntraced(function* (gameId: string, targetLanguage: string) {
    if (!(yield* lines.hasLines(gameId))) {
      return
    }

    const last = (yield* Effect.orDie(runsOf(gameId)))
      .map((row) => row.run)
      .find((run) => run.status === 'translated' || run.status === 'partial')

    if (last !== undefined && last.targetLanguage !== targetLanguage) {
      return yield* new TranslationError({
        reason: 'invalid',
        field: 'targetLanguage',
        message: `This game is translated into ${last.targetLanguage}. Remove its translation to translate it into ${targetLanguage}.`,
      })
    }
  })

  const start = Effect.fn('GameTranslation.start')(function* (
    gameId: string,
    scope: TranslationScope,
    pace: TranslationPace,
    spendLimit: SpendLimit | undefined,
  ) {
    if (yield* FiberMap.has(fibers, gameId)) {
      return yield* new TranslationError({
        reason: 'conflict',
        message: 'This game is already being translated.',
      })
    }

    const game = yield* gameOf(gameId)

    if (!isTranslatable(game.engine)) {
      return yield* new TranslationError({
        reason: 'invalid',
        message: "Wenbu can't translate games made with this engine yet.",
      })
    }

    const saved = yield* getSettings
    const preset = yield* describePreset(saved)
    const settings = fitBatches(saved, preset.maxOutputTokens)

    if (pace === 'batch' && preset.batchPriceShare === undefined) {
      return yield* new TranslationError({
        reason: 'invalid',
        message: "Wenbu can't send batches to this preset's provider.",
      })
    }

    yield* ensureSameLanguage(gameId, settings.targetLanguage)
    yield* ensureUnchanged(game)

    if (yield* glossary.isPreparing(gameId)) {
      return yield* new TranslationError({
        reason: 'conflict',
        message: 'Wait for the glossary to finish preparing.',
      })
    }

    const glossaryOn = yield* glossary.isEnabled(gameId)
    const limit = spendLimit ?? settings.spendLimit
    const startsAt = pace === 'off-peak' ? preset.offPeak?.startsAt : undefined

    const needed = yield* gameData
      .spaceToTranslate(game)
      .pipe(Effect.mapError((error) => failed(error.message)))

    yield* disk.ensure(game.folderPath, needed)

    const run = TranslationRun.make({
      id: yield* Effect.orDie(crypto.randomUUIDv7()),
      gameId,
      status: 'running',
      startedAt: yield* now,
      presetName: `${preset.presetName} · ${preset.modelName}`,
      targetLanguage: settings.targetLanguage,
      scope,
      ...(pace === 'now' ? {} : { pace }),
      ...(startsAt === undefined ? {} : { startsAt: DateTime.formatIso(startsAt) }),
      ...(limit === undefined ? {} : { spendLimit: limit }),
      lines: { total: 0, translated: 0, written: 0 },
      usage: { inputTokens: 0, outputTokens: 0 },
      steps: freshSteps(glossaryOn),
    })

    yield* save(run)

    if (pace === 'batch' || startsAt !== undefined) {
      yield* waits.add(run.id, gameId, settings)
      waiting.add(run.id)
    }

    yield* launch(game, run, settings, preset)
  })

  const launch = Effect.fnUntraced(function* (
    game: Game,
    run: TranslationRun,
    settings: TranslationSettings,
    preset: PresetDescription,
    sent?: SentBatch,
  ) {
    const gameId = game.id
    const startsAt = run.startsAt === undefined ? undefined : preset.offPeak?.startsAt
    const price = startsAt === undefined ? preset.price : preset.offPeak?.price
    const ledger = yield* makeLedger(run.spendLimit, preset.price !== undefined)
    const { inputTokens, outputTokens, costUsd } = run.usage

    yield* ledger.settle(
      { usd: 0, tokens: 0 },
      { usd: costUsd ?? 0, tokens: inputTokens + outputTokens },
    )

    titles.set(gameId, game.title)
    yield* publish(gameId, run)

    yield* Effect.logInfo('Game translation started').pipe(
      Effect.annotateLogs({
        game: gameId,
        engine: game.engine,
        target: settings.targetLanguage,
        pace: run.pace ?? 'now',
        workers: settings.workers,
        rounds: settings.retryRounds,
      }),
    )

    const workflow = runWorkflow(
      game,
      settings,
      run.scope ?? 'missing',
      ledger,
      price,
      run.steps.some((step) => step.id === 'glossary'),
      {
        runId: run.id,
        startsAt,
        batchPriceShare: run.pace === 'batch' ? preset.batchPriceShare : undefined,
        sent,
      },
    ).pipe(
      Effect.ensuring(Effect.sync(() => ledgers.delete(gameId))),
      Effect.mapError((error) => asTranslationError(error)),
      Effect.onExit((exit) => finish(gameId, exit)),
    )

    ledgers.set(gameId, ledger)

    yield* FiberMap.run(fibers, gameId, workflow)
  })

  const resume = Effect.fnUntraced(function* (run: TranslationRun) {
    const stored = yield* waits.find(run.id)

    if (stored === undefined) {
      return yield* failed(
        'Wenbu closed before this run finished. The game files were not changed.',
      )
    }

    const game = yield* gameOf(run.gameId)
    const preset = yield* describePreset(stored.settings)

    if (run.pace === 'batch' && preset.batchPriceShare === undefined) {
      return yield* failed("The preset now uses a provider Wenbu can't send batches to.")
    }

    yield* ensureUnchanged(game)
    waiting.add(run.id)

    const fresh = TranslationRun.make({
      ...Struct.omit(run, ['startsAt', 'batch']),
      ...(preset.offPeak === undefined || run.startsAt === undefined
        ? {}
        : { startsAt: DateTime.formatIso(preset.offPeak.startsAt) }),
      lines: { total: 0, translated: 0, written: 0 },
      steps: freshSteps(run.steps.some((step) => step.id === 'glossary')),
    })

    if (run.startsAt !== undefined && fresh.startsAt === undefined) {
      yield* stopWaiting(run.id)
    }

    yield* launch(game, fresh, stored.settings, preset, stored.batch ?? undefined)
  })

  const resumeWaiting = Effect.gen(function* () {
    for (const { run } of yield* Effect.orDie(unfinishedRuns())) {
      yield* resume(run).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            saveStopped(run, error.message),
            Effect.andThen(abandonBatch(run.gameId, run.id), stopWaiting(run.id)),
          ),
        ),
      )
    }
  })

  const cancel = (gameId: string) =>
    Effect.suspend(() => {
      cancelling.add(gameId)

      return FiberMap.remove(fibers, gameId)
    }).pipe(Effect.ensuring(Effect.sync(() => cancelling.delete(gameId))))

  const remove = Effect.fn('GameTranslation.remove')(function* (gameId: string) {
    if (yield* FiberMap.has(fibers, gameId)) {
      return yield* new TranslationError({
        reason: 'conflict',
        message: 'Cancel the running translation first.',
      })
    }

    const game = yield* gameOf(gameId)

    yield* gameData.restoreOriginals(game).pipe(
      Effect.andThen(gameData.discardOriginals(game)),
      Effect.mapError((error) => failed(error.message)),
    )

    yield* fileHashes.remove(gameId)
    yield* lines.remove(gameId)

    yield* games.setTranslation(gameId, 'original')
    yield* publish(gameId, undefined)
  })

  const watch = (gameId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const runs = yield* SubscriptionRef.get(latest)

        if (!runs.has(gameId)) {
          const [last] = yield* Effect.orDie(runsOf(gameId))

          yield* SubscriptionRef.update(latest, (seen) =>
            seen.has(gameId) ? seen : new Map(seen).set(gameId, last?.run),
          )
        }

        return SubscriptionRef.changes(latest).pipe(
          Stream.map((seen) => seen.get(gameId)),
          Stream.changesWith((left, right) => left === right),
          Stream.map(Option.fromNullishOr),
        )
      }),
    )

  const saveSettings = Effect.fn('GameTranslation.saveSettings')(function* (
    settings: TranslationSettings,
  ) {
    const clean = yield* sanitize(settings)

    yield* Effect.orDie(settingsStore.set('game-translation', clean))

    return clean
  })

  const listRuns = (gameId: string) =>
    Effect.map(Effect.orDie(runsOf(gameId)), (rows) => rows.map((row) => row.run))

  return {
    saveSettings,
    start,
    estimate,
    setRunSpendLimit,
    resumeWaiting,
    cancel,
    remove,
    listRuns,
    watch,
  }
})
