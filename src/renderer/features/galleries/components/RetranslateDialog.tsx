import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { OpenedGallery } from '#contract/Galleries'
import { languageName } from '#contract/Manga'
import { formErrorOf } from '#lib/forms'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '#ui/alert-dialog'
import { mangaSettingsAtom, retranslateMangaFolderAtom } from '../../manga/manga'
import { useLlmSettings } from '../../settings/llm'

const pagesText = (count: number) =>
  count === 1 ? 'Its page is translated' : `All ${count} pages are translated`

export function RetranslateDialog({
  gallery,
  onClose,
}: {
  readonly gallery: OpenedGallery
  readonly onClose: () => void
}) {
  const settings = useAtomValue(mangaSettingsAtom)
  const llm = useLlmSettings()
  const retranslate = useAtomSet(retranslateMangaFolderAtom, { mode: 'promiseExit' })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const saved = AsyncResult.isSuccess(settings) ? settings.value : undefined
  const presets = AsyncResult.isSuccess(llm) ? llm.value.presets : []
  const preset = presets.find((candidate) => candidate.id === saved?.presetId)
  const into = saved === undefined ? '' : ` into ${languageName(saved.targetLanguage)}`
  const model = preset === undefined ? '' : ` with ${preset.name}`

  const confirm = async () => {
    setPending(true)

    const exit = await retranslate({ payload: { folder: gallery.folder } })

    setPending(false)

    if (Exit.isSuccess(exit)) {
      onClose()

      return
    }

    setError(formErrorOf(exit)?.message)
  }

  return (
    <AlertDialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Retranslate “{gallery.title}”?</AlertDialogTitle>
          <AlertDialogDescription>
            {pagesText(gallery.original.length)}
            {into} again{model}, which costs about as much as the first time. Each page keeps its
            current translation until the new one is ready.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error === undefined ? null : <p className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={pending} onClick={() => void confirm()}>
            Retranslate
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
