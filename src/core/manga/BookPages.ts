import type { PageText } from './BookTranslator'

interface GatheredBook {
  readonly unread: Set<number>
  texts: ReadonlyArray<PageText>
}

/** Holds the texts of each book back until every page of it is read. `bookOf` names each page's book. */
export const gatherBooks = (bookOf: ReadonlyArray<string>) => {
  const books = new Map<string, GatheredBook>()

  for (const [page, name] of bookOf.entries()) {
    const book = books.get(name) ?? { unread: new Set(), texts: [] }

    book.unread.add(page)
    books.set(name, book)
  }

  const take = (book: GatheredBook) => {
    const texts = book.texts.toSorted((left, right) => left.page - right.page)

    book.texts = []

    return texts
  }

  /** The page needs no translation, or its text is in. Gives the book when that was its last page. */
  const settle = (page: number): ReadonlyArray<PageText> => {
    const book = books.get(bookOf[page] ?? '')

    if (book === undefined || !book.unread.delete(page) || book.unread.size > 0) {
      return []
    }

    return take(book)
  }

  const read = (text: PageText) => {
    const book = books.get(bookOf[text.page] ?? '')

    if (book !== undefined) {
      book.texts = [...book.texts, text]
    }

    return settle(text.page)
  }

  const rest = () => [...books.values()].map(take).filter((texts) => texts.length > 0)

  return { read, settle, rest }
}
