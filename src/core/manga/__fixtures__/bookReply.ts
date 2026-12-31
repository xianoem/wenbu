/** The line numbers a book prompt asks for. */
export const wantedNumbers = (prompt: string) => {
  const ranges = /Translate lines ([\d, -]+)\./.exec(prompt)?.[1] ?? ''

  return ranges.split(', ').flatMap((range) => {
    const [from = 0, to = from] = range.split('-').map(Number)

    return Array.from({ length: to - from + 1 }, (_, index) => from + index)
  })
}

export const linesReply = (prompt: string) =>
  wantedNumbers(prompt)
    .map((number) => `${number} | A | EN ${number}`)
    .join('\n')
