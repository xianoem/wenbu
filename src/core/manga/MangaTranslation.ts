import { Context, Effect, Layer, Option, Ref } from 'effect'
import type { MangaError } from '#contract/Manga'

export interface FolderTranslator {
  readonly ready: Effect.Effect<boolean>
  readonly translate: (folder: string) => Effect.Effect<void, MangaError>
  /** Whether the gallery's pages are being translated or wait in the queue. */
  readonly busy: (gallery: string) => Effect.Effect<boolean>
}

/** Lets other features use the manga queue: Downloads adds a gallery that arrived to it. */
export class MangaTranslation extends Context.Service<
  MangaTranslation,
  {
    readonly register: (translator: FolderTranslator) => Effect.Effect<void>
    readonly translator: Effect.Effect<Option.Option<FolderTranslator>>
  }
>()('wenbu/core/manga/MangaTranslation') {
  static readonly layer = Layer.effect(
    MangaTranslation,
    Effect.gen(function* () {
      const current = yield* Ref.make(Option.none<FolderTranslator>())

      return MangaTranslation.of({
        register: (translator) => Ref.set(current, Option.some(translator)),
        translator: Ref.get(current),
      })
    }),
  )
}
