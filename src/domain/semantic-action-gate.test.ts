import { expect, it } from 'vitest'
import { createSemanticActionGate } from './semantic-action-gate'

it('rejects a delayed pre-acknowledgement read even after the action completes', async () => {
  const gate = createSemanticActionGate()
  const oldEpoch = gate.readEpoch()
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
    .then(() => gate.acceptsRead(oldEpoch))
  expect(gate.start()).toBe(true)
  expect(gate.acceptsRead(oldEpoch)).toBe(false)
  gate.finish()
  release()
  // The old busy-only guard would accept this response.
  expect(await delayed).toBe(false)
  expect(gate.acceptsRead(gate.readEpoch())).toBe(true)
})
it('does not allow overlapping actions or reads, and rejects reads from a previous scope', () => {
  const gate = createSemanticActionGate()
  const prior = gate.readEpoch()
  expect(gate.start()).toBe(true)
  expect(gate.start()).toBe(false)
  expect(gate.acceptsRead(gate.readEpoch())).toBe(false)
  gate.finish()
  const beforeSwitch = gate.readEpoch()
  gate.reset()
  expect(gate.acceptsRead(prior)).toBe(false)
  expect(gate.acceptsRead(beforeSwitch)).toBe(false)
  expect(gate.acceptsRead(gate.readEpoch())).toBe(true)
})

it('records the user click during an in-flight recovery instead of dropping it', async () => {
  const gate = createSemanticActionGate()
  let deferred: string | undefined
  let release!: () => void
  expect(gate.start()).toBe(true)
  const recovery = new Promise<void>(resolve => { release = resolve }).then(() => gate.finish())
  const key = 'presented-notice'
  // Legacy busy-only logic would return without recording the click.
  const legacyDeferred = gate.running ? undefined : key
  expect(legacyDeferred).toBeUndefined()
  expect(gate.requestAck(key, value => { deferred = value })).toBe(false)
  expect(deferred).toBe(key)
  expect(gate.start()).toBe(false)
  release()
  await recovery
  expect(gate.running).toBe(false)
  expect(deferred).toBe(key)
  expect(gate.start()).toBe(true)
  gate.finish()
})
