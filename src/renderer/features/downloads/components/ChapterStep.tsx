import { useAtomSet } from '@effect/atom-react'
import {
  ArrowDownIcon,
  CaretLeftIcon,
  FolderIcon,
  PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react'
import { cn } from 'cn'
import { Exit } from 'effect'
import { useState } from 'react'
import { chapterName, type GalleryPreview, sourceName } from '#contract/Downloads'
import { formErrorOf } from '#lib/forms'
import { Button } from '#ui/button'
import { Input } from '#ui/input'
import { Segmented } from '../../settings/components/Segmented'
import { startDownloadAtom } from '../downloads'
import { type ChapterRow, checkRows } from '../utils/chapterRows'

type Mode = 'whole' | 'chapters'

const tones = [
  { badge: 'bg-tint-violet text-tint-violet-foreground', span: 'bg-tint-violet-foreground/75' },
  { badge: 'bg-tint-teal text-tint-teal-foreground', span: 'bg-tint-teal-foreground/75' },
  { badge: 'bg-tint-amber text-tint-amber-foreground', span: 'bg-tint-amber-foreground/75' },
] as const

const toneOf = (index: number) => tones[index % tones.length] ?? tones[0]

const pagesText = (count: number) => (count === 1 ? '1 page' : `${count} pages`)

const chaptersText = (count: number) => (count === 1 ? '1 chapter' : `${count} chapters`)

const emptyRow = (key: number): ChapterRow => ({ key, from: '', to: '', name: '' })

function PageStrip({
  total,
  spans,
  order,
}: {
  readonly total: number
  readonly spans: ReturnType<typeof checkRows>['spans']
  readonly order: ReadonlyArray<number>
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="relative h-3.5 overflow-hidden rounded-[5px] bg-foreground/7">
        {spans
          .filter(({ chapter }) => chapter.from <= total && chapter.to >= chapter.from)
          .map(({ key, chapter }) => (
            <span
              key={key}
              className={cn('absolute inset-y-0 rounded-[3px]', toneOf(order.indexOf(key)).span)}
              style={{
                left: `${((chapter.from - 1) / total) * 100}%`,
                width: `${((Math.min(chapter.to, total) - chapter.from + 1) / total) * 100}%`,
              }}
            />
          ))}
      </div>
      <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>1</span>
        <span>{Math.ceil(total / 2)}</span>
        <span>{total}</span>
      </div>
    </div>
  )
}

function RowEditor({
  row,
  index,
  issue,
  placeholder,
  onChange,
  onRemove,
}: {
  readonly row: ChapterRow
  readonly index: number
  readonly issue: string | undefined
  readonly placeholder: string
  readonly onChange: (row: ChapterRow) => void
  readonly onRemove: (() => void) | undefined
}) {
  const pageInput = 'h-8 w-16 text-center tabular-nums'

  return (
    <div className="flex flex-col gap-1 px-0.5 py-1">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'flex size-[22px] shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums',
            toneOf(index).badge,
          )}
        >
          {index + 1}
        </span>
        <Input
          value={row.name}
          placeholder={placeholder}
          aria-label={`Chapter ${index + 1} name`}
          spellCheck={false}
          className="h-8 flex-1"
          onChange={(event) => onChange({ ...row, name: event.target.value })}
        />
        <span className="text-xs text-muted-foreground">pages</span>
        <Input
          value={row.from}
          inputMode="numeric"
          placeholder="From"
          aria-label={`Chapter ${index + 1} first page`}
          aria-invalid={issue !== undefined}
          className={pageInput}
          onChange={(event) => onChange({ ...row, from: event.target.value })}
        />
        <span className="text-xs text-muted-foreground">–</span>
        <Input
          value={row.to}
          inputMode="numeric"
          placeholder="To"
          aria-label={`Chapter ${index + 1} last page`}
          aria-invalid={issue !== undefined}
          className={pageInput}
          onChange={(event) => onChange({ ...row, to: event.target.value })}
        />
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`Remove chapter ${index + 1}`}
          disabled={onRemove === undefined}
          className="text-muted-foreground"
          onClick={onRemove}
        >
          <TrashIcon />
        </Button>
      </div>
      {issue === undefined ? null : (
        <span className="pl-[30px] text-[11.5px] text-destructive" role="alert">
          {issue}
        </span>
      )}
    </div>
  )
}

