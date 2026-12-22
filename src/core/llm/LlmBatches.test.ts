import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Predicate, Redacted, Schema } from 'effect'
import { HttpClient, type HttpClientRequest, HttpClientResponse } from 'effect/http'
import { LlmConnection, LlmModel, LlmPreset } from '#contract/Llm'
import { LlmBatches } from './LlmBatches'
import type { PresetRuntime } from './LlmStore'
import type { UsageRecord } from './UsageLog'

const timestamps = { createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z' }

const runtimeFor = (provider: 'openai' | 'anthropic' | 'deepseek'): PresetRuntime => ({
  preset: LlmPreset.make({
    id: 'preset-1',
    name: 'Games',
    connectionId: 'connection-1',
    modelId: 'model-1',
    temperature: 1,
    topP: 1,
    maxOutputTokens: 4096,
    reasoning: 'off',
    ...timestamps,
  }),
  connection: LlmConnection.make({
    id: 'connection-1',
    name: 'Provider',
    provider,
    verification: 'verified',
    ...timestamps,
  }),
  apiKey: Redacted.make('sk-test'),
  model: LlmModel.make({
    provider,
    id: 'model-1',
    name: 'Model 1',
    contextWindow: 100_000,
    maxOutputTokens: 8192,
    inputModalities: ['text'],
    price: { input: 1, output: 2 },
  }),
})

interface Sent {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly body: string
}

const bodyOf = (request: HttpClientRequest.HttpClientRequest) => {
  if (Predicate.isTagged(request.body, 'Uint8Array')) {
    return Effect.succeed(new TextDecoder().decode(request.body.body))
  }

  if (!Predicate.isTagged(request.body, 'FormData')) {
    return Effect.succeed('')
  }

  const file = request.body.formData.get('file')

  return file instanceof Blob ? Effect.promise(() => file.text()) : Effect.succeed('')
}

const serverWith = (answers: Record<string, Response>, sent: Array<Sent>) =>
  Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const { method, url, headers } = request

        sent.push({ method, url, headers, body: yield* bodyOf(request) })

        const answer = answers[`${method} ${url}`] ?? new Response('{}', { status: 404 })

        return HttpClientResponse.fromWeb(request, answer.clone())
      }),
    ),
  )

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const decodeJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any)),
)

const lines = (...values: ReadonlyArray<unknown>) =>
  Effect.map(
    Effect.forEach(values, (value) => encodeJson(value)),
    (encoded) => new Response(encoded.join('\n')),
  )

const batchesFor = (
  provider: 'openai' | 'anthropic' | 'deepseek',
  answers: Record<string, Response>,
  sent: Array<Sent> = [],
  recorded: Array<UsageRecord> = [],
) =>
  LlmBatches.make({
    presetRuntime: () => Effect.succeed(runtimeFor(provider)),
    record: (usage) => Effect.sync(() => recorded.push(usage)),
  }).pipe(Effect.provide(serverWith(answers, sent)))

const purpose = { feature: 'rpg-translation' as const, gameId: 'game-1' }

const request = (prompt: string) => ({ ...purpose, presetId: 'preset-1', system: 'Sys', prompt })

const chatReply = (content: string, finish = 'stop') => ({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'model-1',
  choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
})

const claudeReply = (text: string) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'model-1',
  content: [{ type: 'text', text, citations: null }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1000, output_tokens: 500 },
})

const openAi = 'https://api.openai.com/v1'

const claude = 'https://api.anthropic.com/v1/messages/batches'

