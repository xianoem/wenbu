import { Effect, FileSystem, Path } from 'effect'
import { detailsFile } from '../downloads/GalleryFiles'
import { isPageFile } from './GalleryIndex'
import { editorOutputFolder } from './GalleryTree'

const windowsFiles = new Set(['thumbs.db', 'desktop.ini'])

/**
 * What goes when a gallery is deleted: its whole folder when nothing else is in there, or else only
 * its pages, its details and what Wenbu made for it.
 */
export const ownFiles = Effect.fnUntraced(function* (
  gallery: string,
  { translationFolder, isRoot }: { readonly translationFolder: string; readonly isRoot: boolean },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const made = new Set([translationFolder.toLowerCase(), editorOutputFolder])

  const entriesOf = Effect.fnUntraced(function* (folder: string) {
    const names = yield* fs.readDirectory(folder)

    return yield* Effect.forEach(
      names,
      (name) =>
        Effect.map(fs.stat(path.join(folder, name)), ({ type }) => ({
          file: path.join(folder, name),
          name: name.toLowerCase(),
          isFolder: type === 'Directory',
        })),
      { concurrency: 8 },
    )
  })

  /** Chapter folders may keep translations from Wenbu 0.8 in here. */
  const madeFiles = Effect.fnUntraced(function* (folder: string) {
    const entries = yield* entriesOf(folder)
    const pages = entries.filter((entry) => !entry.isFolder && isPageFile(path, entry.name))

    const isWhole = entries.every(
      (entry) => pages.includes(entry) || (!entry.isFolder && windowsFiles.has(entry.name)),
    )

    return { isWhole, files: isWhole ? [folder] : pages.map((entry) => entry.file) }
  })

  const parts = yield* Effect.forEach(yield* entriesOf(gallery), ({ file, name, isFolder }) => {
    if (isFolder) {
      return made.has(name) ? madeFiles(file) : Effect.succeed({ isWhole: false, files: [] })
    }

    if (windowsFiles.has(name)) {
      return Effect.succeed({ isWhole: true, files: [] })
    }

    const isOwn = name === detailsFile || isPageFile(path, name)

    return Effect.succeed({ isWhole: isOwn, files: isOwn ? [file] : [] })
  })

  return !isRoot && parts.every((part) => part.isWhole)
    ? [gallery]
    : parts.flatMap((part) => part.files)
})
