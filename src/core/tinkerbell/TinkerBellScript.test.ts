import { describe, expect, it } from '@effect/vitest'
import { command } from './TestTinkerBellGame'
import { commandOf, readScript, textOf, textRecord, writeScript } from './TinkerBellScript'

const int32 = (value: number) => {
  const out = new Uint8Array(4)

  new DataView(out.buffer).setInt32(0, value, true)

  return [...out]
}

const end = int32(9999)

describe('text records', () => {
  it('reads text the game stores as UTF-16 scrambled by its length', () => {
    // 【久】 and a line break, as the game wrote it: four units, each XOR 4.
    const record = Uint8Array.from([
      0x54,
      ...int32(300001),
      ...int32(4),
      0x14,
      0x30,
      0x41,
      0x4e,
      0x15,
      0x30,
      0x0e,
      0x00,
      ...end,
    ])

    expect(textOf(record)).toEqual({ id: 300001, text: '【久】\n' })
  })

  it('writes text the way it reads it', () => {
    expect(textOf(textRecord(200014, 'Good morning.\n'))).toEqual({
      id: 200014,
      text: 'Good morning.\n',
    })

    expect(textOf(textRecord(200015, ''))).toEqual({ id: 200015, text: '' })
  })

  it('has no text for a command', () => {
    expect(textOf(command(70))).toBeUndefined()
  })
})

describe('commands', () => {
  it('reads a command’s number', () => {
    expect(commandOf(command(135, 1))).toBe(135)
    expect(commandOf(textRecord(1, 'x\n'))).toBeUndefined()
  })
})

describe('scripts', () => {
  it('splits a script into records and joins them back', () => {
    const records = [command(43, 244, 1), textRecord(1, '「あっ……」\n'), command(70)]
    const script = writeScript(records)

    expect(readScript(script)).toEqual(records)
  })

  it('refuses a script whose last record runs past its end', () => {
    expect(() => readScript(writeScript([command(70)]).subarray(0, 8))).toThrow()
  })
})
