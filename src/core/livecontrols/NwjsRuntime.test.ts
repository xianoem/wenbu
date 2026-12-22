import { createServer, type Server, type Socket } from 'node:net'
import { runInNewContext } from 'node:vm'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Game } from '#contract/Library'
import {
  bridgeFileName,
  callExpression,
  chromiumMajor,
  connectNwjs,
  planLaunch,
} from './NwjsRuntime'

const bridgedGame = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folderPath = yield* fs.makeTempDirectoryScoped({ prefix: 'wenbu-nwjs-' })

  yield* fs.writeFileString(
    path.join(folderPath, 'package.json'),
    '{"name":"game","chromium-args":"--disable-devtools"}',
  )

  return Game.make({
    id: 'game-1',
    title: 'Aki',
    folderPath,
    executablePath: path.join(folderPath, 'Game.exe'),
    engine: 'rpg-maker-mv',
    sizeBytes: 1,
    translation: 'original',
    addedAt: '2026-01-01T00:00:00.000Z',
    playSeconds: 0,
    launchCount: 0,
    locale: 'auto',
    needsJapaneseLocale: false,
  })
})

const runBridge = (source: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const servers: Array<Server> = []
      const evaluated: Array<string> = []

      const listen = (handler: (socket: Socket) => void) => {
        const server = createServer(handler)

        servers.push(server)

        return server
      }

      const window = {
        eval: (code: string) => {
          evaluated.push(code)

          return '{"ok":true,"value":7}'
        },
      }

      runInNewContext(source, { require: () => ({ createServer: listen }), window })

      return { servers, evaluated }
    }),
    ({ servers }) => Effect.sync(() => servers.forEach((server) => server.close())),
  )

const binary = (text: string) => new TextEncoder().encode(text)

describe('NwjsRuntime', () => {
  it('reads the Chromium version an NW.js binary names, ignoring certificate OIDs', () => {
    expect(chromiumMajor(binary('\u00002.5.29.15\u0000171.1.1.10\u000065.0.3325.146\u0000'))).toBe(
      65,
    )

    expect(chromiumMajor(binary('1.3.6.1.4.1.311\u0000'))).toBeUndefined()
    expect(chromiumMajor(binary('Chrome/120.0.6099.71 '))).toBe(120)
  })

  it('calls the runtime, or reports that the page lost it', () => {
    expect(callExpression('setGold', [10])).toContain('live.call("setGold", [10])')
    expect(callExpression('snapshot', [])).toContain('wenbu-live-missing')
  })

  it.live('runs code for Wenbu only, not for whoever finds the port', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const game = yield* bridgedGame
      const launch = yield* planLaunch(game)
      const source = yield* fs.readFileString(path.join(game.folderPath, bridgeFileName))
      const { evaluated } = yield* runBridge(source)

      const stranger = yield* NodeSocket.makeNet({ host: '127.0.0.1', port: launch.port })
      const reader = yield* stranger.reader
      const writer = yield* stranger.writer

      yield* writer.write('POST / HTTP/1.1\n\n{"id":1,"code":"stolen()"}\n')
      yield* reader.pull.pipe(Effect.exit, Effect.timeout('2 seconds'))

      expect(evaluated).toEqual([])

      const runtime = yield* connectNwjs(game, launch)

      expect(yield* runtime.call('snapshot')).toBe(7)
      expect(evaluated).toHaveLength(1)
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    ),
  )
})
