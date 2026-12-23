import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { DateTime, Duration, Effect, FileSystem, Layer, Path } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcTest } from 'effect/rpc'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { BackupsRpc } from '#contract/Backups'
import { NotEnoughSpace } from '#contract/Storage'
import * as Database from '../platform/Database'
import { DiskSpace } from '../platform/DiskSpace'
import { backupsRpc } from './Backups'
import { prepareDatabase } from './PrepareDatabase'

const gb = 1024 ** 3

const start = DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-23T09:00:00Z'))

interface Place {
  readonly database: string
  readonly backups: string
}

const makePlace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wenbu-backups-' })

  yield* TestClock.setTime(start)

  return { database: path.join(root, 'wenbu.sqlite'), backups: path.join(root, 'Wenbu Backups') }
})

const wenbuAt = (place: Place, version: string, freeBytes = 100 * gb) =>
  Layer.unwrap(
    Effect.gen(function* () {
      yield* prepareDatabase({ filename: place.database, defaultFolder: place.backups, version })

      return backupsRpc({
        filename: place.database,
        defaultFolder: place.backups,
        version,
      }).pipe(
        Layer.provideMerge(KeyValueStore.layerSql({ table: 'settings' })),
        Layer.provideMerge(Database.layer(place.database)),
        Layer.provide(DiskSpace.fixed(freeBytes)),
      )
    }),
  )

const running = <A, E, R>(place: Place, effect: Effect.Effect<A, E, R>, version = '1.0.0') =>
  effect.pipe(Effect.provide(wenbuAt(place, version), { local: true }))

const remember = (value: string) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('note', value)
  })

const remembered = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore

  return yield* store.get('note')
})

const getBackups = Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(BackupsRpc)

  return yield* client.getBackups()
})

const backUpNow = Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(BackupsRpc)

  return yield* client.backUpNow()
})

const restore = (name: string) =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(BackupsRpc)

    yield* client.restoreBackup({ name })
  })

const saveSettings = (schedule: 'off' | 'daily' | 'weekly', folder: string) =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(BackupsRpc)

    yield* client.saveBackupSettings({ schedule, folder })
  })

/** Backups run on real files, so the test clock can't tell when one has finished. */
const eventually = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.tap(() => TestClock.withLive(Effect.sleep('10 millis'))),
    Effect.repeat({ until: done, times: 300 }),
  )

