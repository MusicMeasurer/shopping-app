import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Storage } from './storage'
import type { PendingItemOperation } from './pending-operations'
import { createAccountSync } from './account-sync'

const accountId = 'account-a'
const listId = '123e4567-e89b-42d3-a456-426614174000'
const itemId = '223e4567-e89b-42d3-a456-426614174001'
const operationId = '323e4567-e89b-42d3-a456-426614174002'
function setup(pending: PendingItemOperation[] = []) {
  const readAccountListMappings = vi.fn(async () => [{ key: 'a', accountId, localListId: 'groceries', remoteListId: listId }])
  const readAccountItems = vi.fn(async () => [
    { id: itemId, listId: 'groceries' as const, name: 'Молоко', purchased: false, createdAt: 1 },
    { id: 'house', listId: 'household' as const, name: 'Мыло', purchased: false, createdAt: 2 },
  ])
  const readAccountPending = vi.fn(async () => pending)
  const readAccountItemVersions = vi.fn(async (): Promise<Awaited<ReturnType<Storage['readAccountItemVersions']>>> => [])
  const acknowledgeAccountPending = vi.fn(async () => {})
  const commitAccountReceipt = vi.fn(async () => {})
  const importRemoteOnlyBatch = vi.fn(async () => {})
  const applyVersionedItemChanges = vi.fn(async () => 1)
  const applyReviewedRemoteDeletions = vi.fn(async () => {})
  const order = vi.fn(async (): Promise<{ data: Record<string, unknown>[]; error: null }> => ({ data: [], error: null }))
  const tombstoneRead = vi.fn(async (): Promise<{ data: Record<string, unknown>[]; error: null }> => ({ data: [], error: null }))
  const from = vi.fn(() => ({ select: () => ({ eq: () => ({ is: () => ({ order }), not: tombstoneRead }) }) }))
  const rpc = vi.fn(async () => ({ data: { operation_id: operationId, list_revision: 2, item_version: 1 }, error: null }))
  const claimAccountPending = vi.fn(async (_accountId: string, id: string) => pending.find(row => row.operationId === id)!)
  const storage = { readSyncableAccountPending: readAccountPending, reconcileRejectedEdit: vi.fn(), claimAccountPending, readAccountItems, readAccountPending, acknowledgeAccountPending, readAccountListMappings, commitAccountReceipt, importRemoteOnlyBatch, readAccountItemVersions, applyReviewedRemoteDeletions, applyVersionedItemChanges } as unknown as Pick<Storage, 'readAccountItems' | 'readAccountPending' | 'claimAccountPending' | 'acknowledgeAccountPending' | 'readAccountListMappings' | 'commitAccountReceipt' | 'importRemoteOnlyBatch' | 'readAccountItemVersions' | 'applyReviewedRemoteDeletions' | 'readSyncableAccountPending' | 'reconcileRejectedEdit' | 'applyVersionedItemChanges'>
  const client = { from, rpc } as unknown as Pick<SupabaseClient, 'from' | 'rpc'>
  let active = true
  const sync = createAccountSync(storage, client, {
    accountId, remoteListId: listId, localListId: 'groceries',
    isActive: () => active,
    resolveMutation: operation => ({
      kind: 'add', operationId: operation.operationId, listId,
      itemId: operation.kind === 'upsert' ? operation.item.id : operation.itemId,
      name: 'Молоко', purchased: false,
    }),
  })
  return { sync, readAccountItems, readAccountPending, readAccountListMappings, acknowledgeAccountPending, commitAccountReceipt, importRemoteOnlyBatch, applyReviewedRemoteDeletions, applyVersionedItemChanges, readAccountItemVersions, tombstoneRead, order, rpc, deactivate: () => { active = false } }
}
describe('account-scoped sync binding', () => {
  it('preserves durable pending operations when server rejects a mutation', async () => {
    const test = setup([{ kind: 'cloud-add', operationId, localListId: 'groceries',
      remoteListId: listId, itemId,
      item: { id: itemId, listId: 'groceries', name: 'Молоко', purchased: false, createdAt: 1 },
    }])
    test.rpc.mockResolvedValueOnce({ data: null, error: { message: 'network unavailable' } } as never)
    await expect(test.sync.flush()).rejects.toThrow()
    expect(test.commitAccountReceipt).not.toHaveBeenCalled()
    expect(test.acknowledgeAccountPending).not.toHaveBeenCalled()
  })

  it('does not commit a server response after the active account changes', async () => {
    const test = setup([{ kind: 'cloud-add', operationId, localListId: 'groceries',
      remoteListId: listId, itemId,
      item: { id: itemId, listId: 'groceries', name: 'Молоко', purchased: false, createdAt: 1 },
    }])
    test.rpc.mockImplementationOnce(async () => {
      test.deactivate()
      return { data: { operation_id: operationId, list_revision: 2, item_version: 1 }, error: null }
    })
    // The queue deliberately stops without throwing when sign-out occurs
    // during a remote request; its unacknowledged operation is retried later.
    await expect(test.sync.flush()).resolves.toBe(0)
    expect(test.commitAccountReceipt).not.toHaveBeenCalled()
    expect(test.acknowledgeAccountPending).not.toHaveBeenCalled()
  })

  it('rejects a changing server snapshot without writing imported items', async () => {
    const test = setup()
    const remote = { id: crypto.randomUUID(), list_id: listId, name: 'Соль',
      purchased: false, created_at: new Date().toISOString(), version: 1 }
    test.order.mockResolvedValueOnce({ data: [remote], error: null })
      .mockResolvedValueOnce({ data: [{ ...remote, version: 2 }], error: null })
    await expect(test.sync.importRemoteOnly()).rejects.toThrow('Remote list changed')
    expect(test.importRemoteOnlyBatch).not.toHaveBeenCalled()
  })

  it('stops import if account becomes inactive during the second server read', async () => {
    const test = setup()
    const remote = { id: crypto.randomUUID(), list_id: listId, name: 'Кофе',
      purchased: false, created_at: new Date().toISOString(), version: 1 }
    let calls = 0
    test.order.mockImplementation(async () => {
      calls++
      if (calls === 2) test.deactivate()
      return { data: [remote], error: null }
    })
    await expect(test.sync.importRemoteOnly()).rejects.toThrow('Account changed')
    expect(test.importRemoteOnlyBatch).not.toHaveBeenCalled()
  })

  it('does not import if an unconfirmed local edit conflicts with a server item', async () => {
    const pendingItem = { id: itemId, listId: 'groceries' as const,
      name: 'Чай', purchased: true, createdAt: 1 }
    const test = setup([{ kind: 'cloud-update', operationId: crypto.randomUUID(),
      itemId: pendingItem.id, localListId: 'groceries', remoteListId: listId,
      expectedVersion: 1, item: pendingItem }])
    const remote = { id: pendingItem.id, list_id: listId, name: 'Чай',
      purchased: false, created_at: new Date().toISOString(), version: 2 }
    test.order.mockResolvedValue({ data: [remote], error: null })
    await expect(test.sync.importRemoteOnly()).rejects.toThrow('conflicting items')
    expect(test.importRemoteOnlyBatch).not.toHaveBeenCalled()
  })

  it('imports unchanged remote-only items in one batch', async () => {
    const test = setup()
    const remote = { id: crypto.randomUUID(), list_id: listId, name: 'Соль',
      purchased: false, created_at: new Date().toISOString(), version: 1 }
    test.order.mockResolvedValue({ data: [remote], error: null })
    await expect(test.sync.importRemoteOnly()).resolves.toBe(1)
    expect(test.importRemoteOnlyBatch).toHaveBeenCalledTimes(1)
    expect(test.importRemoteOnlyBatch).toHaveBeenCalledWith(accountId, listId,
      [expect.objectContaining({ item: expect.objectContaining({ id: remote.id }), version: 1 })])
  })

  it('rechecks unchanged tombstones and applies only explicitly reviewed items', async () => {
    const test = setup()
    const tombstone = { id: itemId, list_id: listId, version: 3,
      deleted_at: '2026-11-07T00:00:00Z' }
    test.readAccountItemVersions.mockResolvedValue([{
      key: 'version', accountId, itemId, remoteListId: listId, version: 2,
    }])
    test.tombstoneRead.mockResolvedValue({ data: [tombstone], error: null })
    await expect(test.sync.applyConfirmedDeletions([itemId])).resolves.toBe(1)
    expect(test.tombstoneRead).toHaveBeenCalledTimes(2)
    expect(test.applyReviewedRemoteDeletions).toHaveBeenCalledWith(accountId, listId, [{
      item: expect.objectContaining({ id: itemId, name: 'Молоко' }),
      expectedLocalVersion: 2, serverDeletedVersion: 3,
    }])
  })

  it('rejects a deletion when the second server snapshot changes', async () => {
    const test = setup()
    test.readAccountItemVersions.mockResolvedValue([{
      key: 'version', accountId, itemId, remoteListId: listId, version: 2,
    }])
    const tombstone = { id: itemId, list_id: listId, version: 3,
      deleted_at: '2026-11-07T00:00:00Z' }
    test.tombstoneRead.mockResolvedValueOnce({ data: [tombstone], error: null })
      .mockResolvedValueOnce({ data: [{ ...tombstone, version: 4 }], error: null })
    await expect(test.sync.applyConfirmedDeletions([itemId])).rejects.toThrow('changed during confirmation')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })

  it('preserves local items if account changes during tombstone recheck', async () => {
    const test = setup()
    test.readAccountItemVersions.mockResolvedValue([{
      key: 'version', accountId, itemId, remoteListId: listId, version: 2,
    }])
    const tombstone = { id: itemId, list_id: listId, version: 3,
      deleted_at: '2026-11-07T00:00:00Z' }
    let reads = 0
    test.tombstoneRead.mockImplementation(async () => {
      reads += 1
      if (reads === 2) test.deactivate()
      return { data: [tombstone], error: null }
    })
    await expect(test.sync.applyConfirmedDeletions([itemId])).rejects.toThrow('Account changed')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })

  it('preserves an offline local edit when the server has deleted that item', async () => {
    const edited = { id: itemId, listId: 'groceries' as const,
      name: 'Молоко без лактозы', purchased: false, createdAt: 1 }
    const test = setup([{
      kind: 'cloud-update', operationId, localListId: 'groceries',
      remoteListId: listId, itemId, expectedVersion: 2, item: edited,
    }])
    test.readAccountItemVersions.mockResolvedValue([{
      key: 'version', accountId, itemId, remoteListId: listId, version: 2,
    }])
    test.tombstoneRead.mockResolvedValue({ data: [{
      id: itemId, list_id: listId, version: 3, deleted_at: '2026-11-07T00:00:00Z',
    }], error: null })
    const review = await test.sync.previewDeletions()
    expect(review.reviewItems).toEqual([])
    expect(review.conflicts).toContain(itemId)
    await expect(test.sync.applyConfirmedDeletions([itemId]))
      .rejects.toThrow('unresolved conflict')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
    expect(test.readAccountPending).toHaveBeenCalled()
  })

  it('requires explicit deletion selection and never applies empty selection', async () => {
    const test = setup()
    await expect(test.sync.applyConfirmedDeletions([])).rejects.toThrow('Explicit')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })

  it('refuses a deletion without a confirmed local version', async () => {
    const test = setup()
    const deleted = { id: itemId, list_id: listId, version: 3,
      deleted_at: '2026-11-07T00:00:00Z' }
    test.order.mockResolvedValue({ data: [deleted], error: null })
    await expect(test.sync.applyConfirmedDeletions([itemId])).rejects.toThrow('unresolved conflict')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })

  it('reads only account items and excludes other local lists', async () => {
    const test = setup()
    const preview = await test.sync.preview()
    expect(preview.visible.map(item => item.id)).toEqual([itemId])
    expect(test.readAccountItems).toHaveBeenCalledWith(accountId)
    expect(test.readAccountPending).toHaveBeenCalledWith(accountId)
  })
  it('leaves another list pending while flushing only the selected list', async () => {
    const otherOperationId = crypto.randomUUID()
    const otherListId = crypto.randomUUID()
    const test = setup([
      { kind: 'cloud-add', operationId: otherOperationId, localListId: 'household',
        remoteListId: otherListId, itemId: crypto.randomUUID(),
        item: { id: crypto.randomUUID(), listId: 'household', name: 'Мыло', purchased: false, createdAt: 1 } },
      { kind: 'cloud-add', operationId, localListId: 'groceries', remoteListId: listId,
        itemId, item: { id: itemId, listId: 'groceries', name: 'Молоко', purchased: false, createdAt: 1 } },
    ])
    await test.sync.flush()
    expect(test.rpc).toHaveBeenCalledTimes(1)
    expect(test.commitAccountReceipt).toHaveBeenCalledExactlyOnceWith(accountId, operationId, listId, itemId, 1,2)
    expect(test.acknowledgeAccountPending).not.toHaveBeenCalled()
  })
  it('rejects unscoped pending deletes until durable list mapping exists', async () => {
    const test = setup([{ kind: 'delete', operationId, itemId }])
    await expect(test.sync.flush()).rejects.toThrow('durable list mapping')
    expect(test.rpc).not.toHaveBeenCalled()
  })
  it('rejects absent durable list mapping before reading account items', async () => {
    const test = setup()
    test.readAccountListMappings.mockResolvedValueOnce([])
    await expect(test.sync.preview()).rejects.toThrow('Missing verified account list mapping')
    expect(test.readAccountItems).not.toHaveBeenCalled()
    expect(test.rpc).not.toHaveBeenCalled()
  })
  it('does not access storage after account invalidation', async () => {
    const test = setup()
    test.deactivate()
    await expect(test.sync.preview()).rejects.toThrow('Account changed')
    expect(test.readAccountItems).not.toHaveBeenCalled()
  })
  it('rejects duplicate deletion selections before reading cloud or local data', async () => {
    const test = setup()
    await expect(test.sync.applyConfirmedDeletions([itemId, itemId]))
      .rejects.toThrow('Explicit unique deletion selection')
    expect(test.tombstoneRead).not.toHaveBeenCalled()
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })
  it('rejects a deletion when the server snapshot disappears on recheck', async () => {
    const test = setup()
    test.readAccountItemVersions.mockResolvedValue([{
      key: 'version', accountId, itemId, remoteListId: listId, version: 2,
    }])
    test.tombstoneRead.mockResolvedValueOnce({ data: [{
      id: itemId, list_id: listId, version: 3, deleted_at: '2026-11-07T00:00:00Z',
    }], error: null }).mockResolvedValueOnce({ data: [], error: null })
    await expect(test.sync.applyConfirmedDeletions([itemId]))
      .rejects.toThrow('changed during confirmation')
    expect(test.applyReviewedRemoteDeletions).not.toHaveBeenCalled()
  })
  it('never imports remote-only items when a verified binding disappears', async () => {
    const test = setup()
    test.readAccountListMappings.mockResolvedValueOnce([])
    await expect(test.sync.importRemoteOnly()).rejects.toThrow('Missing verified account list mapping')
    expect(test.order).not.toHaveBeenCalled()
    expect(test.importRemoteOnlyBatch).not.toHaveBeenCalled()
  })
  it('rejects malformed remote item versions before writing any import', async () => {
    const test = setup()
    test.order.mockResolvedValue({ data: [{
      id: crypto.randomUUID(), list_id: listId, name: 'Крупа',
      purchased: false, created_at: '2026-11-07T00:00:00Z', version: -1,
    }], error: null })
    await expect(test.sync.importRemoteOnly()).rejects.toThrow('Invalid remote item')
    expect(test.importRemoteOnlyBatch).not.toHaveBeenCalled()
  })
  it('does not send queued edits if the durable list mapping is missing', async () => {
    const test = setup([{
      kind: 'cloud-add', operationId, localListId: 'groceries', remoteListId: listId,
      itemId, item: { id: itemId, listId: 'groceries', name: 'Молоко', purchased: false, createdAt: 1 },
    }])
    test.readAccountListMappings.mockResolvedValueOnce([])
    await expect(test.sync.flush()).rejects.toThrow('Missing verified account list mapping')
    expect(test.rpc).not.toHaveBeenCalled()
  })

})

