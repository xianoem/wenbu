/**
 * A TinkerBell script is a list of records, each a 32-bit length and a payload. Text records
 * start with `T`, then the text's id, its length in UTF-16 units and the units, each XORed with
 * that length. Commands start with `M#` or `M$`, then `N` numbers. Every record ends with 9999.
 * The game finds lines by their place in the list, so a script keeps its number of records.
 */

const textMark = 0x54

const numberMark = 0x4e

const endMark = Uint8Array.from([0x0f, 0x27, 0x00, 0x00])

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)

export const readScript = (script: Uint8Array): ReadonlyArray<Uint8Array> => {
  const numbers = view(script)
  const records: Array<Uint8Array> = []
  let at = 0

  while (at < script.length) {
    const length = at + 4 <= script.length ? numbers.getUint32(at, true) : -1

    if (length < 0 || at + 4 + length > script.length) {
      throw new Error('The script has a broken record.')
    }

    records.push(script.subarray(at + 4, at + 4 + length))
    at += 4 + length
  }

  return records
}

export const writeScript = (records: ReadonlyArray<Uint8Array>) => {
  const script = new Uint8Array(records.reduce((size, record) => size + 4 + record.length, 0))
  const numbers = view(script)
  let at = 0

  for (const record of records) {
    numbers.setUint32(at, record.length, true)
    script.set(record, at + 4)
    at += 4 + record.length
  }

  return script
}

export const textOf = (record: Uint8Array) => {
  if (record[0] !== textMark || record.length < 9) {
    return undefined
  }

  const numbers = view(record)
  const units = numbers.getUint32(5, true)

  if (9 + units * 2 > record.length) {
    return undefined
  }

  const characters = Array.from({ length: units }, (_, index) =>
    String.fromCharCode(numbers.getUint16(9 + index * 2, true) ^ (units & 0xffff)),
  )

  return { id: numbers.getUint32(1, true), text: characters.join('') }
}

export const textRecord = (id: number, text: string) => {
  const units = text.length
  const record = new Uint8Array(9 + units * 2 + endMark.length)
  const numbers = view(record)

  record[0] = textMark
  numbers.setUint32(1, id, true)
  numbers.setUint32(5, units, true)

  for (let index = 0; index < units; index++) {
    numbers.setUint16(9 + index * 2, text.charCodeAt(index) ^ (units & 0xffff), true)
  }

  record.set(endMark, 9 + units * 2)

  return record
}

/** The number of an `M#` or `M$` command: `70` waits for a click, `135` starts a choice. */
export const commandOf = (record: Uint8Array) =>
  record[0] === 0x4d && record[2] === numberMark && record.length >= 7
    ? view(record).getInt32(3, true)
    : undefined
