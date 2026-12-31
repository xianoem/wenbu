import { Array as Arr, Effect, Result } from 'effect'
import { MangaError } from '#contract/Manga'
import type { PresetDescription } from '../llm/LlmClient'
import { estimateTokens } from '../translation/Batches'
import { lineProblem } from './LineChecks'
import {
  type BookLine,
  bookPrompt,
  type CastMember,
  type CastRequest,
  cleanSource,
  isTranslatable,
  isUnreadable,
  type LineProblem,
  type NearbyLine,
  parseReply,
  repairPrompt,
  systemPrompt,
  type TranslatedLine,
  withoutMark,
} from './MangaPrompt'

export interface PageText {
  /** Its place in the run. */
  readonly page: number
  readonly texts: ReadonlyArray<string>
  /** The panel each text is in. */
  readonly panels: ReadonlyArray<number>
  /** The texts the reader was unsure of, by index. */
  readonly unsure: ReadonlyArray<number>
}

export interface BookRequest {
  readonly system: string
  readonly prompt: string
  /** How many lines the reply has to hold. */
  readonly lines: number
}

export interface RequestLimits {
  readonly linesPerRequest: number
  readonly scriptTokens: number
}

export interface BookOptions {
  readonly language: string
  readonly attempts: number
  readonly parallel: number
  readonly limits: RequestLimits
  readonly ask: (request: BookRequest) => Effect.Effect<string, MangaError>
  readonly answer: (
    page: number,
    result: Result.Result<ReadonlyArray<string>, MangaError>,
  ) => Effect.Effect<void>
}

const splitDepth = 3

const earlierLines = 60

/** A translated line with its speaker, and a cast row now and then. */
const tokensPerLine = 35

const fewLines = 60

const manyLines = 160

const smallScript = 4000

const largestScript = 60_000

/** A cached script at this share of the input price or less is worth sending with every request. */
const cheapRepeat = 0.25

export const requestLimits = ({
  price,
  maxOutputTokens,
  contextWindow,
}: Pick<PresetDescription, 'price' | 'maxOutputTokens' | 'contextWindow'>): RequestLimits => {
  const repeatsCheaply =
    price?.cacheRead !== undefined && price.cacheRead <= price.input * cheapRepeat

  const written =
    maxOutputTokens === undefined
      ? manyLines
      : Math.max(1, Math.floor(maxOutputTokens / tokensPerLine))

  return {
    linesPerRequest: Math.min(repeatsCheaply ? fewLines : manyLines, written),
    scriptTokens:
      contextWindow === undefined
        ? smallScript
        : Math.min(largestScript, Math.floor(contextWindow / 3)),
  }
}

const numberedLines = (pages: ReadonlyArray<PageText>) => {
  const lines: Array<BookLine> = []

  for (const { page, texts, panels, unsure } of pages) {
    for (const [index, text] of texts.entries()) {
      const cleaned = cleanSource(text)

      if (isTranslatable(cleaned)) {
        lines.push({
          number: lines.length + 1,
          page,
          index,
          panel: panels[index] ?? 0,
          text: cleaned,
          unsure: unsure.includes(index),
        })
      }
    }
  }

  return lines
}

/** Groups neighbours while they fit together. One that is too large alone gets its own group. */
const grouped = <A>(items: ReadonlyArray<A>, sizeOf: (item: A) => number, limit: number) => {
  const groups: Array<Array<A>> = []
  let size = 0

  for (const item of items) {
    const group = groups.at(-1)
    const added = sizeOf(item)

    if (group === undefined || size + added > limit) {
      groups.push([item])
      size = added
    } else {
      group.push(item)
      size += added
    }
  }

  return groups
}

const byPage = (lines: ReadonlyArray<BookLine>) => [
  ...Map.groupBy(lines, (line) => line.page).values(),
]

const requestsFor = (lines: ReadonlyArray<BookLine>, limit: number) =>
  grouped(byPage(lines), (page) => page.length, limit).map((pages) => pages.flat())

interface Answered {
  readonly lines: ReadonlyMap<number, TranslatedLine>
  readonly cast: ReadonlyArray<CastMember>
  readonly error: MangaError | undefined
}

