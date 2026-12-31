import { describe, expect, it } from '@effect/vitest'
import { gatherBooks } from './BookPages'

const text = (page: number) => ({ page, texts: [`text ${page}`], panels: [0], unsure: [] })

describe('gatherBooks', () => {
  it('hands a book over in page order once its last page is read', () => {
    const books = gatherBooks(['a', 'a', 'a', 'b'])

    expect(books.read(text(2))).toEqual([])
    expect(books.settle(1)).toEqual([])
    expect(books.read(text(0))).toEqual([text(0), text(2)])
    expect(books.read(text(3))).toEqual([text(3)])
  })

  it('hands a book over only once', () => {
    const books = gatherBooks(['a'])

    expect(books.read(text(0))).toEqual([text(0)])
    expect(books.settle(0)).toEqual([])
    expect(books.rest()).toEqual([])
  })

  it('gives the books that never got all their pages', () => {
    const books = gatherBooks(['a', 'a', 'b'])

    books.read(text(0))

    expect(books.rest()).toEqual([[text(0)]])
    expect(books.settle(1)).toEqual([])
  })
})
