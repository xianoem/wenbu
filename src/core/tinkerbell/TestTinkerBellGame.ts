import { Effect, FileSystem, Path } from 'effect'
import { type ArchiveEntry, storeLzss, writeTinkerBellArchive } from './TinkerBellArchive'
import { textRecord, writeScript } from './TinkerBellScript'

const int32 = (value: number) => {
  const out = new Uint8Array(4)

  new DataView(out.buffer).setInt32(0, value, true)

  return [...out]
}

/** A command record: `M#`, its number and arguments as `N` values, and the end mark 9999. */
export const command = (...numbers: ReadonlyArray<number>) =>
  Uint8Array.from([
    0x4d,
    0x23,
    ...numbers.flatMap((value) => [0x4e, ...int32(value)]),
    15,
    39,
    0,
    0,
  ])

const entry = (
  id: number,
  type: string,
  contents: Uint8Array,
  stored = contents,
): ArchiveEntry => ({
  id,
  type,
  unpackedSize: contents.length,
  stored,
  tail: Uint8Array.from([type.charCodeAt(0), 0x30, 0xff, 0xff, 0xff, 0xff, 0x00]),
  contents: () => contents,
})

/** A scene: Yayoi speaks two lines, a narrated line, then a choice. */
export const sceneScript = writeScript([
  textRecord(200001, '【弥生】\n'),
  command(43, 244, 1),
  textRecord(200003, '「のどかも、いつまでもスマホいじってないで早くご飯食べちゃっ\n'),
  textRecord(200004, '　て」\n'),
  command(70),
  textRecord(200006, '　食事を終えた夫が席を立つ。\n'),
  command(70),
  command(135, 1),
  textRecord(200009, 'メッセージを送る\n'),
  command(136, 5, 0),
])

/** A compressed table that is not a script, which must come through unchanged. */
export const flagTable = Uint8Array.from([1, 2, 3, 4])

/** A TinkerBell game folder: its program, the script archive and its index. */
export const makeTinkerBellGame = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'wenbu-tinkerbell-' })

  const archive = writeTinkerBellArchive([
    entry(2, 'a', sceneScript),
    entry(223, 'e', flagTable, storeLzss(flagTable)),
  ])

  yield* fs.writeFile(path.join(folder, 'Arc01.dat'), archive.index)
  yield* fs.writeFile(path.join(folder, 'Arc04.dat'), archive.data)
  yield* fs.writeFileString(path.join(folder, 'パートの奥さん.exe'), 'MZ')

  return folder
})
