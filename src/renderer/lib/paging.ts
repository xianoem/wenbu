/** Falls back to the last page when the list has shrunk below `page`. */
export const pageOf = <A>(items: ReadonlyArray<A>, page: number, size: number) => {
  const last = Math.max(0, Math.ceil(items.length / size) - 1)
  const current = Math.min(page, last)
  const start = current * size

  return { current, last, start, shown: items.slice(start, start + size) }
}