const missingLines = new MangaError({
  reason: 'failed',
  message: 'The reply did not have every numbered line.',
})

/** A sentence can trade words between its lines, so a page is translated again as a whole. */
const onSamePages = (wanted: ReadonlyArray<BookLine>, missing: ReadonlyArray<BookLine>) => {
  const pages = new Set(missing.map(({ page }) => page))

  return wanted.filter(({ page }) => pages.has(page))
}

const readReply = (reply: string, asked: ReadonlyArray<BookLine>) => {
  const { cast, lines } = parseReply(reply)
  const read = new Map<number, TranslatedLine>()

  for (const { number, text: source } of asked) {
    const line = lines.get(number)
    const text = withoutMark(line?.text ?? '', source)

    if (text !== '') {
      read.set(number, { speaker: line?.speaker, text: isUnreadable(text) ? '' : text })
    }
  }

  return { cast, lines: read }
}

const askForLines = (
  script: ReadonlyArray<BookLine>,
  wanted: ReadonlyArray<BookLine>,
  request: CastRequest,
  options: BookOptions,
  depth = 0,
): Effect.Effect<Answered> =>
  Effect.gen(function* () {
    const lines = new Map<number, TranslatedLine>()
    let cast = request
    let error: MangaError | undefined
    let missing = wanted

    for (let attempt = 0; attempt < options.attempts && missing.length > 0; attempt++) {
      const asked = onSamePages(wanted, missing)

      const reply = yield* options
        .ask({
          system: systemPrompt(options.language),
          prompt: bookPrompt(script, asked, cast),
          lines: asked.length,
        })
        .pipe(Effect.result)

      if (Result.isFailure(reply)) {
        error = reply.failure
        continue
      }

      const found = readReply(reply.success, asked)

      if (cast.kind === 'ask' && found.cast.length > 0) {
        cast = { kind: 'known', cast: found.cast }
      }

      for (const [number, line] of found.lines) {
        lines.set(number, line)
      }

      missing = missing.filter(({ number }) => !lines.has(number))
      error = missingLines
    }

    if (missing.length > 1 && depth < splitDepth) {
      for (const half of Arr.split(missing, 2)) {
        const answered = yield* askForLines(script, half, cast, options, depth + 1)

        for (const [number, line] of answered.lines) {
          lines.set(number, line)
        }

        if (cast.kind === 'ask' && answered.cast.length > 0) {
          cast = { kind: 'known', cast: answered.cast }
        }

        error = answered.error ?? error
      }
    }

    return { lines, cast: cast.kind === 'known' ? cast.cast : [], error }
  })

interface SpokenBookLine extends NearbyLine {
  readonly source: string
}

/** The translation of the line at this place, when the same person says it on the same page. */
const spokenBy = (
  neighbour: BookLine | undefined,
  line: BookLine,
  lines: ReadonlyMap<number, TranslatedLine>,
): SpokenBookLine | undefined => {
  const translated = neighbour === undefined ? undefined : lines.get(neighbour.number)

  if (
    neighbour === undefined ||
    translated === undefined ||
    translated.text === '' ||
    neighbour.page !== line.page ||
    translated.speaker !== lines.get(line.number)?.speaker
  ) {
    return undefined
  }

  return {
    number: neighbour.number,
    source: neighbour.text,
    speaker: translated.speaker,
    translation: translated.text,
  }
}

