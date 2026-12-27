import { Array as Arr, Effect, Exit } from 'effect'
import {
  type LineFilter,
  TranslationError,
  type TranslationLine,
  type TranslationSettings,
} from '#contract/GameTranslation'
import type { Game } from '#contract/Library'
import { characterBudget, type Fit, fitOf } from '#contract/TextFit'
import type { TranslationItem } from '../rpgmaker/TextEntries'
import {
  batchPrompt,
  keepsFormatting,
  lineBreakRule,
  numberedLines,
  parseNumberedReply,
  systemPrompt,
} from './Batches'
import type { GameGlossaryFlow } from './GameGlossaryFlow'
import { earlierLinesIn } from './Scenes'
import { failed, readableError, type TranslationShared } from './TranslationShared'

/** Lines sent to the model in one request to shorten them. */
const shortenBatchSize = 20

const isTooLong = (game: Game, line: Pick<TranslationLine, 'context' | 'translatedText'>) =>
  line.translatedText !== undefined &&
  fitOf(game.engine, line.context, line.translatedText, game.text?.window)?.status === 'too-long'

const shortenLimits = (fit: Fit | undefined) => {
  if (fit === undefined) {
    return 'noticeably shorter'
  }

  const lineLimit = fit.maxLines === undefined ? '' : ` and at most ${fit.maxLines} lines`

  return `at most about ${characterBudget(fit)} characters a line${lineLimit}`
}

const shortenPrompt = (
  targetLanguage: string,
  fit: Fit | undefined,
  batch: ReadonlyArray<TranslationItem>,
) =>
  [
    `Shorten this ${targetLanguage} game text to ${shortenLimits(fit)}, so it fits its window in the game. Keep its meaning, its control codes (like \\C[2], \\N[1] or \\cself[8]) and placeholders (like %1).`,
    `Each line is number|tag|text. Reply with one line for each number, written as number|shortened text, and nothing else. ${lineBreakRule}`,
    numberedLines(batch),
  ].join('\n\n')

const unlocked = (line: TranslationLine, action: string) =>
  line.locked
    ? Effect.fail(
        new TranslationError({ reason: 'invalid', message: `Unlock the line to ${action}.` }),
      )
    : Effect.void

