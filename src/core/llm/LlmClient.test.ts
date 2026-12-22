import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Predicate, Redacted, Schema } from 'effect'
import { HttpClient, type HttpClientRequest, HttpClientResponse } from 'effect/http'
import { LlmConnection, LlmModel, LlmPreset } from '#contract/Llm'
import { LlmClient } from './LlmClient'
import type { PresetRuntime } from './LlmStore'
import type { UsageRecord } from './UsageLog'

const timestamps = { createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z' }

const runtimeFor = (options: {
  readonly provider: LlmConnection['provider']
  readonly model: LlmModel
  readonly reasoning: string
}): PresetRuntime => ({
  preset: LlmPreset.make({
    id: 'preset-1',
    name: 'Game dialogue',
    connectionId: 'connection-1',
    modelId: options.model.id,
    temperature: 0.7,
    topP: 0.9,
    maxOutputTokens: 4096,
    reasoning: options.reasoning,
    ...timestamps,
  }),
  connection: LlmConnection.make({
    id: 'connection-1',
    name: 'Provider',
    provider: options.provider,
    verification: 'verified',
    ...timestamps,
  }),
  apiKey: Redacted.make('sk-test'),
  model: options.model,
})

const deepseek = LlmModel.make({
  provider: 'deepseek',
  id: 'deepseek-flash',
  name: 'DeepSeek Flash',
  contextWindow: 1_000_000,
  maxOutputTokens: 300_000,
  inputModalities: ['text'],
  reasoning: { toggle: true, efforts: ['low', 'high', 'max'] },
  price: { input: 0.15, output: 0.6 },
})

const claude = LlmModel.make({
  provider: 'anthropic',
  id: 'claude-sonnet-4-5',
  name: 'Claude Sonnet 4.5',
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  inputModalities: ['text'],
  reasoning: { toggle: false, efforts: [], budget: { min: 1024 } },
  price: { input: 3, output: 15 },
})

const RequestBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

const capture = (
  respond: (request: HttpClientRequest.HttpClientRequest) => unknown,
  requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }>,
) =>
  Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const text = Predicate.isTagged(request.body, 'Uint8Array')
          ? new TextDecoder().decode(request.body.body)
          : '{}'

        requests.push({
          url: request.url,
          body: yield* Effect.orDie(Schema.decodeEffect(RequestBody)(text)),
        })

        return HttpClientResponse.fromWeb(request, Response.json(respond(request)))
      }),
    ),
  )

const complete = (
  runtime: PresetRuntime,
  http: Layer.Layer<HttpClient.HttpClient>,
  recorded: Array<UsageRecord> = [],
) =>
  Effect.gen(function* () {
    const client = yield* LlmClient.make({
      presetRuntime: () => Effect.succeed(runtime),
      record: (usage) => Effect.sync(() => recorded.push(usage)),
    })

    return yield* client.complete({
      presetId: runtime.preset.id,
      system: 'Translate Japanese game text into English.',
      prompt: 'こんにちは',
      feature: 'rpg-translation',
      gameId: 'game-1',
    })
  }).pipe(Effect.provide(http))

const deepseekReply = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'deepseek-flash',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello' } }],
  usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
}

