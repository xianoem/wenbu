import { describe, expect, it } from '@effect/vitest'
import { earlierLinesIn, sceneOf } from './Scenes'

const line = (id: string, src: string, context = 'Map001.json -> Show Text') => ({
  id,
  src,
  context,
  entryIds: [id],
})

const said = (page: number, index: number, src: string, context?: string) =>
  line(`Map001.json::/events/1/pages/${page}/list/${index}/parameters/0`, src, context)

const textsBefore = (
  lines: ReadonlyArray<ReturnType<typeof line>>,
  batch: ReadonlyArray<ReturnType<typeof line>>,
) => {
  const earlier = earlierLinesIn(lines)(batch)

  return batch.map((item) => (earlier.get(item.id) ?? []).map((found) => found.src))
}

describe('sceneOf', () => {
  it('names the event page or common event a line belongs to', () => {
    const page = sceneOf('Map001.json::/events/1/pages/0/list/3/parameters/0')

    expect(page).toBeDefined()
    expect(sceneOf('Map001.json::/events/1/pages/0/list/9/parameters/0/1')).toBe(page)
    expect(sceneOf('Map001.json::/events/1/pages/1/list/3/parameters/0')).not.toBe(page)
    expect(sceneOf('Map002.json::/events/1/pages/0/list/3/parameters/0')).not.toBe(page)
    expect(sceneOf('CommonEvents.json::/7/list/3/parameters/0')).toBeDefined()
  })

  it('gives lines of other engines no scene', () => {
    expect(sceneOf('mps/Map001.json::/events/1/pages/0/list/3/wenbu/body')).toBeUndefined()
    expect(sceneOf('common/386_村.json::/commands/21/wenbu/body')).toBeUndefined()
    expect(sceneOf('scripts/0022::/messages/185/body')).toBeUndefined()
  })

  it('gives database text and menu terms no scene', () => {
    expect(sceneOf('Items.json::/4/name')).toBeUndefined()
    expect(sceneOf('System.json::/terms/commands/2')).toBeUndefined()
    expect(sceneOf('System.json::/terms/messages/actionFailure')).toBeUndefined()
    expect(sceneOf('Map001.json::/displayName')).toBeUndefined()
  })
})

describe('earlierLinesIn', () => {
  it('gives the lines just before a batch that starts inside a scene', () => {
    const lines = Array.from({ length: 14 }, (_, index) => said(0, index, `台詞${index}`))

    expect(textsBefore(lines, lines.slice(12))).toEqual([
      Array.from({ length: 10 }, (_, index) => `台詞${index + 2}`),
      [],
    ])
  })

  it('stops at the start of the scene', () => {
    const lines = [said(0, 0, '別の話'), said(1, 0, '姉さんはどこ？'), said(1, 1, 'もう帰ったよ。')]

    expect(textsBefore(lines, [lines[2]!])).toEqual([['姉さんはどこ？']])
    expect(textsBefore(lines, [lines[1]!])).toEqual([[]])
  })

  it('fills the gaps between scattered lines without repeating what the batch shows', () => {
    const lines = ['一', '二', '三', '四', '五'].map((src, index) => said(0, index, src))

    expect(textsBefore(lines, [lines[1]!, lines[2]!, lines[4]!])).toEqual([['一'], [], ['四']])
  })

  it('shows fewer lines for a gap in a scene the batch has already joined', () => {
    const lines = Array.from({ length: 12 }, (_, index) => said(0, index, `台詞${index}`))

    expect(textsBefore(lines, [lines[0]!, lines[11]!])).toEqual([[], ['台詞8', '台詞9', '台詞10']])
  })

  it('shows a repeated line once and leaves out speaker names', () => {
    const lines = [
      said(0, 0, 'はい'),
      said(0, 1, 'リナ', 'Map001.json -> Speaker Name'),
      said(0, 2, 'はい'),
      said(0, 3, '行こう'),
    ]

    expect(textsBefore(lines, [lines[3]!])).toEqual([['はい']])
    expect(textsBefore(lines, [lines[0]!, lines[3]!])).toEqual([[], []])
  })

  it('gives nothing for text outside a scene', () => {
    const lines = [line('Items.json::/1/name', '薬草'), line('Items.json::/2/name', '毒消し')]

    expect(textsBefore(lines, [lines[1]!])).toEqual([[]])
  })
})
