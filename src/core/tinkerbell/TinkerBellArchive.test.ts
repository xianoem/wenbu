import { describe, expect, it } from '@effect/vitest'
import {
  decodeLzss,
  isIndexHeader,
  readSize,
  readTinkerBellArchive,
  sizeBytes,
  storeLzss,
  writeTinkerBellArchive,
} from './TinkerBellArchive'

const bytes = (text: string) => new TextEncoder().encode(text)

const text = (data: Uint8Array) => new TextDecoder().decode(data)

const uint32 = (value: number) => {
  const out = new Uint8Array(4)

  new DataView(out.buffer).setUint32(0, value, true)

  return [...out]
}

/** One index record: its id, sizes and offset, then the type and the bytes the game keeps after it. */
const indexRecord = (
  id: number,
  unpacked: number,
  packed: number,
  offset: number,
  type: string,
) => [
  ...uint32(23),
  ...uint32(id),
  ...uint32(unpacked),
  ...uint32(packed),
  ...uint32(offset),
  type.charCodeAt(0),
  0x30,
  0xff,
  0xff,
  0xff,
  0xff,
  0x00,
]

const indexFile = (records: ReadonlyArray<number>) => {
  const packed = storeLzss(Uint8Array.from(records))

  return Uint8Array.from([...sizeBytes(records.length), ...sizeBytes(packed.length), ...packed])
}

describe('sizes', () => {
  it('writes each decimal digit as one byte, and zeros as blanks, the way the game does', () => {
    expect([...sizeBytes(1120)]).toEqual([0xff, 0xff, 0xff, 0xff, 0x7e, 0x7e, 0x7d, 0xff])
    expect(readSize(sizeBytes(29808), 0)).toBe(29808)
  })

  it('knows an index file by its size header', () => {
    expect(isIndexHeader(Uint8Array.from([...sizeBytes(7803), ...sizeBytes(2584)]))).toBe(true)
    expect(isIndexHeader(bytes('RIFF....WAVEfmt '))).toBe(false)
    expect(isIndexHeader(Uint8Array.from([...sizeBytes(0), ...sizeBytes(0)]))).toBe(false)
  })
})

describe('LZSS', () => {
  it('copies earlier output for a back reference', () => {
    expect(text(decodeLzss(Uint8Array.from([0x07, 0x61, 0x62, 0x63, 0xee, 0xf0]), 6))).toBe(
      'abcabc',
    )
  })

  it('reads back what it stored', () => {
    const data = bytes('a script of nineteen')

    expect(text(decodeLzss(storeLzss(data), data.length))).toBe('a script of nineteen')
  })
})

describe('archives', () => {
  const script = bytes('script one')
  const table = Uint8Array.from([0x03, 0x61, 0x62])

  const index = indexFile([
    ...indexRecord(0, script.length, script.length, 0, 'a'),
    ...indexRecord(1, 2, table.length, script.length, 'e'),
  ])

  const data = Uint8Array.from([...script, ...table])

  it('reads each entry and unpacks the compressed ones', () => {
    const entries = readTinkerBellArchive(index, data)

    expect(entries.map((entry) => [entry.id, entry.type])).toEqual([
      [0, 'a'],
      [1, 'e'],
    ])

    expect(text(entries[0]!.contents())).toBe('script one')
    expect(text(entries[1]!.contents())).toBe('ab')
  })

  it('writes back the same data and an index that reads the same', () => {
    const entries = readTinkerBellArchive(index, data)
    const written = writeTinkerBellArchive(entries)

    expect(written.data).toEqual(data)

    expect(readTinkerBellArchive(written.index, written.data).map((entry) => entry.stored)).toEqual(
      entries.map((entry) => entry.stored),
    )
  })

  it('moves the entries after one whose contents changed', () => {
    const entries = readTinkerBellArchive(index, data)
    const longer = bytes('script one, translated')
    const written = writeTinkerBellArchive(entries, new Map([[0, longer]]))
    const reread = readTinkerBellArchive(written.index, written.data)

    expect(text(reread[0]!.contents())).toBe('script one, translated')
    expect(text(reread[1]!.contents())).toBe('ab')
    expect(reread[1]!.type).toBe('e')
  })

  it('refuses an index whose records run past its end', () => {
    const broken = indexFile([...indexRecord(0, 4, 4, 0, 'a')].slice(0, 20))

    expect(() => readTinkerBellArchive(broken, data)).toThrow()
  })

  it('refuses an entry that lies outside the data file', () => {
    const outside = indexFile(indexRecord(0, 4, 4, 100, 'a'))

    expect(() => readTinkerBellArchive(outside, data)).toThrow()
  })
})