describe('LlmClient', () => {
  it.effect('records each completion as LLM Usage for its feature and game', () =>
    Effect.gen(function* () {
      const recorded: Array<UsageRecord> = []

      yield* complete(
        runtimeFor({ provider: 'deepseek', model: deepseek, reasoning: 'high' }),
        capture(() => deepseekReply, []),
        recorded,
      )

      assert.lengthOf(recorded, 1)

      assert.deepInclude(recorded[0], {
        feature: 'rpg-translation',
        gameId: 'game-1',
        presetId: 'preset-1',
        presetName: 'Game dialogue',
        modelId: 'deepseek-flash',
        inputTokens: 1000,
        cachedTokens: 0,
        outputTokens: 500,
      })

      assert.closeTo(recorded[0]?.costUsd ?? 0, 0.00045, 1e-9)
    }),
  )

  it.effect('tells a reply that hit the output limit', () =>
    Effect.gen(function* () {
      const runtime = runtimeFor({ provider: 'deepseek', model: deepseek, reasoning: 'off' })
      const [choice] = deepseekReply.choices
      const cut = { ...deepseekReply, choices: [{ ...choice, finish_reason: 'length' }] }

      const whole = yield* complete(
        runtime,
        capture(() => deepseekReply, []),
      )

      const short = yield* complete(
        runtime,
        capture(() => cut, []),
      )

      assert.isFalse(whole.truncated)
      assert.isTrue(short.truncated)
    }),
  )

  it.effect('sends an OpenAI-compatible request and prices the usage', () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []

      const completion = yield* complete(
        runtimeFor({ provider: 'deepseek', model: deepseek, reasoning: 'high' }),
        capture(
          () => ({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello' } },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          }),
          requests,
        ),
      )

      assert.strictEqual(completion.text, 'Hello')
      assert.strictEqual(requests[0]?.url, 'https://api.deepseek.com/chat/completions')

      const body = requests[0]?.body

      assert.strictEqual(body?.['model'], 'deepseek-flash')
      assert.strictEqual(body?.['temperature'], 0.7)
      assert.strictEqual(body?.['top_p'], 0.9)
      assert.strictEqual(body?.['max_tokens'], 4096)
      assert.strictEqual(body?.['reasoning_effort'], 'high')
      assert.deepStrictEqual(completion.usage, { inputTokens: 1000, outputTokens: 500 })
      assert.closeTo(completion.costUsd ?? 0, 0.00045, 1e-9)
    }),
  )

  it.effect('enables Anthropic thinking with a budget and leaves sampling to the model', () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []

      const completion = yield* complete(
        runtimeFor({ provider: 'anthropic', model: claude, reasoning: 'thinking' }),
        capture(
          () => ({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Hello', citations: null }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: {
              cache_creation: null,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              input_tokens: 2000,
              output_tokens: 1000,
              service_tier: null,
            },
          }),
          requests,
        ),
      )

      assert.strictEqual(completion.text, 'Hello')
      assert.isTrue(requests[0]?.url.startsWith('https://api.anthropic.com/v1/messages'))

      const body = requests[0]?.body

      assert.deepStrictEqual(body?.['thinking'], { type: 'enabled', budget_tokens: 2048 })
      assert.notProperty(body, 'temperature')
      assert.strictEqual(body?.['max_tokens'], 4096)
      assert.closeTo(completion.costUsd ?? 0, 0.021, 1e-9)
    }),
  )

  const claudeReply = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude',
    content: [{ type: 'text', text: 'Hello', citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      input_tokens: 1,
      output_tokens: 1,
      service_tier: null,
    },
  }

  const newClaude = (toggle: boolean) =>
    LlmModel.make({ ...claude, id: 'claude-new', reasoning: { toggle, efforts: ['low', 'high'] } })

  const settingsSent = Effect.fnUntraced(function* (
    provider: LlmConnection['provider'],
    model: LlmModel,
    reasoning: string,
    known = true,
  ) {
    const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []
    const { model: _model, ...runtime } = runtimeFor({ provider, model, reasoning })

    yield* complete(
      known ? { ...runtime, model } : { ...runtime, model: undefined },
      capture(() => (provider === 'anthropic' ? claudeReply : deepseekReply), requests),
    )

    const {
      model: _id,
      messages: _messages,
      system: _system,
      ...settings
    } = requests[0]?.body ?? {}

    return settings
  })

  it.effect('sends each Claude model only the settings it accepts', () =>
    Effect.gen(function* () {
      const limit = { max_tokens: 4096 }
      const older = yield* settingsSent('anthropic', claude, 'default')
      const newer = yield* settingsSent('anthropic', newClaude(true), 'default')
      const effort = yield* settingsSent('anthropic', newClaude(true), 'high')
      const off = yield* settingsSent('anthropic', newClaude(true), 'off')
      const alwaysOn = yield* settingsSent('anthropic', newClaude(false), 'off')
      const noBudget = yield* settingsSent('anthropic', newClaude(false), 'thinking')
      const unknown = yield* settingsSent('anthropic', claude, 'default', false)

      assert.deepStrictEqual(older, { ...limit, temperature: 0.7 })
      assert.deepStrictEqual(newer, limit)
      assert.deepStrictEqual(effort, { ...limit, output_config: { effort: 'high' } })
      assert.deepStrictEqual(off, { ...limit, thinking: { type: 'disabled' } })
      assert.deepStrictEqual(alwaysOn, limit)
      assert.deepStrictEqual(noBudget, limit)
      assert.deepStrictEqual(unknown, limit)
    }),
  )

  it.effect('leaves sampling and max_tokens out for OpenAI reasoning models', () =>
    Effect.gen(function* () {
      const reasoner = LlmModel.make({ ...deepseek, provider: 'openai', id: 'gpt-reasoner' })
      const { reasoning: _reasoning, ...plain } = reasoner

      assert.deepStrictEqual(yield* settingsSent('openai', reasoner, 'high'), {
        max_completion_tokens: 4096,
        reasoning_effort: 'high',
      })

      assert.deepStrictEqual(
        yield* settingsSent('openai', LlmModel.make({ ...plain, id: 'gpt-plain' }), 'default'),
        { max_tokens: 4096, temperature: 0.7, top_p: 0.9 },
      )
    }),
  )

  it.effect('sends a picture to a model that reads images', () => {
    const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = []

    return Effect.gen(function* () {
      const runtime = runtimeFor({ provider: 'deepseek', model: deepseek, reasoning: 'high' })
      const seeing = { ...runtime, model: { ...deepseek, inputModalities: ['text', 'image'] } }

      const client = yield* LlmClient.make({ presetRuntime: () => Effect.succeed(seeing) })

      assert.isTrue((yield* client.describe('preset-1')).images)

      yield* client.complete({
        presetId: 'preset-1',
        prompt: 'Read the picture.',
        images: [{ mediaType: 'image/png', data: new Uint8Array([137, 80, 78, 71]) }],
        feature: 'in-game-text',
      })

      const messages = requests[0]?.body['messages']

      assert.deepStrictEqual(messages, [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read the picture.' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,iVBORw==', detail: 'auto' },
            },
          ],
        },
      ])
    }).pipe(Effect.provide(capture(() => deepseekReply, requests)))
  })
})
