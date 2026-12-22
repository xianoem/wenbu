import { Effect, Predicate, Schema } from 'effect'
import type { TranslationSettings } from '#contract/GameTranslation'
import { formattingProblems } from '../rpgmaker/ApplyTranslations'
import { promptTextOf, restoreEdgeCodes } from '../rpgmaker/ControlCodes'
import { lineTag } from '../rpgmaker/LineTag'
import type { TranslationItem } from '../rpgmaker/TextEntries'

export const estimateTokens = (text: string) => {
  const cjk = text.match(/[぀-ヿ一-鿿가-힯]/g)?.length ?? 0

  return Math.ceil(cjk / 2 + (text.length - cjk) / 4)
}

export const batchesOf = (items: ReadonlyArray<TranslationItem>, tokenBudget: number) => {
  const batches: Array<Array<TranslationItem>> = []
  let current: Array<TranslationItem> = []
  let tokens = 0

  for (const item of items) {
    const cost = estimateTokens(item.src)

    if (tokens + cost > Math.max(1, tokenBudget) && current.length > 0) {
      batches.push(current)
      current = []
      tokens = 0
    }

    current.push(item)
    tokens += cost
  }

  if (current.length > 0) {
    batches.push(current)
  }

  return batches
}

export const systemPrompt = 'You are a careful game localization assistant.'

const lineBreak = '⏎'

export const lineBreakRule = `${lineBreak} is a line break inside a text.`

export const instructionsOf = (settings: TranslationSettings) => [
  `Detect the language of the game text, then translate it into ${settings.targetLanguage}.`,
  'Each line is number|tag|text, in the order of the game. The tag says who speaks or what the text is, and is empty when that is not known.',
  'Reply with one line for each number, written as number|translation, and nothing else.',
  `Keep control codes (like \\C[2], \\N[1], \\cself[8] or the \\n<> around a name), placeholders (like %1) and line breaks. ${lineBreakRule}`,
]

export const numberedLines = (
  batch: ReadonlyArray<TranslationItem>,
  tagOf: (item: TranslationItem) => string = (item) => lineTag(item.context),
) =>
  batch
    .map((item, index) => {
      const text = promptTextOf(item.src).replace(/\r?\n/g, lineBreak)

      return `${index + 1}|${tagOf(item).replaceAll('|', ' ')}|${text}`
    })
    .join('\n')

export const batchPrompt = (settings: TranslationSettings, batch: ReadonlyArray<TranslationItem>) =>
  [...instructionsOf(settings), numberedLines(batch)].join('\n\n')

const nameTag = /\\[A-Za-z]+<[^>]+>/

const sizeCodes = ['\\{', '\\}']

const keepsNameTag = (source: string, translated: string) =>
  !nameTag.test(source) || nameTag.test(translated)

const keepsSizeCodes = (source: string, translated: string) =>
  sizeCodes.every((code) => !source.includes(code) || translated.includes(code))

// Line breaks are left out: the game spreads a shorter reply over its message lines.
export const keepsFormatting = (
  source: string,
  translated: string,
  formatting: TranslationSettings['formatting'],
) => {
  if (!formatting.rejectBrokenFormatting) {
    return true
  }

  const keepsCodes =
    !formatting.preserveControlCodes ||
    (keepsNameTag(source, translated) && keepsSizeCodes(source, translated))

  return (
    keepsCodes &&
    formattingProblems(source, translated, { ...formatting, preserveLineBreaks: false }).length ===
      0
  )
}

export const fencedJson = (reply: string) =>
  (/```(?:json)?\s*([\s\S]*?)```/.exec(reply)?.[1] ?? reply).trim()

const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const hasCjk = (text: string) => /[぀-ヿ一-鿿]/.test(text)

const isUntranslated = (source: string, text: string, settings: TranslationSettings) =>
  text === source && hasCjk(source) && !/japanese|chinese|korean/i.test(settings.targetLanguage)

const acceptedTranslations = (
  batch: ReadonlyArray<TranslationItem>,
  settings: TranslationSettings,
  replyOf: (index: number) => unknown,
) =>
  new Map(
    batch.flatMap((item, index) => {
      const reply = replyOf(index)

      if (!Predicate.isString(reply) || reply.trim() === '') {
        return []
      }

      const text = restoreEdgeCodes(item.src, reply)

      return isUntranslated(item.src, text, settings) ? [] : [[item.id, text] as const]
    }),
  )

export const parseJsonReply = Effect.fnUntraced(function* (
  reply: string,
  batch: ReadonlyArray<TranslationItem>,
  settings: TranslationSettings,
) {
  const values = yield* decodeReply(fencedJson(reply))

  return acceptedTranslations(batch, settings, (index) => values[String(index + 1)])
})

const withoutEchoedTag = (item: TranslationItem, text: string) => {
  const tag = `${lineTag(item.context)}|`

  return text.startsWith(tag) ? text.slice(tag.length) : text
}

const printedCode = /\\[NPV]\[\d+\]$/i

const startsMidSentence = (source: string) => {
  const removed = source.slice(0, source.indexOf(promptTextOf(source)))

  return printedCode.test(removed)
}

const cleanLine = (item: TranslationItem, line: string) => {
  const text = withoutEchoedTag(item, line)
    .trimEnd()
    .replaceAll(lineBreak, item.src.includes('\r\n') ? '\r\n' : '\n')

  return /^\s/.test(item.src) || startsMidSentence(item.src) ? text : text.trimStart()
}

export const hasNumberedLines = (reply: string) => /^\s*\d+\s*\|/m.test(reply)

/** Reads a numbered reply. A reply that was cut off loses only its unfinished last line. */
export const parseNumberedReply = (
  reply: { readonly text: string; readonly truncated?: boolean | undefined },
  batch: ReadonlyArray<TranslationItem>,
  settings: TranslationSettings,
) => {
  const found = new Map<number, string>()
  let open: number | undefined

  for (const line of reply.text.split(/\r?\n/)) {
    const [, number, text] = /^\s*(\d+)\s*\|(.*)$/.exec(line) ?? []

    if (number !== undefined && text !== undefined) {
      open = Number(number) - 1
      found.set(open, text)
      continue
    }

    const started = open === undefined ? undefined : found.get(open)

    if (
      open !== undefined &&
      started !== undefined &&
      batch[open]?.src.includes('\n') === true &&
      line.trim() !== '' &&
      !line.startsWith('```')
    ) {
      found.set(open, `${started}${lineBreak}${line}`)
    }
  }

  if (reply.truncated === true && open !== undefined) {
    found.delete(open)
  }

  return acceptedTranslations(batch, settings, (index) => {
    const item = batch[index]
    const line = found.get(index)

    return item === undefined || line === undefined ? undefined : cleanLine(item, line)
  })
}
