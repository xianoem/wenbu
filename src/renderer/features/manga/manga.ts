import { Effect, Stream } from 'effect'
import { Core } from '#lib/rpc'

export const mangaSettingsKeys = ['manga-settings']

export const mangaSettingsAtom = Core.query('getMangaSettings', undefined, {
  reactivityKeys: mangaSettingsKeys,
})

export const saveMangaSettingsAtom = Core.mutation('saveMangaSettings')

export const addMangaFoldersAtom = Core.mutation('addMangaFolders')

export const retranslateMangaFolderAtom = Core.mutation('retranslateMangaFolder')

export const retryMangaRunAtom = Core.mutation('retryMangaRun')

export const moveQueuedFolderAtom = Core.mutation('moveQueuedFolder')

export const removeQueuedFolderAtom = Core.mutation('removeQueuedFolder')

export const holdMangaQueueAtom = Core.mutation('holdMangaQueue')

export const cancelMangaRunAtom = Core.mutation('cancelMangaRun')

export const removeMangaRunAtom = Core.mutation('removeMangaRun')

export const mangaRunsAtom = Core.runtime.atom(
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* Core

      return client('watchMangaRuns', undefined)
    }),
  ),
)

export const mangaQueueAtom = Core.runtime.atom(
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* Core

      return client('watchMangaQueue', undefined)
    }),
  ),
)

export const mangaRuntimeAtom = Core.runtime.atom(
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* Core

      return client('watchMangaRuntime', undefined)
    }),
  ),
)
