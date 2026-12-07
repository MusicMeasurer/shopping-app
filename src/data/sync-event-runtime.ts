import { traceSync } from './sync-diagnostics'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Storage } from './storage'
import { pullAccountFeed } from './account-feed'
import { readSyncEventPage } from './sync-event-feed'

const unsupported = new WeakSet<object>()
type FeedStorage = Pick<Storage, 'readAccountFeedPosition' | 'readAccountSemanticState' | 'applyAccountFeed'>

/** Use one feed, never v1 and v2 together. Missing RPC is the only fallback.
 * At most two fixed batches per invocation; the existing scheduler handles
 * later batches. A verified page advances the cursor with its evidence and
 * saved boundary, but never presents an incomplete batch. */
export async function pullSemanticAccountFeed(client: Pick<SupabaseClient, 'rpc'>,
  storage: FeedStorage, accountId: string, isActive: () => boolean, onRequest: () => void = () => {}, strict = false,
  onCaughtUp?: (position: string) => void): Promise<boolean> {
  if (!strict && unsupported.has(client)) return pullAccountFeed(client, storage, accountId, isActive, onRequest, onCaughtUp)
  for (let count = 0; count < 2;) {
    const expected = await storage.readAccountFeedPosition(accountId)
    const saved = await storage.readAccountSemanticState(accountId)
    const bound = saved?.evidence?.position === expected ? saved?.batchThrough : undefined
    const observedHead = bound ? saved?.observedHead : undefined
    const batch = await traceSync('feed-read', () => readSyncEventPage(client, accountId, expected, isActive, onRequest, bound, observedHead))
    if (batch.kind === 'unsupported') {
      if (strict) return false
      unsupported.add(client)
      if (expected === undefined) return false
      return pullAccountFeed(client, storage, accountId, isActive, onRequest, onCaughtUp)
    }
    const next = batch.kind === 'snapshot' ? batch.position : batch.through
    const changes = batch.kind === 'snapshot' ? batch.changes : batch.events.map(event => event.change)
    if (!isActive()) throw new Error('Account changed during feed synchronization')
    if (!await traceSync('feed-store', () => storage.applyAccountFeed(accountId, expected, next, changes, batch.kind === 'snapshot', isActive, batch), { count: changes.length }, result => result)) return true
    if (batch.kind === 'snapshot' || batch.head === batch.through) {
      if (onCaughtUp && isActive()) onCaughtUp(next)
      return true
    }
    if (!batch.batchThrough) count++
  }
  return true
}

/** Working builds on the pinned test lab exercise v2. Other installations
 * retain the existing contract until explicitly enabled at release. */
export const workspaceSemanticFeedEnabled = import.meta.env.VITE_SYNC_EVENTS === 'true' ||
  import.meta.env.VITE_SUPABASE_URL === 'https://gmrqeubhotjpmtwokfeq.supabase.co'