/** Lines the checks doubt go back to the model once; whatever does not come back stays as it was. */
const repaired = Effect.fnUntraced(function* (
  script: ReadonlyArray<BookLine>,
  wanted: ReadonlyArray<BookLine>,
  { lines, cast }: Answered,
  options: BookOptions,
) {
  const problems = wanted.flatMap((line, at): ReadonlyArray<LineProblem> => {
    const translated = lines.get(line.number)

    if (translated === undefined || translated.text === '') {
      return []
    }

    const { speaker, text: translation } = translated
    const before = spokenBy(wanted[at - 1], line, lines)
    const after = spokenBy(wanted[at + 1], line, lines)

    const reason = lineProblem(
      { source: line.text, translation, speaker, before, after },
      cast,
      options.language,
    )

    const around = [before, after].filter((near) => near !== undefined)

    return reason === undefined ? [] : [{ line, translation, speaker, reason, around }]
  })

  if (problems.length === 0) {
    return lines
  }

  const reply = yield* options
    .ask({
      system: systemPrompt(options.language),
      prompt: repairPrompt(script, cast, problems),
      lines: problems.length,
    })
    .pipe(
      Effect.map((text) => readReply(text, wanted).lines),
      Effect.orElseSucceed(() => new Map<number, TranslatedLine>()),
    )

  const checked = new Map(lines)

  for (const { line, translation } of problems) {
    const again = reply.get(line.number)

    if (again !== undefined && again.text !== '') {
      checked.set(line.number, again)
    }

    yield* Effect.logDebug('Manga line checked').pipe(
      Effect.annotateLogs({
        page: line.page,
        line: line.number,
        changed: again !== undefined && again.text !== translation,
      }),
    )
  }

  return checked
})

const answerPages = Effect.fnUntraced(function* (
  pages: ReadonlyArray<PageText>,
  wanted: ReadonlyArray<BookLine>,
  translated: ReadonlyMap<number, TranslatedLine>,
  error: MangaError | undefined,
  options: BookOptions,
) {
  for (const lines of byPage(wanted)) {
    const page = pages.find((candidate) => candidate.page === lines[0]?.page)

    if (page === undefined) {
      continue
    }

    if (lines.some(({ number }) => !translated.has(number))) {
      yield* options.answer(page.page, Result.fail(error ?? missingLines))
      continue
    }

    const byIndex = new Map(lines.map(({ index, number }) => [index, translated.get(number)?.text]))

    yield* options.answer(
      page.page,
      Result.succeed(page.texts.map((text, index) => byIndex.get(index) ?? text)),
    )
  }
})

const translateRequest = Effect.fnUntraced(function* (
  pages: ReadonlyArray<PageText>,
  script: ReadonlyArray<BookLine>,
  wanted: ReadonlyArray<BookLine>,
  cast: CastRequest,
  options: BookOptions,
) {
  const answered = yield* askForLines(script, wanted, cast, options)
  const checked = yield* repaired(script, wanted, answered, options)

  yield* answerPages(pages, wanted, checked, answered.error, options)

  return answered.cast
})

const answerWordless = (pages: ReadonlyArray<PageText>, options: BookOptions) =>
  Effect.forEach(
    pages.filter(({ texts }) => !texts.some((text) => isTranslatable(cleanSource(text)))),
    ({ page, texts }) => options.answer(page, Result.succeed(texts)),
    { discard: true },
  )

const scriptTokens = ({ texts }: PageText) =>
  texts.reduce((sum, text) => sum + estimateTokens(cleanSource(text)), 0)

/**
 * Translates pages that belong together. The first request finds the cast in the whole script, and the
 * others follow it side by side.
 */
export const translateBook = Effect.fn('BookTranslator.translateBook')(function* (
  pages: ReadonlyArray<PageText>,
  options: BookOptions,
) {
  yield* answerWordless(pages, options)

  for (const part of grouped(pages, scriptTokens, options.limits.scriptTokens)) {
    const script = numberedLines(part)
    const [first, ...others] = requestsFor(script, options.limits.linesPerRequest)

    if (first === undefined) {
      continue
    }

    const cast = yield* translateRequest(part, script, first, { kind: 'ask' }, options)

    yield* Effect.forEach(
      others,
      (wanted) => translateRequest(part, script, wanted, { kind: 'known', cast }, options),
      { concurrency: options.parallel, discard: true },
    )
  }
})

/** Translates a page from an engine that needs its translation before it reads the rest of the book. */
export const translateLonePage = Effect.fn('BookTranslator.translateLonePage')(function* (
  page: PageText,
  earlier: ReadonlyArray<PageText>,
  options: BookOptions,
) {
  yield* answerWordless([page], options)

  const lines = numberedLines([...earlier, page])
  const wanted = lines.filter((line) => line.page === page.page)

  if (wanted.length > 0) {
    const script = lines.slice(-(earlierLines + wanted.length))

    yield* translateRequest([page], script, wanted, { kind: 'none' }, options)
  }
})