describe('LlmBatches', () => {
  it.effect('uploads OpenAI requests as one file and starts a batch', () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = []

      const batches = yield* batchesFor(
        'openai',
        {
          [`POST ${openAi}/files`]: Response.json({ id: 'file-1' }),
          [`POST ${openAi}/batches`]: Response.json({ id: 'batch-1' }),
        },
        sent,
      )

      assert.strictEqual(
        yield* batches.submit('preset-1', [request('one'), request('two')]),
        'batch-1',
      )

      assert.deepStrictEqual(
        sent.map(({ url }) => url),
        [`${openAi}/files`, `${openAi}/batches`],
      )

      assert.isTrue(sent.every(({ headers }) => headers['authorization'] === 'Bearer sk-test'))
      assert.isUndefined(sent[0]?.headers['content-type'])

      const uploaded = yield* Effect.forEach((sent[0]?.body ?? '').split('\n'), (line) =>
        decodeJson(line),
      )

      assert.lengthOf(uploaded, 2)

      assert.deepInclude(uploaded[1], {
        custom_id: 'request-1',
        method: 'POST',
        url: '/v1/chat/completions',
      })

      assert.strictEqual(uploaded[1]?.['body'].model, 'model-1')
      assert.strictEqual(uploaded[1]?.['body'].reasoning_effort, 'none')
      assert.deepStrictEqual(uploaded[1]?.['body'].messages.at(-1).role, 'user')

      assert.deepStrictEqual(yield* decodeJson(sent[1]?.body ?? ''), {
        input_file_id: 'file-1',
        endpoint: '/v1/chat/completions',
        completion_window: '24h',
      })
    }),
  )

  it.effect('reads OpenAI replies in any order at half the price', () =>
    Effect.gen(function* () {
      const recorded: Array<UsageRecord> = []

      const batches = yield* batchesFor(
        'openai',
        {
          [`GET ${openAi}/batches/batch-1`]: Response.json({
            status: 'expired',
            output_file_id: 'out',
            error_file_id: 'err',
            request_counts: { total: 3, completed: 2, failed: 1 },
          }),
          [`GET ${openAi}/files/out/content`]: yield* lines(
            {
              custom_id: 'request-1',
              response: { status_code: 200, body: chatReply('1|B', 'length') },
              error: null,
            },
            {
              custom_id: 'request-0',
              response: { status_code: 200, body: chatReply('1|A') },
              error: null,
            },
          ),
          [`GET ${openAi}/files/err/content`]: yield* lines({
            custom_id: 'request-2',
            response: null,
            error: { code: 'batch_expired', message: 'Too late.' },
          }),
        },
        [],
        recorded,
      )

      assert.deepStrictEqual(yield* batches.check('preset-1', 'batch-1'), {
        ended: true,
        done: 3,
        total: 3,
      })

      const usage = { inputTokens: 1000, outputTokens: 500 }

      assert.deepStrictEqual(yield* batches.replies('preset-1', 'batch-1', purpose), [
        { index: 1, completion: { text: '1|B', usage, truncated: true, costUsd: 0.001 } },
        { index: 0, completion: { text: '1|A', usage, truncated: false, costUsd: 0.001 } },
        { index: 2, error: 'Too late.' },
      ])

      assert.lengthOf(recorded, 2)
      assert.deepInclude(recorded[0], { gameId: 'game-1', costUsd: 0.001 })
    }),
  )

  it.effect('says why OpenAI rejected a batch', () =>
    Effect.gen(function* () {
      const batches = yield* batchesFor('openai', {
        [`GET ${openAi}/batches/batch-1`]: Response.json({
          status: 'failed',
          errors: { data: [{ message: 'Enqueued token limit reached.' }] },
        }),
      })

      const error = yield* Effect.flip(batches.check('preset-1', 'batch-1'))

      assert.strictEqual(error.message, 'Enqueued token limit reached.')
    }),
  )

  it.effect('sends, reads and cancels a Claude batch', () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = []

      const counts = { processing: 1, succeeded: 1, errored: 0, canceled: 0, expired: 0 }

      const batches = yield* batchesFor(
        'anthropic',
        {
          [`POST ${claude}`]: Response.json({ id: 'msgbatch_1' }),
          [`GET ${claude}/msgbatch_1`]: Response.json({
            processing_status: 'in_progress',
            request_counts: counts,
          }),
          [`GET ${claude}/msgbatch_1/results`]: yield* lines(
            {
              custom_id: 'request-0',
              result: { type: 'succeeded', message: claudeReply('1|A') },
            },
            {
              custom_id: 'request-1',
              result: {
                type: 'errored',
                error: { type: 'error', error: { type: 'invalid_request_error', message: 'Bad.' } },
              },
            },
          ),
          [`POST ${claude}/msgbatch_1/cancel`]: Response.json({ id: 'msgbatch_1' }),
        },
        sent,
      )

      assert.strictEqual(yield* batches.submit('preset-1', [request('one')]), 'msgbatch_1')

      const body = yield* decodeJson(sent[0]?.body ?? '')

      assert.strictEqual(sent[0]?.headers['x-api-key'], 'sk-test')
      assert.isString(sent[0]?.headers['anthropic-version'])
      assert.strictEqual(body['requests'][0].custom_id, 'request-0')
      assert.strictEqual(body['requests'][0].params.max_tokens, 4096)
      assert.isNotTrue(body['requests'][0].params.stream)

      assert.deepStrictEqual(yield* batches.check('preset-1', 'msgbatch_1'), {
        ended: false,
        done: 1,
        total: 2,
      })

      const [first, second] = yield* batches.replies('preset-1', 'msgbatch_1', purpose)

      assert.strictEqual(first?.completion?.text, '1|A')
      assert.strictEqual(first?.completion?.costUsd, 0.001)
      assert.deepStrictEqual(second, { index: 1, error: 'Bad.' })

      yield* batches.cancel('preset-1', 'msgbatch_1')
      assert.strictEqual(sent.at(-1)?.url, `${claude}/msgbatch_1/cancel`)
    }),
  )

  it.effect('tells a busy provider from a wrong request', () =>
    Effect.gen(function* () {
      const busy = yield* batchesFor('anthropic', {
        [`GET ${claude}/x`]: Response.json({ error: { message: 'Busy.' } }, { status: 529 }),
      })

      const missing = yield* batchesFor('anthropic', {})

      assert.deepInclude(yield* Effect.flip(busy.check('preset-1', 'x')), {
        message: 'Busy.',
        retryable: true,
      })

      assert.deepInclude(yield* Effect.flip(missing.check('preset-1', 'x')), { retryable: false })
    }),
  )

  it.effect('refuses a provider without batches', () =>
    Effect.gen(function* () {
      const batches = yield* batchesFor('deepseek', {})
      const error = yield* Effect.flip(batches.submit('preset-1', [request('one')]))

      assert.strictEqual(error.message, 'This provider has no batches.')
    }),
  )
})
