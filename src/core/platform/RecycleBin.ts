import { Context, Crypto, Deferred, Effect, Layer, Schema } from 'effect'
import { FilesTrashed, TrashFiles } from '#contract/CoreMessages'

const isFilesTrashed = Schema.is(FilesTrashed)

export class RecycleBinError extends Schema.TaggedError<RecycleBinError>()('RecycleBinError', {
  stuck: Schema.String,
}) {}

/** Moves files and folders to the Recycle Bin, and never deletes them for good. */
export class RecycleBin extends Context.Service<
  RecycleBin,
  { readonly trash: (paths: ReadonlyArray<string>) => Effect.Effect<void, RecycleBinError> }
>()('wenbu/core/platform/RecycleBin') {
  static readonly live = Layer.effect(
    RecycleBin,
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto
      const waiting = new Map<string, Deferred.Deferred<FilesTrashed>>()

      const receive = (event: Electron.MessageEvent) => {
        if (isFilesTrashed(event.data)) {
          const deferred = waiting.get(event.data.id)

          if (deferred !== undefined) {
            Deferred.doneUnsafe(deferred, Effect.succeed(event.data))
          }
        }
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => process.parentPort.on('message', receive)),
        () => Effect.sync(() => process.parentPort.off('message', receive)),
      )

      const trash = Effect.fn('RecycleBin.trash')(function* (paths: ReadonlyArray<string>) {
        const id = yield* Effect.orDie(crypto.randomUUIDv7())
        const deferred = yield* Deferred.make<FilesTrashed>()

        waiting.set(id, deferred)
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron's parentPort is not a window and takes no target origin.
        process.parentPort.postMessage(TrashFiles.make({ id, paths }))

        const { stuck } = yield* Deferred.await(deferred).pipe(
          Effect.ensuring(Effect.sync(() => waiting.delete(id))),
        )

        if (stuck !== undefined) {
          return yield* new RecycleBinError({ stuck })
        }
      })

      return RecycleBin.of({ trash })
    }),
  )
}
