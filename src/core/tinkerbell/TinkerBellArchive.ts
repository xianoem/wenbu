/**
 * Cyberworks TinkerBell games keep their files in pairs of archives: an index (`Arc01.dat`) that
 * lists where each entry lies in its data file (`Arc04.dat`). The index is LZSS-compressed behind
 * a header of two sizes written as decimal digits.
 */

export interface ArchiveEntry {
  readonly id: number
  /** The kind of entry, a letter: `a` for scripts. */
  readonly type: string
  readonly unpackedSize: number
  /** The entry as the data file holds it, compressed when it is smaller than `unpackedSize`. */
  readonly stored: Uint8Array
  /** The index record's bytes after the four numbers, kept as the game wrote them. */
  readonly tail: Uint8Array
  readonly contents: () => Uint8Array
}

const sizeDigits = 8

const blank = 0xff

const recordNumbers = 16

const windowSize = 4096

const windowStart = 0xfee

const isDigitByte = (byte: number) => byte === blank || (byte >= 0x76 && byte <= 0x7f)

/** Reads a size written as eight decimal digits, each `digit ^ 0x7F`, with blanks for zeros. */
export const readSize = (data: Uint8Array, offset: number) => {
  let size = 0

  for (let index = 0; index < sizeDigits; index++) {
    const byte = data[offset + index] ?? blank

    size = size * 10 + (byte === blank ? 0 : byte ^ 0x7f)
  }

  return size
}

export const sizeBytes = (size: number) => {
  const digits = String(size).padStart(sizeDigits, '0')

  return Uint8Array.from(digits, (digit) => (digit === '0' ? blank : Number(digit) ^ 0x7f))
}

/** Whether a file starts the way an index does: two non-zero sizes in digit bytes. */
export const isIndexHeader = (data: Uint8Array) =>
  data.length >= sizeDigits * 2 &&
  data.subarray(0, sizeDigits * 2).every((byte) => isDigitByte(byte)) &&
  readSize(data, 0) > 0 &&
  readSize(data, sizeDigits) > 0

export const decodeLzss = (input: Uint8Array, outputSize: number) => {
  const output = new Uint8Array(outputSize)
  const window = new Uint8Array(windowSize)
  const mask = windowSize - 1
  let read = 0
  let written = 0

  while (read < input.length && written < outputSize) {
    const flags = input[read++]!

    for (let bit = 0; bit < 8 && read < input.length && written < outputSize; bit++) {
      if ((flags >> bit) & 1) {
        const byte = input[read++]!

        output[written] = byte
        window[(windowStart + written) & mask] = byte
        written++
        continue
      }

      if (read + 1 >= input.length) {
        throw new Error('The archive index is cut short.')
      }

      const low = input[read++]!
      const high = input[read++]!
      const from = low | ((high & 0xf0) << 4)
      const length = (high & 0x0f) + 3

      for (let copied = 0; copied < length && written < outputSize; copied++) {
        const byte = window[(from + copied) & mask]!

        output[written] = byte
        window[(windowStart + written) & mask] = byte
        written++
      }
    }
  }

  if (written < outputSize) {
    throw new Error('The archive index is cut short.')
  }

  return output
}

/** LZSS made only of literals: larger than the original by one byte in nine, and always valid. */
export const storeLzss = (data: Uint8Array) => {
  const output = new Uint8Array(data.length + Math.ceil(data.length / 8))
  let written = 0

  for (let from = 0; from < data.length; from += 8) {
    const chunk = data.subarray(from, from + 8)

    output[written++] = 0xff
    output.set(chunk, written)
    written += chunk.length
  }

  return output
}

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)

const readIndex = (index: Uint8Array) => {
  if (!isIndexHeader(index)) {
    throw new Error('The archive index has no size header.')
  }

  const unpacked = readSize(index, 0)
  const packed = readSize(index, sizeDigits)
  const body = index.subarray(sizeDigits * 2, sizeDigits * 2 + packed)

  if (body.length < packed) {
    throw new Error('The archive index is cut short.')
  }

  return decodeLzss(body, unpacked)
}

export const readTinkerBellArchive = (
  index: Uint8Array,
  data: Uint8Array,
): ReadonlyArray<ArchiveEntry> => {
  const records = readIndex(index)
  const numbers = view(records)
  const entries: Array<ArchiveEntry> = []
  let at = 0

  while (at < records.length) {
    const length = at + 4 <= records.length ? numbers.getUint32(at, true) : 0
    const start = at + 4

    if (length <= recordNumbers || start + length > records.length) {
      throw new Error('The archive index has a broken record.')
    }

    const unpackedSize = numbers.getUint32(start + 4, true)
    const storedSize = numbers.getUint32(start + 8, true)
    const offset = numbers.getUint32(start + 12, true)

    if (offset + storedSize > data.length) {
      throw new Error('The archive index points past the end of its data file.')
    }

    const stored = data.subarray(offset, offset + storedSize)

    entries.push({
      id: numbers.getUint32(start, true),
      type: String.fromCharCode(records[start + recordNumbers]!),
      unpackedSize,
      stored,
      tail: records.slice(start + recordNumbers, start + length),
      contents: () => (storedSize === unpackedSize ? stored : decodeLzss(stored, unpackedSize)),
    })

    at = start + length
  }

  return entries
}

/**
 * Lays the entries out again in their order, putting `replaced` contents in uncompressed, and
 * writes an index for them.
 */
export const writeTinkerBellArchive = (
  entries: ReadonlyArray<ArchiveEntry>,
  replaced: ReadonlyMap<number, Uint8Array> = new Map(),
) => {
  const parts = entries.map((entry) => {
    const contents = replaced.get(entry.id)

    return contents === undefined
      ? { entry, stored: entry.stored, unpackedSize: entry.unpackedSize }
      : { entry, stored: contents, unpackedSize: contents.length }
  })

  const data = new Uint8Array(parts.reduce((size, part) => size + part.stored.length, 0))

  const records = new Uint8Array(
    parts.reduce((size, part) => size + 4 + recordNumbers + part.entry.tail.length, 0),
  )

  const numbers = view(records)
  let offset = 0
  let at = 0

  for (const { entry, stored, unpackedSize } of parts) {
    data.set(stored, offset)
    numbers.setUint32(at, recordNumbers + entry.tail.length, true)
    numbers.setUint32(at + 4, entry.id, true)
    numbers.setUint32(at + 8, unpackedSize, true)
    numbers.setUint32(at + 12, stored.length, true)
    numbers.setUint32(at + 16, offset, true)
    records.set(entry.tail, at + 4 + recordNumbers)
    offset += stored.length
    at += 4 + recordNumbers + entry.tail.length
  }

  const packed = storeLzss(records)

  const index = Uint8Array.from([
    ...sizeBytes(records.length),
    ...sizeBytes(packed.length),
    ...packed,
  ])

  return { index, data }
}
