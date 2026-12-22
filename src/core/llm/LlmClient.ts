import * as AnthropicClient from '@effect/ai-anthropic/AnthropicClient'
import * as AnthropicLanguageModel from '@effect/ai-anthropic/AnthropicLanguageModel'
import * as OpenAiClient from '@effect/ai-openai-compat/OpenAiClient'
import * as OpenAiLanguageModel from '@effect/ai-openai-compat/OpenAiLanguageModel'
import { Clock, Context, DateTime, type Duration, Effect, Layer, Schema } from 'effect'
import { LanguageModel, type Prompt } from 'effect/ai'
import { HttpClient } from 'effect/http'
import {
  defaultReasoning,
  type LlmModel,
  type LlmSettingsError,
  type ModelPrice,
  reasoningChoices,
  type UsageFeature,
} from '#contract/Llm'
import { LlmStore, type PresetRuntime } from './LlmStore'
import { peakEndsAt, priceAt } from './PeakPricing'
import { apiRoot, batchPriceShares } from './Providers'
import { type UsageRecord, UsageLog } from './UsageLog'

export interface UsagePurpose {
  readonly feature: UsageFeature
  readonly gameId?: string | undefined
}

export interface CompletionRequest extends UsagePurpose {
  readonly presetId: string
  readonly system?: string
  readonly history?: ReadonlyArray<{ readonly role: 'user' | 'assistant'; readonly text: string }>
  readonly prompt: string
  /** Sent with the prompt; only for models whose description says they read images. */
  readonly images?: ReadonlyArray<{ readonly mediaType: string; readonly data: Uint8Array }>
  readonly timeout?: Duration.Input
}

export interface Completion {
  readonly text: string
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number }
  readonly costUsd: number | undefined
  /** The reply hit the output limit, so its end is missing. */
  readonly truncated?: boolean
}

export interface PresetDescription {
  readonly presetName: string
  readonly modelName: string
  readonly maxOutputTokens?: number
  readonly contextWindow?: number
  /** What the model costs right now, so with DeepSeek's peak hours counted in. */
  readonly price?: ModelPrice
  /** Set while the provider charges its peak price. */
  readonly offPeak?: { readonly startsAt: DateTime.Utc; readonly price: ModelPrice }
  /** The part of the price that is left when requests are sent as a batch. */
  readonly batchPriceShare?: number
  /** The model reasons before it answers, and the preset could turn that off. */
  readonly thinking?: boolean
  readonly images?: boolean
}

export interface PresetModel {
  readonly modelName: string
  readonly layer: Layer.Layer<LanguageModel.LanguageModel>
  readonly spend: (
    usage: Completion['usage'],
    cachedTokens: number,
  ) => Effect.Effect<number | undefined>
}

export class LlmClientError extends Schema.TaggedError<LlmClientError>()('LlmClientError', {
  message: Schema.String,
  retryable: Schema.optional(Schema.Boolean),
}) {}

const anthropicEfforts = ['low', 'medium', 'high'] as const

type AnthropicEffort = (typeof anthropicEfforts)[number]

const isAnthropicEffort = (value: string): value is AnthropicEffort =>
  anthropicEfforts.some((effort) => effort === value)

const thinkingBudget = (model: LlmModel | undefined, maxOutputTokens: number) => {
  const budget = model?.reasoning?.budget
  const half = Math.floor(maxOutputTokens / 2)

  return Math.min(Math.max(budget?.min ?? 1024, half), budget?.max ?? Number.POSITIVE_INFINITY)
}

// Claude models that think without a budget reject temperature and top P. The others take one of the two.
const anthropicSampling = ({ preset, model }: PresetRuntime) => {
  if (model === undefined || !thinksWithBudget(model)) {
    return {}
  }

  return preset.temperature === 1 && preset.topP < 1
    ? { top_p: preset.topP }
    : { temperature: Math.min(preset.temperature, 1) }
}

const thinksWithBudget = ({ reasoning }: LlmModel) =>
  reasoning === undefined || reasoning.budget !== undefined

const canStopThinking = (model: LlmModel) =>
  model.reasoning?.toggle === true || thinksWithBudget(model)

const anthropicConfig = (runtime: PresetRuntime) => {
  const { preset, model } = runtime
  const base = { max_tokens: preset.maxOutputTokens }

  if (preset.reasoning === 'thinking') {
    if (model?.reasoning?.budget === undefined) {
      return base
    }

    return {
      ...base,
      thinking: {
        type: 'enabled' as const,
        budget_tokens: thinkingBudget(model, preset.maxOutputTokens),
      },
    }
  }

  if (preset.reasoning === 'off') {
    return model !== undefined && canStopThinking(model)
      ? { ...base, ...anthropicSampling(runtime), thinking: { type: 'disabled' as const } }
      : base
  }

  if (preset.reasoning === 'default') {
    return { ...base, ...anthropicSampling(runtime) }
  }

  const effort = isAnthropicEffort(preset.reasoning) ? preset.reasoning : 'high'

  return { ...base, output_config: { effort } }
}

