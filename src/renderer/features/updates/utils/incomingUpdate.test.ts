import { assert, describe, it } from '@effect/vitest'
import { UpdateStatus } from '#contract/Updates'
import { downloadedPercent, incomingUpdate } from './incomingUpdate'

describe('incomingUpdate', () => {
  it('is the version that downloads or waits for a restart', () => {
    const progress = { transferred: 63, total: 149 }

    assert.deepStrictEqual(
      incomingUpdate(UpdateStatus.make({ state: 'downloading', version: '0.3.0', progress })),
      { version: '0.3.0', ready: false, progress },
    )

    assert.deepStrictEqual(
      incomingUpdate(UpdateStatus.make({ state: 'ready', version: '0.3.0' })),
      {
        version: '0.3.0',
        ready: true,
        progress: undefined,
      },
    )
  })

  it('is nothing while no update is on its way', () => {
    assert.isUndefined(incomingUpdate(undefined))
    assert.isUndefined(incomingUpdate(UpdateStatus.make({ state: 'idle' })))
    assert.isUndefined(incomingUpdate(UpdateStatus.make({ state: 'checking' })))
  })
})

describe('downloadedPercent', () => {
  it('rounds down, so 100% means all of it', () => {
    assert.strictEqual(downloadedPercent({ transferred: 63, total: 149 }), 42)
    assert.strictEqual(downloadedPercent({ transferred: 999, total: 1000 }), 99)
    assert.strictEqual(downloadedPercent({ transferred: 0, total: 0 }), 0)
  })
})
