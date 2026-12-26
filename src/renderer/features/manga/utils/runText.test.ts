import { describe, expect, it } from '@effect/vitest'
import { failedPages, isInside, retryLabel } from './runText'

const offline = {
  page: '143.jpg',
  message:
    'TransportError: A network error occurred. (POST https://api.deepseek.com/chat/completions)',
}

describe('runText', () => {
  it('says plainly why pages failed', () => {
    expect(failedPages(1, [offline])).toBe('1 page failed: no connection')

    expect(failedPages(2, [{ page: '1.jpg', message: 'The page could not be read.' }])).toBe(
      '2 pages failed: The page could not be read.',
    )

    expect(failedPages(2, [])).toBe('2 pages failed')
  })

  it('knows which folders Galleries can open', () => {
    const roots = ['D:\\Manga', 'E:\\']

    expect(isInside('d:\\manga\\Paper Cranes', roots)).toBe(true)
    expect(isInside('E:\\Paper Cranes', roots)).toBe(true)
    expect(isInside('D:\\Manga old\\Paper Cranes', roots)).toBe(false)
    expect(isInside('D:\\Manga', [])).toBe(false)
  })

  it('names what a retry does', () => {
    expect(retryLabel('partial', 1)).toBe('Retry page')
    expect(retryLabel('partial', 3)).toBe('Retry 3 pages')
    expect(retryLabel('failed', 0)).toBe('Retry')
    expect(retryLabel('cancelled', 0)).toBe('Continue')
    expect(retryLabel('translated', 0)).toBeUndefined()
  })
})
