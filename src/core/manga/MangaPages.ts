import { Effect, FileSystem, Path } from 'effect'
import { MangaError, type MangaSettings } from '#contract/Manga'

export interface MangaPage {
  readonly source: string
  readonly output: string
  readonly name: string
  readonly translated: boolean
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

export const listPages = Effect.fn('MangaPages.listPages')(function* (
  folder: string,
  settings: Pick<MangaSettings, 'outputFolderName' | 'outputFormat'>,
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
    .readDirectory(folder, { recursive: true })
    .pipe(
      Effect.mapError(
        () => new MangaError({ reason: 'failed', message: 'The folder could not be read.' }),
      ),
    )

  const skipped = new Set([settings.outputFolderName.toLowerCase(), editorOutputFolder])

  const names = entries
    .map((entry) => entry.replaceAll('\\', '/'))
    .filter((entry) => {
      const lower = entry.toLowerCase()
      const folders = lower.split('/').slice(0, -1)

      return pageExtensions.has(path.extname(lower)) && !folders.some((name) => skipped.has(name))
    })
    .toSorted((left, right) => naturally.compare(left, right))

  // Each subfolder is its own gallery, so its translations go beside its own pages.
  const pages = yield* Effect.forEach(names, (name) =>
    Effect.gen(function* () {
      const extension = path.extname(name).toLowerCase()
      const stem = path.basename(name, path.extname(name))

      const output = path.join(
        folder,
        path.dirname(name),
        settings.outputFolderName,
        `${stem}${outputExtension(extension, settings.outputFormat)}`,
      )

      const translated = yield* Effect.orElseSucceed(fs.exists(output), () => false)

      return { source: path.join(folder, name), output, name, translated } satisfies MangaPage
    }),
  )

  const outputs = [...new Set(pages.map((page) => path.dirname(page.output)))]

  return { outputFolder: sharedOutput(outputs, folder, outputFolder), pages }
})
