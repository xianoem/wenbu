import { Context, Effect, Layer, Option, Predicate, Ref, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { LlmProvider, LlmSettingsError } from '#contract/Llm'
import {
  type Completion,
  type CompletionRequest,
  emptyReply,
  generate,
  LlmClientError,
  makeSpend,
  type UsagePurpose,
} from './LlmClient'
import { LlmStore, type PresetRuntime } from './LlmStore'
import { batchPriceShares } from './Providers'
import { type UsageRecord, UsageLog } from './UsageLog'

export interface BatchState {
  readonly ended: boolean
  readonly done: number
  readonly total: number
}

/** The answer to the request at `index`; without a completion, `error` says why. */
export interface BatchReply {
  readonly index: number
  readonly completion?: Completion
  readonly error?: string
}

interface Answer {
  readonly text: string
  readonly usage: Completion['usage']
  readonly cachedTokens: number
  readonly truncated: boolean
}

interface RawReply {
  readonly id: string
  readonly answer?: Answer
  readonly error?: string
}

/** Where a preset's requests go, and the headers that sign them in. */
interface Endpoint {
  readonly url: string
  readonly headers: Record<string, string>
}

interface BatchApi {
  readonly submit: (
    http: HttpClient.HttpClient,
    endpoint: Endpoint,
    requests: ReadonlyArray<{ readonly id: string; readonly body: unknown }>,
  ) => Effect.Effect<string, LlmClientError>
  readonly check: (
    http: HttpClient.HttpClient,
    endpoint: Endpoint,
    batchId: string,
  ) => Effect.Effect<BatchState, LlmClientError>
  readonly replies: (
    http: HttpClient.HttpClient,
    endpoint: Endpoint,
    batchId: string,
  ) => Effect.Effect<ReadonlyArray<RawReply>, LlmClientError>
  readonly cancel: (
    http: HttpClient.HttpClient,
    endpoint: Endpoint,
    batchId: string,
  ) => Effect.Effect<void, LlmClientError>
}

const signInHeaders = new Set(['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta'])

const ErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })

const decodeErrorText = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))

const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody)

const JsonBody = Schema.fromJsonString(Schema.Unknown)

const encodeJson = Schema.encodeEffect(JsonBody)

const unreadableReply = 'The provider sent an unreadable answer.'

const unreadable = () => new LlmClientError({ message: unreadableReply })

const send = Effect.fnUntraced(function* (
  http: HttpClient.HttpClient,
  endpoint: Endpoint,
  request: HttpClientRequest.HttpClientRequest,
) {
  const response = yield* http
    .execute(HttpClientRequest.setHeaders(request, endpoint.headers))
    .pipe(
      Effect.mapError((error) => new LlmClientError({ message: error.message, retryable: true })),
    )

  const text = yield* response.text.pipe(
    Effect.mapError((error) => new LlmClientError({ message: error.message, retryable: true })),
  )

  if (response.status >= 400) {
    const message = Option.match(decodeErrorText(text), {
      onNone: () => `The provider answered with status ${response.status}.`,
      onSome: (body) => body.error.message,
    })

    return yield* new LlmClientError({
      message,
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    })
  }

  return text
})

const jsonLines = (text: string) => text.split('\n').filter((line) => line.trim() !== '')

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const idOf = (text: string) =>
  Schema.decodeEffect(Created)(text).pipe(
    Effect.map((created) => created.id),
    Effect.mapError(unreadable),
  )

const OpenAiBatch = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    output_file_id: Schema.optional(Schema.NullOr(Schema.String)),
    error_file_id: Schema.optional(Schema.NullOr(Schema.String)),
    request_counts: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ total: Schema.Int, completed: Schema.Int, failed: Schema.Int }),
      ),
    ),
    errors: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          data: Schema.optional(
            Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.String }))),
          ),
        }),
      ),
    ),
  }),
)

// Only what Wenbu needs is read: a reply is already paid for when it arrives.
const OpenAiAnswer = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  usage: Schema.Struct({
    prompt_tokens: Schema.Int,
    completion_tokens: Schema.Int,
    prompt_tokens_details: Schema.optional(
      Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optional(Schema.NullOr(Schema.Int)) })),
    ),
  }),
})

const decodeOpenAiAnswer = Schema.decodeUnknownOption(OpenAiAnswer)

const openAiAnswer = ({ choices, usage }: typeof OpenAiAnswer.Type): Answer => ({
  text: choices[0]?.message.content ?? '',
  usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens },
  cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
  truncated: choices[0]?.finish_reason === 'length',
})

