import type { TranslationSettings } from '#contract/GameTranslation'
import type { ModelPrice } from '#contract/Llm'
import type { TranslationItem } from '../rpgmaker/TextEntries'
import { batchesOf, batchPrompt, systemPrompt } from './Batches'

// Both rates and the output ratio were measured on billed translations of whole games.
const cjkRate = 0.663

const otherRate = 0.355

const outputRatio = 1.35

export const billedTokens = (text: string) => {
  const cjk = text.match(/[\u2e80-\uffef]/g)?.length ?? 0

  return Math.ceil(cjk * cjkRate + (text.length - cjk) * otherRate)
}

const outputSpread = 1.5

const retryShare = 0.1

export const costOf = (price: ModelPrice, inputTokens: number, outputTokens: number) =>
  (inputTokens * price.input + outputTokens * price.output) / 1_000_000

export type PromptOf = (batch: ReadonlyArray<TranslationItem>) => string

export const batchTokens = (
  settings: TranslationSettings,
  batch: ReadonlyArray<TranslationItem>,
  promptOf: PromptOf = (items) => batchPrompt(settings, items),
) => {
  const text = batch.reduce((total, item) => total + billedTokens(item.src), 0)

  return {
    input: billedTokens(systemPrompt) + billedTokens(promptOf(batch)),
    output: Math.ceil(text * outputRatio),
  }
}

export const estimateCost = (
  settings: TranslationSettings,
  items: ReadonlyArray<TranslationItem>,
  price: ModelPrice | undefined,
  promptOf?: PromptOf,
) => {
  const batches = batchesOf(items, settings.chunkTokens)
  let inputTokens = 0
  let textTokens = 0

  for (const batch of batches) {
    const tokens = batchTokens(settings, batch, promptOf)

    inputTokens += tokens.input
    textTokens += batch.reduce((total, item) => total + billedTokens(item.src), 0)
  }

  const outputTokens = Math.ceil(textTokens * outputRatio)

  return {
    lines: items.reduce((total, item) => total + item.entryIds.length, 0),
    batches: batches.length,
    inputTokens,
    outputTokens,
    ...(price === undefined
      ? {}
      : {
          costUsd: {
            low: costOf(price, inputTokens, outputTokens),
            high:
              (1 + retryShare) * costOf(price, inputTokens, Math.ceil(outputTokens * outputSpread)),
          },
        }),
  }
}
