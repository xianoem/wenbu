import { DateTime, Effect, FileSystem, Option, Path } from 'effect'
import { MangaError, type MangaSettings } from '#contract/Manga'

export interface MangaPage {
  readonly source: string
  readonly output: string
  readonly name: string
  readonly translated: boolean
  /** Its translation where Wenbu 0.8 kept it: in one folder for all chapters. */
  readonly earlier?: string
  /** Its translations in other formats, which go once the new one is saved. */
  readonly replaces?: ReadonlyArray<string>
}

const pageExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp'])

const outputExtension = (extension: string, format: MangaSettings['outputFormat']) => {
  if (format === 'png') {
    return '.png'
  }

  if (format === 'webp') {
    return '.webp'
  }

  if (format === 'jpeg') {
    return '.jpg'
  }

  return extension === '.bmp' ? '.png' : extension
}

const naturally = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

export const editorOutputFolder = 'editor-output'

/** Where a run's translations go: one folder, or the gallery itself when its subfolders each get one. */
const sharedOutput = (outputs: ReadonlyArray<string>, folder: string, fallback: string) => {
  const [only, ...others] = outputs

  if (only === undefined) {
    return fallback
  }

  return others.length === 0 ? only : folder
}

export const isValidFolderName = (name: string) =>
  name.trim() !== '' && !/[\\/:*?"<>|]/.test(name) && name.trim() !== '.' && name.trim() !== '..'

const pageNames = (entries: ReadonlyArray<string>, path: Path.Path, outputFolderName: string) => {
  const skipped = new Set([outputFolderName.toLowerCase(), editorOutputFolder])

  return entries
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => {
      const lower = entry.toLowerCase()
      const folders = lower.split('/').slice(0, -1)

      return pageExtensions.has(path.extname(lower)) && !folders.some((name) => skipped.has(name))
    })
    .toSorted((left, right) => naturally.compare(left, right))
}

export const firstPage = Effect.fnUntraced(function* (folder: string, outputFolderName: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const entries = yield* fs
    .readDirectory(folder, { recursive: true })
    .pipe(Effect.orElseSucceed(() => []))

  return Option.map(Option.fromNullishOr(pageNames(entries, path, outputFolderName)[0]), (name) =>
    path.join(folder, name),
  )
})

export const listPages = Effect.fn('MangaPages.listPages')(function* (
  folder: string,
  settings: Pick<MangaSettings, 'outputFolderName' | 'outputFormat'>,
  { subfolders }: { readonly subfolders: boolean } = { subfolders: true },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const outputFolder = path.join(folder, settings.outputFolderName)

  const info = yield* fs
    .stat(folder)
    .pipe(
      Effect.mapError(
        () => new MangaError({ reason: 'not-found', message: 'The folder could not be found.' }),
      ),
    )

  if (info.type !== 'Directory') {
    return yield* new MangaError({ reason: 'invalid', message: 'Choose a folder, not a file.' })
  }

  const entries = yield* fs
    .readDirectory(folder, { recursive: subfolders })
    .pipe(
      Effect.mapError(
        () => new MangaError({ reason: 'failed', message: 'The folder could not be read.' }),
      ),
    )

  const names = pageNames(entries, path, settings.outputFolderName)

  // Each subfolder is its own gallery, so its translations go beside its own pages.
  const pages: ReadonlyArray<MangaPage> = yield* Effect.forEach(names, (name) =>
    Effect.gen(function* () {
      const extension = path.extname(name).toLowerCase()
      const stem = path.basename(name, path.extname(name))

      const output = path.join(
        folder,
        path.dirname(name),
        settings.outputFolderName,
        `${stem}${outputExtension(extension, settings.outputFormat)}`,
      )

      const earlier = path.join(outputFolder, path.dirname(name), path.basename(output))
      const exists = (file: string) => Effect.orElseSucceed(fs.exists(file), () => false)
      const page = { source: path.join(folder, name), output, name }

      if (yield* exists(output)) {
        return { ...page, translated: true }
      }

      return (yield* exists(earlier))
        ? { ...page, translated: true, earlier }
        : { ...page, translated: false }
    }),
  )

  const outputs = [...new Set(pages.map((page) => path.dirname(page.output)))]

  return { outputFolder: sharedOutput(outputs, folder, outputFolder), pages }
})

/** The pages that have no translation from `moment` or later, and what each new one replaces. */
export const pagesFrom = Effect.fnUntraced(function* (
  pages: ReadonlyArray<MangaPage>,
  moment: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const start = DateTime.toEpochMillis(DateTime.makeUnsafe(moment))
  const outputs = new Set(pages.map((page) => page.output.toLowerCase()))

  const isNew = (page: MangaPage) =>
    fs.stat(page.output).pipe(
      Effect.map(({ mtime }) => Option.exists(mtime, (saved) => saved.getTime() >= start)),
      Effect.orElseSucceed(() => false),
    )

  const replacedBy = ({ output }: MangaPage) =>
    [...pageExtensions]
      .map((extension) => `${output.slice(0, -path.extname(output).length)}${extension}`)
      .filter((file) => !outputs.has(file.toLowerCase()))

  const old = yield* Effect.filter(pages, (page) => Effect.map(isNew(page), (done) => !done))

  return old.map((page): MangaPage => ({ ...page, replaces: replacedBy(page) }))
})