const OpenAiReply = Schema.fromJsonString(
  Schema.Struct({
    custom_id: Schema.String,
    response: Schema.optional(
      Schema.NullOr(Schema.Struct({ status_code: Schema.Int, body: Schema.Unknown })),
    ),
    error: Schema.optional(Schema.NullOr(Schema.Struct({ message: Schema.String }))),
  }),
)

const decodeOpenAiReply = Schema.decodeUnknownOption(OpenAiReply)

const openAiEnded = new Set(['completed', 'expired', 'cancelled'])

const chatCompletions = '/chat/completions'

const openAiRoot = (endpoint: Endpoint) => endpoint.url.replace(chatCompletions, '')

const openAiBatch = (http: HttpClient.HttpClient, endpoint: Endpoint, batchId: string) =>
  send(http, endpoint, HttpClientRequest.get(`${openAiRoot(endpoint)}/batches/${batchId}`)).pipe(
    Effect.flatMap((text) =>
      Schema.decodeEffect(OpenAiBatch)(text).pipe(Effect.mapError(unreadable)),
    ),
  )

const openAiReply = (reply: typeof OpenAiReply.Type): RawReply => {
  const id = reply.custom_id

  if (reply.response?.status_code === 200) {
    return Option.match(decodeOpenAiAnswer(reply.response.body), {
      onNone: () => ({ id, error: unreadableReply }),
      onSome: (answer) => ({ id, answer: openAiAnswer(answer) }),
    })
  }

  const failure = Option.getOrUndefined(decodeErrorBody(reply.response?.body))

  return {
    id,
    error:
      failure?.error.message ?? reply.error?.message ?? 'The provider did not answer this request.',
  }
}

const openAi: BatchApi = {
  submit: Effect.fnUntraced(function* (http, endpoint, requests) {
    const lines = yield* Effect.forEach(requests, ({ id, body }) =>
      Effect.orDie(
        encodeJson({ custom_id: id, method: 'POST', url: `/v1${chatCompletions}`, body }),
      ),
    )

    const form = new FormData()

    form.append('purpose', 'batch')
    form.append('file', new Blob([lines.join('\n')], { type: 'application/jsonl' }), 'batch.jsonl')

    const file = yield* send(
      http,
      endpoint,
      HttpClientRequest.post(`${openAiRoot(endpoint)}/files`).pipe(
        HttpClientRequest.bodyFormData(form),
      ),
    ).pipe(Effect.flatMap((text) => idOf(text)))

    return yield* send(
      http,
      endpoint,
      HttpClientRequest.post(`${openAiRoot(endpoint)}/batches`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          input_file_id: file,
          endpoint: `/v1${chatCompletions}`,
          completion_window: '24h',
        }),
      ),
    ).pipe(Effect.flatMap((text) => idOf(text)))
  }),

  check: Effect.fnUntraced(function* (http, endpoint, batchId) {
    const batch = yield* openAiBatch(http, endpoint, batchId)

    if (batch.status === 'failed') {
      return yield* new LlmClientError({
        message: batch.errors?.data?.[0]?.message ?? 'The provider rejected the batch.',
      })
    }

    const counts = batch.request_counts

    return {
      ended: openAiEnded.has(batch.status),
      done: (counts?.completed ?? 0) + (counts?.failed ?? 0),
      total: counts?.total ?? 0,
    }
  }),

  replies: Effect.fnUntraced(function* (http, endpoint, batchId) {
    const batch = yield* openAiBatch(http, endpoint, batchId)
    const files = [batch.output_file_id, batch.error_file_id].filter((file) => file != null)

    const texts = yield* Effect.forEach(files, (file) =>
      send(http, endpoint, HttpClientRequest.get(`${openAiRoot(endpoint)}/files/${file}/content`)),
    )

    return texts
      .flatMap((text) => jsonLines(text))
      .flatMap((line) => Option.toArray(decodeOpenAiReply(line)))
      .map((reply) => openAiReply(reply))
  }),

  cancel: (http, endpoint, batchId) =>
    Effect.asVoid(
      send(
        http,
        endpoint,
        HttpClientRequest.post(`${openAiRoot(endpoint)}/batches/${batchId}/cancel`),
      ),
    ),
}

const AnthropicBatch = Schema.fromJsonString(
  Schema.Struct({
    processing_status: Schema.String,
    request_counts: Schema.Struct({
      processing: Schema.Int,
      succeeded: Schema.Int,
      errored: Schema.Int,
      canceled: Schema.Int,
      expired: Schema.Int,
    }),
  }),
)

const AnthropicAnswer = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  usage: Schema.Struct({
    input_tokens: Schema.Int,
    output_tokens: Schema.Int,
    cache_read_input_tokens: Schema.optional(Schema.NullOr(Schema.Int)),
    cache_creation_input_tokens: Schema.optional(Schema.NullOr(Schema.Int)),
  }),
})