const reasoningEffort = (reasoning: string) => {
  if (reasoning === 'default') {
    return {}
  }

  if (reasoning === 'off') {
    return { reasoning_effort: 'none' }
  }

  if (reasoning === 'thinking') {
    return { reasoning_effort: 'medium' }
  }

  return { reasoning_effort: reasoning }
}

// OpenAI's own reasoning models reject max_tokens, temperature and top P.
const openAiLimits = ({ preset, connection, model }: PresetRuntime) =>
  connection.provider === 'openai' && model?.reasoning !== undefined
    ? { max_completion_tokens: preset.maxOutputTokens }
    : {
        temperature: preset.temperature,
        top_p: preset.topP,
        max_output_tokens: preset.maxOutputTokens,
      }

export const languageModelFor = (runtime: PresetRuntime) => {
  const { preset, connection, apiKey } = runtime

  if (connection.provider === 'anthropic') {
    return AnthropicLanguageModel.layer({
      model: preset.modelId,
      config: anthropicConfig(runtime),
    }).pipe(Layer.provide(AnthropicClient.layer({ apiKey })))
  }

  return OpenAiLanguageModel.layer({
    model: preset.modelId,
    config: { ...openAiLimits(runtime), ...reasoningEffort(preset.reasoning) },
  }).pipe(
    Layer.provide(
      OpenAiClient.layer({ apiKey, apiUrl: apiRoot(connection.provider, connection.apiUrl) }),
    ),
  )
}

const toPrompt = (request: CompletionRequest): Prompt.RawInput => [
  ...(request.system === undefined ? [] : [{ role: 'system' as const, content: request.system }]),
  ...(request.history ?? []).map((message) => ({ role: message.role, content: message.text })),
  {
    role: 'user' as const,
    content:
      request.images === undefined || request.images.length === 0
        ? request.prompt
        : [
            { type: 'text' as const, text: request.prompt },
            ...request.images.map((image) => ({
              type: 'file' as const,
              mediaType: image.mediaType,
              data: image.data,
            })),
          ],
  },
]

const thinksByDefault = ({ connection }: PresetRuntime) => connection.provider === 'deepseek'

const thinksNeedlessly = (runtime: PresetRuntime) => {
  const { preset, model } = runtime

  if (model === undefined || !reasoningChoices(model).includes('off')) {
    return false
  }

  return preset.reasoning === defaultReasoning
    ? thinksByDefault(runtime)
    : preset.reasoning !== 'off'
}

const costOf = (
  price: ModelPrice | undefined,
  usage: Completion['usage'],
  cachedTokens: number,
) => {
  if (price === undefined) {
    return undefined
  }

  const cacheRate = price.cacheRead ?? price.input
  const uncachedTokens = usage.inputTokens - cachedTokens

  return (
    (uncachedTokens * price.input + cachedTokens * cacheRate + usage.outputTokens * price.output) /
    1_000_000
  )
}

export const makeSpend = (
  record: ((usage: UsageRecord) => Effect.Effect<void>) | undefined,
  priceShare = 1,
) =>
  Effect.fnUntraced(function* (
    runtime: PresetRuntime,
    purpose: UsagePurpose,
    usage: Completion['usage'],
    cachedTokens: number,
  ) {
    const listed = runtime.model?.price
    const now = yield* DateTime.now

    const price =
      listed === undefined ? undefined : priceAt(runtime.connection.provider, listed, now)

    const full = costOf(price, usage, cachedTokens)
    const costUsd = full === undefined ? undefined : full * priceShare

    if (record !== undefined) {
      yield* record({
        feature: purpose.feature,
        gameId: purpose.gameId,
        presetId: runtime.preset.id,
        presetName: runtime.preset.name,
        modelId: runtime.preset.modelId,
        inputTokens: usage.inputTokens,
        cachedTokens,
        outputTokens: usage.outputTokens,
        costUsd,
      })
    }

    return costUsd
  })

/** Sends one request through the given HTTP client and reads what the model answered. */
export const generate = (
  runtime: PresetRuntime,
  request: CompletionRequest,
  http: HttpClient.HttpClient,
) =>
  LanguageModel.generateText({ prompt: toPrompt(request) }).pipe(
    Effect.provide(languageModelFor(runtime)),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.map((response) => ({
      text: response.text.trim(),
      usage: {
        inputTokens: response.usage.inputTokens.total ?? 0,
        outputTokens: response.usage.outputTokens.total ?? 0,
      },
      cachedTokens: response.usage.inputTokens.cacheRead ?? 0,
      truncated: response.finishReason === 'length',
    })),
    Effect.mapError(
      (error) => new LlmClientError({ message: error.message, retryable: error.isRetryable }),
    ),
  )

