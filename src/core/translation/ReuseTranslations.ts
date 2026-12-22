import { repeatKey, type TranslationItem } from '../rpgmaker/TextEntries'
import type { LineTranslation } from './TranslationLines'

export interface FinishedLine extends LineTranslation {
  readonly src: string
  readonly context: string
  readonly edited: boolean
}

const mostCommon = (texts: ReadonlyArray<string>) => {
  const [first] = [...Map.groupBy(texts, (text) => text)].toSorted(
    ([, left], [, right]) => right.length - left.length,
  )

  return first?.[0]
}

const bestText = (lines: ReadonlyArray<FinishedLine>) =>
  lines.find((line) => line.edited)?.text ?? mostCommon(lines.map((line) => line.text))

/** Fills items from lines already translated, so only text new to the game is sent. */
export const reuseFinished = (
  items: ReadonlyArray<TranslationItem>,
  finished: ReadonlyArray<FinishedLine>,
  speakerOf: (entryId: string) => string | undefined = () => undefined,
) => {
  const keyOf = (entryId: string, line: { readonly src: string; readonly context: string }) =>
    `${speakerOf(entryId) ?? ''}|${repeatKey(line)}`

  const byKey = Map.groupBy(finished, (line) => keyOf(line.entryId, line))
  const reused: Array<LineTranslation> = []
  const remaining: Array<TranslationItem> = []

  for (const item of items) {
    const text = bestText(byKey.get(keyOf(item.entryIds[0] ?? item.id, item)) ?? [])

    if (text === undefined) {
      remaining.push(item)
      continue
    }

    reused.push(...item.entryIds.map((entryId) => ({ entryId, text })))
  }

  return { reused, remaining }
}