const decodeAnthropicAnswer = Schema.decodeUnknownOption(AnthropicAnswer)

const anthropicAnswer = (message: typeof AnthropicAnswer.Type): Answer => {
  const { usage } = message
  const cachedTokens = usage.cache_read_input_tokens ?? 0

  return {
    text: message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '')
      .join(''),
    usage: {
      inputTokens: usage.input_tokens + cachedTokens + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
    },
    cachedTokens,
    truncated: message.stop_reason === 'max_tokens',
  }
}

const AnthropicReply = Schema.fromJsonString(
  Schema.Struct({
    custom_id: Schema.String,
    result: Schema.Struct({
      type: Schema.String,
      message: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.Unknown),
    }),
  }),
)

const decodeAnthropicReply = Schema.decodeUnknownOption(AnthropicReply)

const anthropicBatches = (endpoint: Endpoint) => `${endpoint.url.replace(/\?.*$/, '')}/batches`

const anthropicReply = ({ custom_id: id, result }: typeof AnthropicReply.Type): RawReply => {
  if (result.type === 'succeeded') {
    return Option.match(decodeAnthropicAnswer(result.message), {
      onNone: () => ({ id, error: unreadableReply }),
      onSome: (message) => ({ id, answer: anthropicAnswer(message) }),
    })
  }

  if (result.type === 'expired') {
    return { id, error: 'The provider ran out of time for this request.' }
  }

  const failure = Option.getOrUndefined(decodeErrorBody(result.error))

  return { id, error: failure?.error.message ?? 'The provider did not answer this request.' }
}

const anthropic: BatchApi = {
  submit: (http, endpoint, requests) =>
    send(
      http,
      endpoint,
      HttpClientRequest.post(anthropicBatches(endpoint)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          requests: requests.map(({ id, body }) => ({ custom_id: id, params: body })),
        }),
      ),
    ).pipe(Effect.flatMap((text) => idOf(text))),

  check: Effect.fnUntraced(function* (http, endpoint, batchId) {
    const text = yield* send(
      http,
      endpoint,
      HttpClientRequest.get(`${anthropicBatches(endpoint)}/${batchId}`),
    )

    const batch = yield* Schema.decodeEffect(AnthropicBatch)(text).pipe(Effect.mapError(unreadable))
    const { processing, succeeded, errored, canceled, expired } = batch.request_counts
    const done = succeeded + errored + canceled + expired

    return { ended: batch.processing_status === 'ended', done, total: done + processing }
  }),

  replies: (http, endpoint, batchId) =>
    send(
      http,
      endpoint,
      HttpClientRequest.get(`${anthropicBatches(endpoint)}/${batchId}/results`),
    ).pipe(
      Effect.map((text) =>
        jsonLines(text)
          .flatMap((line) => Option.toArray(decodeAnthropicReply(line)))
          .map((reply) => anthropicReply(reply)),
      ),
    ),

  cancel: (http, endpoint, batchId) =>
    Effect.asVoid(
      send(
        http,
        endpoint,
        HttpClientRequest.post(`${anthropicBatches(endpoint)}/${batchId}/cancel`),
      ),
    ),
}

const batchApis: Partial<Record<LlmProvider, BatchApi>> = { openai: openAi, anthropic }

const RequestBody = Schema.decodeUnknownEffect(JsonBody)

/** Lets the provider's own client build a request, and keeps it instead of sending it. */
const requestOf = Effect.fnUntraced(function* (runtime: PresetRuntime, request: CompletionRequest) {
  const kept = yield* Ref.make<HttpClientRequest.HttpClientRequest | undefined>(undefined)

  const keeping = HttpClient.make((built) =>
    Effect.as(
      Ref.set(kept, built),
      HttpClientResponse.fromWeb(built, new Response('{}', { status: 400 })),
    ),
  )

  yield* Effect.ignore(generate(runtime, request, keeping))

  const built = yield* Ref.get(kept)

  if (built === undefined || !Predicate.isTagged(built.body, 'Uint8Array')) {
    return yield* unreadable()
  }

  const headers = Object.fromEntries(
    Object.entries(built.headers).filter(([name]) => signInHeaders.has(name)),
  )

  return {
    endpoint: { url: built.url, headers } satisfies Endpoint,
    body: yield* RequestBody(new TextDecoder().decode(built.body.body)).pipe(
      Effect.mapError(unreadable),
    ),
  }
})

const emptyRequest = (presetId: string, purpose: UsagePurpose): CompletionRequest => ({
  ...purpose,
  presetId,
  prompt: '-',
})

