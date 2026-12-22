const unspacedScripts = ['Han', 'Hiragana', 'Katakana', 'Hangul', 'Thai', 'Lao', 'Khmer', 'Myanmar']
  .map((script) => `\\p{Script=${script}}`)
  .join('')

const wordCharacter = `[[\\p{L}\\p{M}\\p{N}]--[${unspacedScripts}]]`

const startsWithWord = new RegExp(`^${wordCharacter}`, 'v')

const endsWithWord = new RegExp(`${wordCharacter}$`, 'v')

/** Replaces a name where it stands alone. Scripts written without spaces have no word edges. */
export const replaceWholeWords = (text: string, from: string, to: string) => {
  const before = startsWithWord.test(from) ? `(?<!${wordCharacter})` : ''
  const after = endsWithWord.test(from) ? `(?!${wordCharacter})` : ''
  const name = from.replaceAll(/[\^$\\.*+?()[\]{}|/]/g, '\\$&')

  return text.replaceAll(new RegExp(`${before}${name}${after}`, 'gv'), () => to)
}