const downloadLabel = (mode: Mode, total: number, chapters: number, pages: number) => {
  if (mode === 'whole') {
    return `Download ${pagesText(total)}`
  }

  if (chapters === 0) {
    return 'Download'
  }

  return `Download ${chaptersText(chapters)} · ${pagesText(pages)}`
}

/** The second step of a download: the gallery is known, no page of it is shown. */
export function ChapterStep({
  url,
  preview,
  onBack,
  onStarted,
}: {
  readonly url: string
  readonly preview: GalleryPreview
  readonly onBack: () => void
  readonly onStarted: () => void
}) {
  const start = useAtomSet(startDownloadAtom, { mode: 'promiseExit' })
  const [mode, setMode] = useState<Mode>('chapters')
  const [rows, setRows] = useState<ReadonlyArray<ChapterRow>>([emptyRow(1)])
  const [nextKey, setNextKey] = useState(2)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const check = checkRows(rows, preview.pages)
  const order = rows.map((row) => row.key)

  const placeholderFor = (key: number) => {
    const span = check.spans.find((candidate) => candidate.key === key)

    return span === undefined
      ? 'Name (optional)'
      : chapterName({ from: span.chapter.from, to: span.chapter.to })
  }

  const canStart = !busy && (mode === 'whole' || check.ready)

  const change = (next: ChapterRow) => {
    setError(undefined)
    setRows((current) => current.map((row) => (row.key === next.key ? next : row)))
  }

  const add = () => {
    setRows((current) => [...current, emptyRow(nextKey)])
    setNextKey((key) => key + 1)
  }

  const remove = (key: number) => {
    setError(undefined)
    setRows((current) => current.filter((row) => row.key !== key))
  }

  const submit = async () => {
    if (!canStart) {
      return
    }

    setBusy(true)
    setError(undefined)

    const exit = await start({
      payload: mode === 'whole' ? { url } : { url, chapters: check.chapters },
    })

    setBusy(false)

    if (Exit.isSuccess(exit)) {
      onStarted()

      return
    }

    setError(formErrorOf(exit)?.message)
  }

  return (
    <>
      <div className="flex items-center gap-2.5 px-0.5">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to the link"
          className="rounded-full bg-foreground/6"
          onClick={onBack}
        >
          <CaretLeftIcon />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium" title={preview.title}>
            {preview.title}
          </span>
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="inline-flex h-5 items-center gap-1.5 rounded-full bg-foreground/7 px-2">
              <span className="size-1.5 rounded-full bg-success" />
              {sourceName(preview.source)}
            </span>
            <span className="tabular-nums">{pagesText(preview.pages)}</span>
          </span>
        </div>
        <Segmented
          label="What to download"
          value={mode}
          options={[
            ['whole', 'Whole'],
            ['chapters', 'Chapters'],
          ]}
          onChange={(next) => {
            setError(undefined)
            setMode(next)
          }}
        />
      </div>

      {mode === 'chapters' ? (
        <div className="flex flex-col gap-2 rounded-[18px] bg-foreground/4 p-3 shadow-card">
          <PageStrip total={preview.pages} spans={check.spans} order={order} />
          <div className="flex flex-col">
            {rows.map((row, index) => (
              <RowEditor
                key={row.key}
                row={row}
                index={index}
                issue={check.issues.get(row.key)}
                placeholder={placeholderFor(row.key)}
                onChange={change}
                onRemove={rows.length > 1 ? () => remove(row.key) : undefined}
              />
            ))}
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="self-start rounded-full text-muted-foreground"
            onClick={add}
          >
            <PlusIcon />
            Add chapter
          </Button>
        </div>
      ) : (
        <p className="rounded-[18px] bg-foreground/4 px-4 py-3 text-xs text-muted-foreground shadow-card">
          Wenbu saves all {pagesText(preview.pages)} into one gallery folder.
        </p>
      )}

      {mode === 'chapters' ? (
        <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
          <FolderIcon className="shrink-0" />
          <span className="truncate">
            Each chapter is saved as its own folder inside{' '}
            <span className="font-mono text-foreground">{preview.title}</span>
          </span>
        </div>
      ) : null}

      {error === undefined ? null : (
        <p className="px-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="outline" className="rounded-full" onClick={onBack}>
          Cancel
        </Button>
        <Button className="rounded-full" disabled={!canStart} onClick={() => void submit()}>
          <ArrowDownIcon />
          {downloadLabel(mode, preview.pages, check.chapters.length, check.pages)}
        </Button>
      </div>
    </>
  )
}
