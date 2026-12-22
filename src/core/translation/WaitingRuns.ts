import { Effect, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { TranslationSettings } from '#contract/GameTranslation'

const SentItem = Schema.Struct({
  id: Schema.String,
  src: Schema.String,
  context: Schema.String,
  entryIds: Schema.Array(Schema.String),
})

const SentBatch = Schema.Struct({
  id: Schema.String,
  /** The lines of each request, by the request's place in the batch. */
  requests: Schema.Array(Schema.Array(SentItem)),
})

export type SentBatch = typeof SentBatch.Type

const WaitingRow = Schema.Struct({
  run_id: Schema.String,
  settings: Schema.fromJsonString(TranslationSettings),
  batch: Schema.NullOr(Schema.fromJsonString(SentBatch)),
})

const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(TranslationSettings))

const encodeBatch = Schema.encodeEffect(Schema.fromJsonString(SentBatch))

/** Runs that wait for cheaper hours or for a batch, so they go on after Wenbu was closed. */
export const makeWaitingRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: WaitingRow,
    execute: (runId) =>
      sql`SELECT run_id, settings, batch FROM translation_waits WHERE run_id = ${runId}`,
  })

  const add = Effect.fnUntraced(function* (
    runId: string,
    gameId: string,
    settings: TranslationSettings,
  ) {
    yield* sql`INSERT INTO translation_waits ${sql.insert({
      run_id: runId,
      game_id: gameId,
      settings: yield* encodeSettings(settings),
      batch: null,
    })}`
  }, Effect.orDie)

  const setBatch = Effect.fnUntraced(function* (runId: string, batch: SentBatch) {
    yield* sql`UPDATE translation_waits SET batch = ${yield* encodeBatch(batch)} WHERE run_id = ${runId}`
  }, Effect.orDie)

  return {
    add,
    setBatch,
    find: (runId: string) => Effect.map(Effect.orDie(find(runId)), Option.getOrUndefined),
    remove: (runId: string) =>
      Effect.orDie(sql`DELETE FROM translation_waits WHERE run_id = ${runId}`),
  }
})
