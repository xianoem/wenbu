import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '#ui/select'
import type { TranslationPace } from '#contract/GameTranslation'
import type { PaceOption } from '../translationPace'

export function PacePicker({
  options,
  pace,
  onChange,
}: {
  readonly options: ReadonlyArray<PaceOption>
  readonly pace: TranslationPace
  readonly onChange: (pace: TranslationPace) => void
}) {
  return (
    <Select
      items={Object.fromEntries(options.map((option) => [option.pace, option.label]))}
      value={pace}
      onValueChange={(next) => {
        if (next !== null) {
          onChange(next)
        }
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label="When to translate"
        className="h-8 rounded-full border-0 bg-muted px-3 text-[13px] data-[size=sm]:rounded-full dark:bg-muted"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false} className="w-auto min-w-60">
        {options.map((option) => (
          <SelectItem key={option.pace} value={option.pace}>
            <span className="flex-1">{option.label}</span>
            <span className="text-muted-foreground">{option.cost}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
