import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { ReactNode } from 'react'
import { languageName, type MangaRuntimeState } from '#contract/Manga'
import { screenAtom, settingsPageAtom } from '#lib/navigation'
import { Button } from '#ui/button'
import { useLlmSettings } from '../../settings/llm'
import { mangaSettingsAtom } from '../manga'

function Line({
  action,
  onAction,
  children,
}: {
  readonly action: string
  readonly onAction: () => void
  readonly children: ReactNode
}) {
  return (
    <p className="mt-1 text-[12.5px] text-muted-foreground">
      {children}{' '}
      <Button variant="link" className="h-auto p-0 text-[12.5px]" onClick={onAction}>
        {action}
      </Button>
    </p>
  )
}

export function SetupLine({ runtime }: { readonly runtime: MangaRuntimeState | undefined }) {
  const settings = useAtomValue(mangaSettingsAtom)
  const llm = useLlmSettings()
  const openScreen = useAtomSet(screenAtom)
  const openSettings = useAtomSet(settingsPageAtom)

  if (runtime?.status === 'not-installed') {
    return (
      <Line action="Install it from Plugins" onAction={() => openScreen('plugins')}>
        Needs a manga engine.
      </Line>
    )
  }

  const saved = AsyncResult.isSuccess(settings) ? settings.value : undefined
  const presets = AsyncResult.isSuccess(llm) ? llm.value.presets : undefined
  const preset = presets?.find((candidate) => candidate.id === saved?.presetId)

  const openMangaSettings = () => {
    openSettings('manga')
    openScreen('settings')
  }

  if (saved !== undefined && presets !== undefined && preset === undefined) {
    return (
      <Line action="Choose one in settings" onAction={openMangaSettings}>
        No preset chosen.
      </Line>
    )
  }

  const parts = [
    runtime?.status === 'failed' ? 'The manga worker stopped' : undefined,
    preset?.name,
    saved === undefined ? undefined : languageName(saved.targetLanguage),
    runtime?.device === 'cuda' ? 'GPU' : undefined,
  ].filter((part) => part !== undefined)

  return (
    <Line action="Settings" onAction={openMangaSettings}>
      {parts.join(' · ')}
    </Line>
  )
}
