import { useState } from 'react'
import type { OpenedGallery } from '#contract/Galleries'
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

const whatGoes = ({ original, translated, reading }: OpenedGallery) => {
  const pages =
    original.length > 0 && translated.length > 0 ? 'Its original and translated pages' : 'Its pages'

  return reading === null
    ? `${pages} go to the Recycle Bin.`
    : `${pages} go to the Recycle Bin, and your place in it is forgotten.`
}

export function DeleteGalleryDialog({
  gallery,
  onDelete,
  onClose,
}: {
  readonly gallery: OpenedGallery
  /** Answers with what went wrong, if anything did. */
  readonly onDelete: () => Promise<string | undefined>
  readonly onClose: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const confirm = async () => {
    setPending(true)
    setError(await onDelete())
    setPending(false)
  }

  return (
    <AlertDialog open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{gallery.title}”?</AlertDialogTitle>
          <AlertDialogDescription>{whatGoes(gallery)}</AlertDialogDescription>
        </AlertDialogHeader>
        {error === undefined ? null : <p className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? 'Deleting…' : 'Delete gallery'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
