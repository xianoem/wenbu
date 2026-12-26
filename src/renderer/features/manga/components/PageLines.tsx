import {
  CheckCircleIcon,
  CircleIcon,
  CircleNotchIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import type { MangaRun, PageStage, RecentPage } from '#contract/Manga'
import { Trace, TraceDescription, TraceIcon, TraceLine, TraceTitle } from '#ui/trace'

const stageLabels: Record<PageStage, string> = {
  detecting: 'finding text',
  reading: 'reading text',
  translating: 'translating',
  cleaning: 'cleaning',
  lettering: 'lettering',
}

const runningText = (page: RecentPage) => `${page.name} · ${stageLabels[page.stage ?? 'detecting']}`

export const currentStep = (run: MangaRun) => {
  const page = run.recentPages?.find((candidate) => candidate.status === 'running')

  return page === undefined ? (run.activity ?? 'Starting') : runningText(page)
}

function PageLine({ page }: { readonly page: RecentPage }) {
  if (page.status === 'done') {
    const what = page.regions === 0 ? 'no text · copied' : `${page.regions ?? 0} bubbles`

    return (
      <TraceLine>
        <TraceIcon>
          <CheckCircleIcon />
        </TraceIcon>
        <TraceTitle>{page.name}</TraceTitle>
        <TraceDescription>
          {page.seconds === undefined ? what : `${what} · ${page.seconds.toFixed(1)} s`}
        </TraceDescription>
      </TraceLine>
    )
  }

  if (page.status === 'failed') {
    return (
      <TraceLine status="error">
        <TraceIcon>
          <WarningCircleIcon />
        </TraceIcon>
        <TraceTitle>
          {page.name}: {page.message ?? 'failed'}
        </TraceTitle>
      </TraceLine>
    )
  }

  if (page.status === 'running') {
    return (
      <TraceLine status="running" className="text-foreground">
        <TraceIcon>
          <CircleNotchIcon className="animate-spin" />
        </TraceIcon>
        <TraceTitle>{runningText(page)}</TraceTitle>
      </TraceLine>
    )
  }

  return (
    <TraceLine status="pending">
      <TraceIcon>
        <CircleIcon />
      </TraceIcon>
      <TraceTitle>{page.name} · waiting</TraceTitle>
    </TraceLine>
  )
}

export function PageLines({ pages }: { readonly pages: ReadonlyArray<RecentPage> }) {
  return (
    <Trace className="pt-3">
      {pages.map((page) => (
        <PageLine key={`${page.name}-${page.status}`} page={page} />
      ))}
    </Trace>
  )
}