export const emptyReply = (runtime: PresetRuntime) =>
  new LlmClientError({
    message: `${runtime.model?.name ?? runtime.preset.modelId} returned no text. If it is a reasoning model, lower the reasoning level or raise the output limit.`,
  })

export class LlmClient extends Context.Service<
  LlmClient,
  {
    readonly complete: (
      request: CompletionRequest,
    ) => Effect.Effect<Completion, LlmClientError | LlmSettingsError>
    readonly describe: (presetId: string) => Effect.Effect<PresetDescription, LlmSettingsError>
    readonly model: (
      presetId: string,
      purpose: UsagePurpose,
    ) => Effect.Effect<PresetModel, LlmSettingsError>
  }
>()('wenbu/core/llm/LlmClient') {
  static readonly make = Effect.fn('LlmClient.make')(function* (options: {
    readonly presetRuntime: (presetId: string) => Effect.Effect<PresetRuntime, LlmSettingsError>
    readonly markVerified?: (connectionId: string) => Effect.Effect<void>
    readonly record?: (usage: UsageRecord) => Effect.Effect<void>
  }) {
    const http = yield* HttpClient.HttpClient

    const spend = makeSpend(options.record)

    const complete = Effect.fn('LlmClient.complete')(function* (request: CompletionRequest) {
      const runtime = yield* options.presetRuntime(request.presetId)
      const modelName = runtime.model?.name ?? runtime.preset.modelId
      const timeout = request.timeout ?? '2 minutes'
      const startedAt = yield* Clock.currentTimeMillis

      const requestFields = {
        provider: runtime.connection.provider,
        model: runtime.preset.modelId,
      }

      const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - startedAt)

      const { text, usage, cachedTokens, truncated } = yield* generate(runtime, request, http).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(new LlmClientError({ message: `${modelName} didn't answer in time.` })),
        }),
        Effect.tapError((error) =>
          Effect.flatMap(elapsed, (ms) =>
            Effect.logWarning('LLM request failed').pipe(
              Effect.annotateLogs({ ...requestFields, ms, error: error.message.slice(0, 300) }),
            ),
          ),
        ),
      )

      const costUsd = yield* spend(runtime, request, usage, cachedTokens)

      if (text === '') {
        return yield* emptyReply(runtime)
      }

      yield* Effect.logDebug('LLM request finished').pipe(
        Effect.annotateLogs({ ...requestFields, ms: yield* elapsed, ...usage }),
      )

      if (options.markVerified !== undefined) {
        yield* options.markVerified(runtime.connection.id)
      }

      return { text, usage, truncated, costUsd }
    })

    const describe = Effect.fn('LlmClient.describe')(function* (presetId: string) {
      const runtime = yield* options.presetRuntime(presetId)

      const { model, connection } = runtime
      const now = yield* DateTime.now
      const price = model?.price
      const peakEnd = peakEndsAt(connection.provider, now)
      const batchPriceShare = batchPriceShares[connection.provider]

      return {
        presetName: runtime.preset.name,
        modelName: model?.name ?? runtime.preset.modelId,
        maxOutputTokens: runtime.preset.maxOutputTokens,
        ...(model === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(price === undefined ? {} : { price: priceAt(connection.provider, price, now) }),
        ...(price === undefined || peakEnd === undefined
          ? {}
          : { offPeak: { startsAt: peakEnd, price } }),
        ...(batchPriceShare === undefined ? {} : { batchPriceShare }),
        thinking: thinksNeedlessly(runtime),
        images: model?.inputModalities.includes('image') ?? false,
      } satisfies PresetDescription
    })

    const model = Effect.fn('LlmClient.model')(function* (presetId: string, purpose: UsagePurpose) {
      const runtime = yield* options.presetRuntime(presetId)

      return {
        modelName: runtime.model?.name ?? runtime.preset.modelId,
        layer: languageModelFor(runtime).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        ),
        spend: (usage, cachedTokens) => spend(runtime, purpose, usage, cachedTokens),
      } satisfies PresetModel
    })

    return LlmClient.of({ complete, describe, model })
  })

  static readonly layer = Layer.effect(
    LlmClient,
    Effect.gen(function* () {
      const store = yield* LlmStore
      const usage = yield* UsageLog

      return yield* LlmClient.make({
        presetRuntime: store.presetRuntime,
        markVerified: store.markVerified,
        record: usage.record,
      })
    }),
  )
}