export class LlmBatches extends Context.Service<
  LlmBatches,
  {
    readonly submit: (
      presetId: string,
      requests: ReadonlyArray<CompletionRequest>,
    ) => Effect.Effect<string, LlmClientError | LlmSettingsError>
    readonly check: (
      presetId: string,
      batchId: string,
    ) => Effect.Effect<BatchState, LlmClientError | LlmSettingsError>
    readonly replies: (
      presetId: string,
      batchId: string,
      purpose: UsagePurpose,
    ) => Effect.Effect<ReadonlyArray<BatchReply>, LlmClientError | LlmSettingsError>
    readonly cancel: (
      presetId: string,
      batchId: string,
    ) => Effect.Effect<void, LlmClientError | LlmSettingsError>
  }
>()('wenbu/core/llm/LlmBatches') {
  static readonly make = Effect.fn('LlmBatches.make')(function* (options: {
    readonly presetRuntime: (presetId: string) => Effect.Effect<PresetRuntime, LlmSettingsError>
    readonly record?: (usage: UsageRecord) => Effect.Effect<void>
  }) {
    const http = yield* HttpClient.HttpClient

    const open = Effect.fnUntraced(function* (presetId: string) {
      const runtime = yield* options.presetRuntime(presetId)
      const api = batchApis[runtime.connection.provider]

      if (api === undefined) {
        return yield* new LlmClientError({ message: 'This provider has no batches.' })
      }

      const { endpoint } = yield* requestOf(
        runtime,
        emptyRequest(presetId, { feature: 'rpg-translation' }),
      )

      return { runtime, api, endpoint }
    })

    const timedOut = () =>
      Effect.fail(
        new LlmClientError({ message: "The provider didn't answer in time.", retryable: true }),
      )

    const submit = Effect.fn('LlmBatches.submit')(function* (
      presetId: string,
      requests: ReadonlyArray<CompletionRequest>,
    ) {
      const { runtime, api, endpoint } = yield* open(presetId)

      const built = yield* Effect.forEach(requests, (request, index) =>
        Effect.map(requestOf(runtime, request), ({ body }) => ({ id: `request-${index}`, body })),
      )

      const batchId = yield* api
        .submit(http, endpoint, built)
        .pipe(Effect.timeoutOrElse({ duration: '5 minutes', orElse: timedOut }))

      yield* Effect.logInfo('LLM batch sent').pipe(
        Effect.annotateLogs({
          provider: runtime.connection.provider,
          model: runtime.preset.modelId,
          batch: batchId,
          requests: requests.length,
        }),
      )

      return batchId
    })

    const check = Effect.fn('LlmBatches.check')(function* (presetId: string, batchId: string) {
      const { api, endpoint } = yield* open(presetId)

      return yield* api
        .check(http, endpoint, batchId)
        .pipe(Effect.timeoutOrElse({ duration: '1 minute', orElse: timedOut }))
    })

    const replies = Effect.fn('LlmBatches.replies')(function* (
      presetId: string,
      batchId: string,
      purpose: UsagePurpose,
    ) {
      const { runtime, api, endpoint } = yield* open(presetId)
      const spend = makeSpend(options.record, batchPriceShares[runtime.connection.provider])

      const raw = yield* api
        .replies(http, endpoint, batchId)
        .pipe(Effect.timeoutOrElse({ duration: '5 minutes', orElse: timedOut }))

      return yield* Effect.forEach(raw, ({ id, answer, error }) => {
        const index = Number(id.replace('request-', ''))

        if (answer === undefined) {
          return Effect.succeed<BatchReply>({ index, error: error ?? unreadableReply })
        }

        const { usage, cachedTokens, truncated } = answer
        const text = answer.text.trim()

        return Effect.map(spend(runtime, purpose, usage, cachedTokens), (costUsd): BatchReply => ({
          index,
          completion: { text, usage, truncated, costUsd },
          ...(text === '' ? { error: emptyReply(runtime).message } : {}),
        }))
      })
    })

    const cancel = Effect.fn('LlmBatches.cancel')(function* (presetId: string, batchId: string) {
      const { api, endpoint } = yield* open(presetId)

      yield* api
        .cancel(http, endpoint, batchId)
        .pipe(Effect.timeoutOrElse({ duration: '10 seconds', orElse: timedOut }))
    })

    return LlmBatches.of({ submit, check, replies, cancel })
  })

  static readonly layer = Layer.effect(
    LlmBatches,
    Effect.gen(function* () {
      const store = yield* LlmStore
      const usage = yield* UsageLog

      return yield* LlmBatches.make({ presetRuntime: store.presetRuntime, record: usage.record })
    }),
  )
}