describe('duplicate-name reconciliation', () => {
  const existing = { id: itemId, listId: 'groceries' as const, name: 'Молоко', purchased: false, createdAt: 1 }
  const otherId = '423e4567-e89b-42d3-a456-426614174003'
  const other = { ...existing, id: otherId, name: 'МОЛОКО', purchased: true }
  const known = (id: string, version: number) => ({ key: id, accountId, itemId: id, remoteListId: listId, version })
  const row = (id: string, name: string, version: number) => ({
    id, list_id: listId, name, version, purchased: false, created_at: '2026-11-18T00:00:00Z',
  })

  it('imports unrelated purchases while a duplicate is found by a newer same-ID rename', async () => {
    const test = setup()
    test.readAccountItems.mockResolvedValue([existing, { ...other, name: 'Сливки' }])
    test.readAccountItemVersions.mockResolvedValue([known(itemId, 1), known(otherId, 1)])
    const unrelated = '523e4567-e89b-42d3-a456-426614174003'
    test.order.mockResolvedValue({ data: [row(itemId, 'Молоко', 1), row(otherId, 'МОЛОКО', 2), row(unrelated, 'Мука', 1)], error: null })
    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(2)
    expect(test.importRemoteOnlyBatch).toHaveBeenCalledWith(accountId, listId, [
      { item: expect.objectContaining({ id: unrelated }), version: 1 },
    ])
    expect(test.applyVersionedItemChanges).toHaveBeenCalledWith(accountId, 'groceries', listId, [
      { before: expect.objectContaining({ id: otherId, name: 'Сливки' }), expectedVersion: 1, version: 2,
        after: expect.objectContaining({ id: otherId, name: 'МОЛОКО' }) },
    ])
  })

  it('only retires a duplicate after seeing a newer tombstone and a surviving match', async () => {
    const test = setup()
    test.readAccountItems.mockResolvedValue([existing, other])
    test.readAccountItemVersions.mockResolvedValue([known(itemId, 1), known(otherId, 1)])
    test.order.mockResolvedValue({ data: [row(itemId, 'Молоко', 1)], error: null })
    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(0)
    expect(test.applyVersionedItemChanges).not.toHaveBeenCalled()
    test.tombstoneRead.mockResolvedValue({ data: [{
      id: otherId, list_id: listId, version: 2, deleted_at: '2026-11-18T00:00:00Z',
    }], error: null })
    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(1)
    expect(test.applyVersionedItemChanges).toHaveBeenCalledWith(accountId, 'groceries', listId, [
      { before: other, expectedVersion: 1, version: 2, after: undefined },
    ])
  })

  it('sends a decision with both versions and refuses to override pending work', async () => {
    const test = setup()
    test.readAccountItems.mockResolvedValue([existing, other])
    test.readAccountItemVersions.mockResolvedValue([known(itemId, 1), known(otherId, 1)])
    test.rpc.mockResolvedValue({ data: { operation_id: operationId, list_revision: 3, item_version: 2 }, error: null })
    const decision = { operationId, keep: existing, change: other, name: 'Сливки' }
    test.readAccountPending.mockResolvedValueOnce([{ kind: 'upsert', operationId, item: other }])
    await expect(test.sync.resolveItemName(decision)).rejects.toThrow('Name conflict changed')
    expect(test.rpc).not.toHaveBeenCalled()
    await test.sync.resolveItemName(decision)
    expect(test.rpc).toHaveBeenCalledWith('resolve_e4_item_name_conflict', {
      p_operation: operationId, p_list: listId, p_keep: itemId, p_keep_version: 1,
      p_change: otherId, p_change_version: 1, p_name: 'Сливки',
    })
    expect(test.applyVersionedItemChanges).toHaveBeenCalledWith(accountId, 'groceries', listId, [
      { before: other, expectedVersion: 1, version: 2, after: { ...other, name: 'Сливки' } },
    ])
  })
})