describe('Backups', () => {
  it.effect('starts with daily backups in the default folder and none made', () =>
    Effect.gen(function* () {
      const place = yield* makePlace
      const state = yield* running(place, getBackups)

      assert.deepStrictEqual(state.settings, { schedule: 'daily', folder: place.backups })
      assert.deepStrictEqual(state.backups, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('makes a backup that is one complete file', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* makePlace

      const state = yield* running(
        place,
        Effect.gen(function* () {
          yield* backUpNow

          return yield* getBackups
        }),
      )

      const [backup] = state.backups

      assert.strictEqual(state.backups.length, 1)
      assert.strictEqual(backup?.reason, 'manual')
      assert.strictEqual(backup?.madeAt, '2026-12-23T09:00:00.000Z')
      assert.isAbove(backup?.sizeBytes ?? 0, 0)
      assert.deepStrictEqual(yield* fs.readDirectory(place.backups), [backup?.name])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps the newest five and leaves other files alone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const place = yield* makePlace

      yield* fs.makeDirectory(place.backups)
      yield* fs.writeFileString(path.join(place.backups, 'mine.sqlite'), 'mine')

      const state = yield* running(
        place,
        Effect.gen(function* () {
          yield* saveSettings('off', place.backups)

          yield* Effect.forEach(
            Array.from({ length: 7 }),
            () => Effect.andThen(TestClock.adjust('1 minute'), backUpNow),
            { discard: true },
          )

          return yield* getBackups
        }),
      )

      assert.strictEqual(state.backups.length, 5)
      assert.strictEqual(state.backups[0]?.madeAt, '2026-12-23T09:07:00.000Z')
      assert.strictEqual(state.backups[4]?.madeAt, '2026-12-23T09:03:00.000Z')
      assert.strictEqual((yield* fs.readDirectory(place.backups)).length, 6)
      assert.isTrue(yield* fs.exists(path.join(place.backups, 'mine.sqlite')))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a backup the drive has no room for', () =>
    Effect.gen(function* () {
      const place = yield* makePlace

      const error = yield* backUpNow.pipe(
        Effect.flip,
        Effect.provide(wenbuAt(place, '1.0.0', 1024)),
      )

      assert.instanceOf(error, NotEnoughSpace)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('backs up on its own once a day', () =>
    Effect.gen(function* () {
      const place = yield* makePlace

      yield* running(
        place,
        Effect.gen(function* () {
          yield* TestClock.adjust('2 minutes')

          const first = yield* eventually(getBackups, (state) => state.backups.length === 1)

          assert.strictEqual(first.backups[0]?.reason, 'daily')

          yield* TestClock.adjust('3 hours')
          yield* TestClock.withLive(Effect.sleep('100 millis'))

          assert.strictEqual((yield* getBackups).backups.length, 1)

          yield* Effect.forEach(
            Array.from({ length: 24 }),
            () =>
              Effect.andThen(
                TestClock.adjust(Duration.hours(1)),
                TestClock.withLive(Effect.sleep('10 millis')),
              ),
            { discard: true },
          )

          const second = yield* eventually(getBackups, (state) => state.backups.length === 2)

          assert.strictEqual(second.backups.length, 2)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('makes no automatic backup when they are off', () =>
    Effect.gen(function* () {
      const place = yield* makePlace

      yield* running(
        place,
        Effect.gen(function* () {
          yield* saveSettings('off', place.backups)
          yield* TestClock.adjust('30 hours')
          yield* TestClock.withLive(Effect.sleep('100 millis'))

          assert.deepStrictEqual((yield* getBackups).backups, [])
        }),
      )

      yield* running(
        place,
        Effect.gen(function* () {
          assert.deepStrictEqual((yield* getBackups).backups, [])
        }),
        '1.1.0',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('says why an automatic backup failed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const place = yield* makePlace
      const blocked = path.join(path.dirname(place.database), 'a file')

      yield* fs.writeFileString(blocked, '')

      yield* running(
        place,
        Effect.gen(function* () {
          yield* saveSettings('daily', path.join(blocked, 'backups'))
          yield* TestClock.adjust('2 minutes')

          const state = yield* eventually(getBackups, (current) => current.problem !== undefined)

          assert.isDefined(state.problem)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('backs up before a newer version opens the database, once', () =>
    Effect.gen(function* () {
      const place = yield* makePlace

      assert.deepStrictEqual((yield* running(place, getBackups)).backups, [])

      const updated = yield* running(place, getBackups, '1.1.0')

      assert.strictEqual(updated.backups.length, 1)
      assert.strictEqual(updated.backups[0]?.reason, 'update')
      assert.strictEqual(updated.backups[0]?.version, '1.1.0')
      assert.strictEqual((yield* running(place, getBackups, '1.1.0 (dev)')).backups.length, 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('restores a backup on the next start and keeps what it replaced', () =>
    Effect.gen(function* () {
      const place = yield* makePlace

      yield* running(
        place,
        Effect.gen(function* () {
          yield* remember('before')

          const backup = yield* backUpNow

          yield* TestClock.adjust('1 second')
          yield* remember('after')
          yield* restore(backup.name)

          assert.strictEqual(yield* remembered, 'after')
        }),
      )

      const replaced = yield* running(
        place,
        Effect.gen(function* () {
          assert.strictEqual(yield* remembered, 'before')

          const { backups } = yield* getBackups

          assert.deepStrictEqual(
            backups.map((backup) => backup.reason),
            ['restore', 'manual'],
          )

          return backups[0]?.name ?? ''
        }),
      )

      yield* running(place, restore(replaced))

      assert.strictEqual(yield* running(place, remembered), 'after')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps the current backup settings through a restore', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const place = yield* makePlace
      const moved = path.join(path.dirname(place.database), 'Moved')

      yield* running(
        place,
        Effect.gen(function* () {
          yield* saveSettings('weekly', moved)

          const backup = yield* backUpNow

          yield* saveSettings('off', moved)
          yield* restore(backup.name)
        }),
      )

      assert.deepStrictEqual((yield* running(place, getBackups)).settings, {
        schedule: 'off',
        folder: moved,
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a damaged backup, a newer one, and a file that is not a backup', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const place = yield* makePlace

      yield* running(
        place,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const damaged = yield* backUpNow

          yield* fs.writeFileString(path.join(place.backups, damaged.name), 'not a database')
          assert.match((yield* Effect.flip(restore(damaged.name))).message, /damaged/)

          yield* TestClock.adjust('1 second')
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9999, 'later')`

          const newer = yield* backUpNow

          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 9999`
          assert.match((yield* Effect.flip(restore(newer.name))).message, /newer Wenbu/)
          assert.match((yield* Effect.flip(restore('../wenbu.sqlite'))).message, /isn't there/)

          yield* remember('still here')
        }),
      )

      assert.strictEqual(yield* running(place, remembered), 'still here')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
