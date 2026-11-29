import { describe, expect, it, vi } from 'vitest'
import { captureListOrigin, captureMergeOrigins, inspectListIntent, listIntentIdentity, parseListIntentStatus, parseListOrigin } from './list-intent-origin'

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const marker = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const nonce = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const listId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const itemId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const time = '2026-11-29T20:00:00+00:00'
// PostgreSQL: left(encode(sha256(convert_to(domain_string,'UTF8')),'hex'),32)::uuid
// The fixture is deliberately NOT a versioned RFC UUID.
const operationId = '3082b2de-bc66-e161-e506-5b3f1658a783'
const item = { id: itemId, version: 3, name: 'Молоко', purchased: true, quantity: 1.5, unit: 'л', created_at: time }
const envelope = { owner_id: ownerId, list_id: listId, marker, issued_at: time,
  snapshot: { kind: 'permanent', revision: 4, name: 'Покупки', items: [item] } }
function mock(data: unknown, error: unknown = null) {
  return { rpc: vi.fn().mockResolvedValue({ data, error }) }
}

describe('048 list origin and operation identity', () => {
  it('validates owner, list and exact snapshot, without retaining mutable references', () => {
    const raw = structuredClone(envelope)
    const origin = parseListOrigin(raw, ownerId, listId)
    const { created_at, ...fields } = item
    expect(origin).toEqual({ ownerId, listId, marker, issuedAt: time, snapshot: { ...envelope.snapshot, items: [{ ...fields, createdAt: created_at }] } })
    raw.snapshot.items[0].name = 'changed'
    expect(origin.snapshot.items[0].name).toBe('Молоко')
    expect(Object.isFrozen(origin.snapshot.items[0])).toBe(true)
  })
  it('rejects mismatched scopes and incomplete or duplicate snapshot data', () => {
    for (const raw of [
      null, { ...envelope, owner_id: listId }, { ...envelope, list_id: marker },
      { ...envelope, marker: 'invalid' }, { ...envelope, issued_at: 'invalid' },
      { ...envelope, snapshot: { ...envelope.snapshot, revision: -1 } },
      { ...envelope, snapshot: { ...envelope.snapshot, items: [item, item] } },
      ...[{ version: -1 }, { purchased: 'true' }, { quantity: undefined }, { unit: undefined }, { created_at: null }].map(
        changes => ({ ...envelope, snapshot: { ...envelope.snapshot, items: [{ ...item, ...changes }] } })),
    ]) expect(() => parseListOrigin(raw, ownerId, listId)).toThrow()
  })
  it('derives exactly the PostgreSQL key and never rebinds a saved identity to a fresh marker', async () => {
    const identity = await listIntentIdentity(parseListOrigin(envelope, ownerId, listId), nonce)
    expect(identity).toEqual({ ownerId, listId, marker, nonce, operationId })
    expect(await listIntentIdentity(identity, nonce)).toEqual(identity)
    const next = await listIntentIdentity({ ...identity, marker: itemId }, nonce)
    expect(next.operationId).not.toBe(operationId)
    expect(identity.marker).toBe(marker)
    expect((await listIntentIdentity({ ...identity, ownerId: itemId }, nonce)).operationId).not.toBe(operationId)
    expect((await listIntentIdentity(identity, itemId)).operationId).not.toBe(operationId)
  })
  it('separates absent evidence from a confirmed zero-effect cancellation', () => {
    expect(parseListIntentStatus({ operation_id: operationId, state: 'unknown' }, operationId))
      .toEqual({ operationId, state: 'unknown' })
    expect(parseListIntentStatus({ operation_id: operationId, state: 'cancelled', effects: 0, terminal_at: time }, operationId))
      .toEqual({ operationId, state: 'cancelled', effects: 0, terminalAt: time })
    for (const invalid of [
      { state: 'unknown', effects: 0 }, { state: 'unknown', terminal_at: null },
      { state: 'cancelled', effects: 1, terminal_at: time },
      { state: 'done', effects: 1, terminal_at: null },
      { state: 'partial', effects: 0, terminal_at: null },
      { state: 'pending', effects: 0, terminal_at: time },
      { state: 'pending', terminal_at: null },
    ]) expect(() => parseListIntentStatus({ operation_id: operationId, ...invalid }, operationId)).toThrow()
    expect(() => parseListIntentStatus({ operation_id: marker, state: 'unknown' }, operationId)).toThrow()
  })
  it('uses the exact candidate RPCs and the saved tuple, not a new origin', async () => {
    const c = mock(envelope)
    const origin = await captureListOrigin(c as never, ownerId, listId, () => true)
    expect(c.rpc).toHaveBeenCalledWith('capture_e4_list_origin_v2', { p_list: listId })
    const identity = await listIntentIdentity(origin, nonce)
    const status = mock({ operation_id: operationId, state: 'unknown' })
    expect(await inspectListIntent(status as never, identity, () => true)).toEqual({ operationId, state: 'unknown' })
    expect(status.rpc).toHaveBeenCalledExactlyOnceWith('inspect_e4_list_intent_v2', {
      p_marker: marker, p_operation: operationId, p_nonce: nonce,
    })
    await expect(inspectListIntent(status as never, { ...identity, marker: itemId }, () => true)).rejects.toThrow()
    expect(status.rpc).toHaveBeenCalledTimes(1)
  })
  it('rejects late replies after account switch and propagates transport errors', async () => {
    let active = true
    const late = mock(envelope)
    late.rpc.mockImplementation(async () => { active = false; return { data: envelope, error: null } })
    await expect(captureListOrigin(late as never, ownerId, listId, () => active)).rejects.toThrow('Аккаунт изменился')
    const identity = await listIntentIdentity(parseListOrigin(envelope, ownerId, listId), nonce)
    active = true
    const lateStatus = mock(null)
    lateStatus.rpc.mockImplementation(async () => { active = false; return { data: { operation_id: operationId, state: 'unknown' }, error: null } })
    await expect(inspectListIntent(lateStatus as never, identity, () => active)).rejects.toThrow('Аккаунт изменился')
    await expect(inspectListIntent(mock(null, new Error('offline')) as never, identity, () => true)).rejects.toThrow('offline')
  })
})

describe('048 atomic merge origin adapter', () => {
  const targetId = itemId
  const target = { ...envelope, list_id: targetId, marker: nonce, snapshot: { ...envelope.snapshot, items: [] } }
  it('uses one RPC and verifies both distinct list and marker scopes', async () => {
    const c = mock({ source: envelope, target })
    const pair = await captureMergeOrigins(c as never, ownerId, listId, targetId, () => true)
    expect(pair.source.marker).toBe(marker)
    expect(pair.target.marker).toBe(nonce)
    expect(c.rpc).toHaveBeenCalledExactlyOnceWith('capture_e4_merge_origins_v2', { p_source: listId, p_target: targetId })
  })
  it('rejects partial, swapped, foreign, or reused marker envelopes', async () => {
    for (const data of [
      { source: envelope }, { source: target, target: envelope },
      { source: envelope, target: { ...target, owner_id: marker } },
      { source: envelope, target: { ...target, marker } },
    ]) await expect(captureMergeOrigins(mock(data) as never, ownerId, listId, targetId, () => true)).rejects.toThrow()
    const c = mock({ source: envelope, target })
    await expect(captureMergeOrigins(c as never, ownerId, listId, listId, () => true)).rejects.toThrow()
    expect(c.rpc).not.toHaveBeenCalled()
  })
})