export const makeLineReview = (shared: TranslationShared, glossary: GameGlossaryFlow) => {
  const { lines, llm, gameOf, getSettings, describePreset, ensureLines, lineOf } = shared

  const measured = new Map<
    string,
    {
      readonly revision: number
      readonly window: Game['text']
      readonly ids: ReadonlySet<string>
    }
  >()

  const sameWindow = (left: Game['text'], right: Game['text']) =>
    left?.window?.width === right?.window?.width && left?.window?.lines === right?.window?.lines

  /** Measuring every line of a game takes seconds, so the result is kept until a line changes. */
  const tooLongIds = Effect.fnUntraced(function* (game: Game) {
    const revision = yield* lines.revision(game.id)
    const known = measured.get(game.id)

    if (known?.revision === revision && sameWindow(known.window, game.text)) {
      return known.ids
    }

    const ids = new Set(
      (yield* lines.translatedTexts(game.id))
        .filter((line) => isTooLong(game, line))
        .map((line) => line.entryId),
    )

    measured.set(game.id, { revision, window: game.text, ids })

    return ids
  })

  /** Runs a change to one line, and measures only that line again. */
  const changingLine = Effect.fnUntraced(function* <A>(
    gameId: string,
    entryId: string,
    change: Effect.Effect<A>,
  ) {
    const known = measured.get(gameId)
    const current = known?.revision === (yield* lines.revision(gameId))
    const result = yield* change
    const revision = yield* lines.revision(gameId)

    if (known === undefined || !current || revision !== known.revision + 1) {
      return result
    }

    const game = yield* gameOf(gameId)
    const line = yield* lines.line(gameId, entryId)
    const ids = new Set(known.ids)

    ids.delete(entryId)

    if (line !== undefined && isTooLong(game, line)) {
      ids.add(entryId)
    }

    if (sameWindow(known.window, game.text)) {
      measured.set(gameId, { ...known, revision, ids })
    }

    return result
  })

  const listLines = Effect.fn('GameTranslation.listLines')(function* (request: {
    readonly gameId: string
    readonly filter: LineFilter
    readonly query: string
    readonly limit: number
  }) {
    const game = yield* gameOf(request.gameId)

    yield* ensureLines(game)

    const tooLong = yield* tooLongIds(game)
    const counts = { ...(yield* lines.counts(request.gameId)), tooLong: tooLong.size }

    const page =
      request.filter === 'too-long'
        ? yield* lines.list(request.gameId, 'all', request.query, request.limit, tooLong)
        : yield* lines.list(request.gameId, request.filter, request.query, request.limit)

    return { ...page, counts }
  })

  const ask = Effect.fnUntraced(function* (
    gameId: string,
    settings: TranslationSettings,
    prompt: string,
    batch: ReadonlyArray<TranslationItem>,
  ) {
    const completion = yield* llm
      .complete({
        presetId: settings.presetId,
        feature: 'line-review',
        gameId,
        system: systemPrompt,
        prompt,
        timeout: `${settings.timeoutSeconds} seconds`,
      })
      .pipe(Effect.mapError((error) => failed(readableError(error.message))))

    return parseNumberedReply(completion, batch, settings)
  })

  const shortenBatch = Effect.fnUntraced(function* (
    gameId: string,
    settings: TranslationSettings,
    fit: Fit | undefined,
    batch: ReadonlyArray<TranslationItem>,
  ) {
    const prompt = shortenPrompt(settings.targetLanguage, fit, batch)
    const found = yield* ask(gameId, settings, prompt, batch)

    if (found.size === 0) {
      return yield* failed('The model gave no shorter translation. Try again.')
    }

    const kept = batch.flatMap((item) => {
      const text = found.get(item.id)

      return text !== undefined && keepsFormatting(item.src, text, settings.formatting)
        ? [[item.id, text] as const]
        : []
    })

    if (kept.length === 0) {
      return yield* failed('The shorter text lost its control codes. Try again.')
    }

    for (const [entryId, text] of kept) {
      yield* changingLine(gameId, entryId, lines.saveModelTranslation(gameId, entryId, text))
    }

    return kept.length
  })

  const askForLine = Effect.fnUntraced(function* (
    gameId: string,
    item: TranslationItem,
    prompt: (settings: TranslationSettings) => Effect.Effect<string, TranslationError>,
    noAnswer: string,
  ) {
    const settings = yield* getSettings

    yield* describePreset(settings)

    const found = yield* ask(gameId, settings, yield* prompt(settings), [item])

    const text = found.get(item.id)

    if (text === undefined) {
      return yield* failed(noAnswer)
    }

    yield* changingLine(gameId, item.id, lines.saveModelTranslation(gameId, item.id, text))

    return yield* lineOf(gameId, item.id)
  })

  const shortenLine = Effect.fn('GameTranslation.shortenLine')(function* (
    gameId: string,
    entryId: string,
  ) {
    const game = yield* gameOf(gameId)
    const line = yield* lineOf(gameId, entryId)

    yield* unlocked(line, 'shorten it')

    const translated = line.translatedText

    if (translated === undefined) {
      return yield* new TranslationError({
        reason: 'invalid',
        message: 'Translate the line first.',
      })
    }

    const settings = yield* getSettings
    const fit = fitOf(game.engine, line.context, translated, game.text?.window)
    const item = { id: entryId, src: translated, context: line.context, entryIds: [entryId] }

    yield* describePreset(settings)
    yield* shortenBatch(gameId, settings, fit, [item])

    return yield* lineOf(gameId, entryId)
  })

  const tooLongLines = Effect.fnUntraced(function* (game: Game) {
    return (yield* lines.lines(game.id)).filter((line) => isTooLong(game, line))
  })

  /**
   * Shortens every unlocked line too long for its window. Lines with the same limits share a
   * request, and a batch the model fails on leaves its lines as they were.
   */
  const shortenTooLongLines = Effect.fn('GameTranslation.shortenTooLongLines')(function* (
    gameId: string,
  ) {
    const game = yield* gameOf(gameId)
    const settings = yield* getSettings

    yield* describePreset(settings)

    const waiting = (yield* tooLongLines(game))
      .filter((line) => !line.locked)
      .map((line) => {
        const text = line.translatedText ?? ''

        return {
          fit: fitOf(game.engine, line.context, text, game.text?.window),
          item: { id: line.entryId, src: text, context: line.context, entryIds: [line.entryId] },
        }
      })

    const groups = Map.groupBy(waiting, (line) => shortenLimits(line.fit))

    const batches = [...groups.values()].flatMap((group) =>
      Arr.chunksOf(group, shortenBatchSize).map((chunk) => ({
        fit: chunk[0]?.fit,
        items: chunk.map((line) => line.item),
      })),
    )

    const exits = yield* Effect.forEach(
      batches,
      (batch) => Effect.exit(shortenBatch(gameId, settings, batch.fit, batch.items)),
      { concurrency: Math.max(1, settings.workers) },
    )

    const shortened = exits.reduce(
      (total, exit) => total + (Exit.isSuccess(exit) ? exit.value : 0),
      0,
    )

    const [firstFailure] = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))

    if (shortened === 0 && firstFailure !== undefined) {
      return yield* Effect.failCause(firstFailure)
    }

    return { shortened, tooLong: (yield* tooLongIds(game)).size }
  })

  const getLine = Effect.fn('GameTranslation.getLine')(function* (gameId: string, entryId: string) {
    const line = yield* lineOf(gameId, entryId)
    const before = yield* lines.before(gameId, entryId)

    return {
      line,
      ...(before === undefined ? {} : { before }),
      sameSource: yield* lines.sameSource(gameId, entryId),
    }
  })

  const saveLine = Effect.fn('GameTranslation.saveLine')(function* (
    gameId: string,
    entryId: string,
    text: string,
  ) {
    yield* lineOf(gameId, entryId)

    if (text.trim() === '') {
      return yield* new TranslationError({
        reason: 'invalid',
        field: 'text',
        message: 'Type a translation, or translate the line again.',
      })
    }

    yield* changingLine(gameId, entryId, lines.edit(gameId, entryId, text))

    return yield* lineOf(gameId, entryId)
  })

  const setLineLocked = Effect.fn('GameTranslation.setLineLocked')(function* (
    gameId: string,
    entryId: string,
    locked: boolean,
  ) {
    yield* lineOf(gameId, entryId)
    yield* changingLine(gameId, entryId, lines.setLocked(gameId, entryId, locked))

    return yield* lineOf(gameId, entryId)
  })

  const retranslateLine = Effect.fn('GameTranslation.retranslateLine')(function* (
    gameId: string,
    entryId: string,
  ) {
    const game = yield* gameOf(gameId)
    const line = yield* lineOf(gameId, entryId)

    yield* unlocked(line, 'translate it again')

    const item = { id: entryId, src: line.sourceText, context: line.context, entryIds: [entryId] }

    const earlierLinesOf = earlierLinesIn(
      (yield* lines.lines(gameId)).map((stored) => ({
        id: stored.entryId,
        src: stored.sourceText,
        context: stored.context,
      })),
    )

    return yield* askForLine(
      gameId,
      item,
      (settings) =>
        Effect.map(
          glossary.linePrompt(game, settings, item, earlierLinesOf),
          (prompt) => prompt ?? batchPrompt(settings, [item], earlierLinesOf([item])),
        ),
      'The model gave no translation for this line. Try again.',
    )
  })

  return {
    listLines,
    getLine,
    saveLine,
    setLineLocked,
    retranslateLine,
    shortenLine,
    shortenTooLongLines,
  }
}