describe('receiving purchase state and amount from another device', () => {
  it.each([true, false])('applies or acknowledges the newer server checkmark %s', async purchased => {
    const test = setup()
    const remote = { id: itemId, list_id: listId, name: 'Молоко', purchased,
      created_at: new Date(1).toISOString(), version: 2 }
    test.order.mockResolvedValue({ data: [remote], error: null })
    test.readAccountItemVersions.mockResolvedValue([{ key: 'version', accountId, itemId, remoteListId: listId, version: 1 }])

    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(1)
    expect(test.applyVersionedItemChanges).toHaveBeenCalledWith(accountId, 'groceries', listId, [
      expect.objectContaining({ expectedVersion: 1, version: 2, after: expect.objectContaining({ purchased }) }),
    ])
  })

  it('receives the newer cloud amount together with its purchase state for the same item', async () => {
    const test = setup()
    const [base] = await test.readAccountItems()
    const before = { ...base, purchased: true, quantity: 3, unit: 'л' }
    test.readAccountItems.mockResolvedValue([before])
    test.readAccountItemVersions.mockResolvedValue([{ key: 'version', accountId, itemId, remoteListId: listId, version: 4 }])
    test.order.mockResolvedValue({ data: [{ id: itemId, list_id: listId, name: before.name,
      purchased: true, quantity: 2, unit: 'л', created_at: new Date(1).toISOString(), version: 5 }], error: null })

    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(1)
    expect(test.applyVersionedItemChanges).toHaveBeenCalledWith(accountId, 'groceries', listId, [
      { before, expectedVersion: 4, version: 5, after: { ...before, quantity: 2 } },
    ])
  })

  it('leaves a local pending edit in the existing conflict path', async () => {
    const test = setup([{ kind: 'cloud-update', operationId, itemId, localListId: 'groceries',
      remoteListId: listId, expectedVersion: 1,
      item: { id: itemId, listId: 'groceries', name: 'Молоко', purchased: false, createdAt: 1 },
    }])
    test.order.mockResolvedValue({ data: [{ id: itemId, list_id: listId, name: 'Молоко',
      purchased: true, quantity: 3, unit: 'л', created_at: new Date(1).toISOString(), version: 2 }], error: null })
    test.readAccountItemVersions.mockResolvedValue([{ key: 'version', accountId, itemId, remoteListId: listId, version: 1 }])

    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).resolves.toBe(0)
    expect(test.applyVersionedItemChanges).not.toHaveBeenCalled()
  })

  it('does not overwrite an unversioned local item', async () => {
    const test = setup()
    test.order.mockResolvedValue({ data: [{ id: itemId, list_id: listId, name: 'Молоко',
      purchased: true, created_at: new Date(1).toISOString(), version: 2 }], error: null })

    await expect(test.sync.importRemoteOnly({ reconcileNames: true })).rejects.toThrow('conflicting items')
    expect(test.applyVersionedItemChanges).not.toHaveBeenCalled()
  })
})
