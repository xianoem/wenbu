import { lineTag } from '../rpgmaker/LineTag'
import { repeatKey, type TextEntry, type TranslationItem } from '../rpgmaker/TextEntries'

export type EarlierLines = ReadonlyMap<string, ReadonlyArray<TranslationItem>>

export type EarlierLinesOf = (batch: ReadonlyArray<TranslationItem>) => EarlierLines

const earlierLimit = 10

// A batch already shows some of a scene it has joined, so a gap in it needs fewer lines.
const gapLimit = 3

/**
 * The event page or common event an RPG Maker line is said in. Database text and menus have none.
 * Neither do WOLF RPG and TinkerBell lines, whose files are in subfolders: their scenes outgrow a
 * batch, so earlier lines would cost far more there.
 */
export const sceneOf = (entryId: string) => /^[^/]*::\/(?:.*?\/list)(?=\/\d)/s.exec(entryId)?.[0]

/** Finds the lines said just before those of a batch, which the batch itself doesn't show. */
export const earlierLinesIn = (
  entries: ReadonlyArray<Pick<TextEntry, 'id' | 'src' | 'context'>>,
): EarlierLinesOf => {
  const positions = new Map(entries.map((entry, index) => [entry.id, index]))

  return (batch) => {
    const shownIds = new Set<string>()
    const shownScenes = new Set<string | undefined>()
    const shownTexts = new Set<string>()
    const earlier = new Map<string, ReadonlyArray<TranslationItem>>()

    for (const item of batch) {
      const entryId = item.entryIds[0] ?? item.id
      const position = positions.get(entryId) ?? 0
      const scene = sceneOf(entryId)
      const limit = shownScenes.has(scene) ? gapLimit : earlierLimit
      const found: Array<TranslationItem> = []

      for (let index = position - 1; index >= 0 && found.length < limit; index -= 1) {
        const entry = entries[index]

        if (
          scene === undefined ||
          entry === undefined ||
          shownIds.has(entry.id) ||
          sceneOf(entry.id) !== scene
        ) {
          break
        }

        shownIds.add(entry.id)

        if (lineTag(entry.context) === 'name' || shownTexts.has(repeatKey(entry))) {
          continue
        }

        shownTexts.add(repeatKey(entry))

        found.unshift({
          id: entry.id,
          src: entry.src,
          context: entry.context,
          entryIds: [entry.id],
        })
      }

      shownIds.add(entryId)
      shownScenes.add(scene)
      shownTexts.add(repeatKey(item))

      if (found.length > 0) {
        earlier.set(item.id, found)
      }
    }

    return earlier
  }
}
