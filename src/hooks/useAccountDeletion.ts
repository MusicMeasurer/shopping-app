import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createCloudClient } from '../data/cloud-client'
import { accountDeletionApi, type DeletionStatus, deletionCheckDelay } from '../data/account-deletion'
import type { Storage } from '../data/storage'

const alwaysPermitted = () => true
type CheckResult = DeletionStatus | 'unavailable'
export function useAccountDeletion(client: SupabaseClient | null, storage: Storage, permits = alwaysPermitted) {
  const api = useMemo(() => {
    if (!client) return null
    const installationClient = createCloudClient(undefined, undefined, 'installation')
    return installationClient ? accountDeletionApi(client, installationClient) : null
  }, [client])
  const [booting, setBooting] = useState(!!api)
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set())
  const [revision, setRevision] = useState(0)
  const [activeRemoved, setActiveRemoved] = useState(false)
  const [cleanupError, setCleanupError] = useState(false)
  const cleaning = useRef(new Map<string, Promise<void>>())
  const checking = useRef(new Map<string, { task: Promise<CheckResult>; current: () => boolean }>())
  const failedChecks = useRef(new Map<string, number>())
  const channel = useRef<BroadcastChannel>(null)

  const remove = useCallback((account: string) => {
    const running = cleaning.current.get(account)
    if (running) return running
    setDeleted(previous => previous.has(account) ? previous : new Set([...previous, account]))
    const task = (async () => {
      try {
        await storage.rememberDeletedAccount(account)
        const profiles = await storage.readLocalProfiles()
        if (profiles?.profiles.some(profile => profile.id === profiles.activeProfileId && profile.cloudAccountId === account))
          setActiveRemoved(true)
        channel.current?.postMessage(account)
        await storage.purgeDeletedAccount(account)
        try {
          for (const field of ['card-size', 'list', 'archive'])
            localStorage.removeItem('shopping-workspace:' + account + ':' + field)
        } catch { /* unavailable storage cannot expose a workspace */ }
        channel.current?.postMessage(account)
        setRevision(value => value + 1)
        setCleanupError(false)
      } catch {
        setCleanupError(true)
      }
    })().finally(() => cleaning.current.delete(account))
    cleaning.current.set(account, task)
    return task
  }, [storage])

  const markConfirmed = useCallback(async (account: string, isCurrent = alwaysPermitted, at = Date.now()) => {
    if (!api || !isCurrent()) return
    failedChecks.current.delete(account)
    await storage.recordAccountDeletionConfirmation(account, at, isCurrent).catch(() => {})
  }, [api, storage])

  // Only an explicitly named UUID may be queried. A failed result is never a
  // deletion marker or a successful 24h timestamp. Old confirmed responses
  // may still finish their own local cleanup after switching workspaces.
  const checkStatus = useCallback((account: string, isCurrent = alwaysPermitted, force = true): Promise<CheckResult> => {
    const allowed = () => navigator.onLine && permits() && isCurrent()
    const previous = checking.current.get(account)
    // A previous activation's still-pending positive status is not a
    // confirmation for this activation (including A→local→A).
    if (previous?.current() && allowed()) return previous.task
    const task = (async (): Promise<CheckResult> => {
      if (await storage.isDeletedAccount(account)) {
        await remove(account)
        return 'deleted'
      }
      if (!api || !allowed()) return 'unavailable'
      const failedAt = failedChecks.current.get(account)
      if (!force && failedAt !== undefined && Date.now() >= failedAt && Date.now() - failedAt < 60_000)
        return 'unavailable'
      const identity = await storage.readInstallationIdentity()
      if (!allowed()) return 'unavailable'
      const status = await api.status(account, identity).catch(() => 'unavailable' as const)
      if (status === 'deleted') await remove(account)
      else if (status === 'active') await markConfirmed(account, allowed)
      else if (allowed()) failedChecks.current.set(account, Date.now())
      return status === 'deleted' || allowed() ? status : 'unavailable'
    })().catch(() => 'unavailable' as const).finally(() => {
      if (checking.current.get(account)?.task === task) checking.current.delete(account)
    })
    checking.current.set(account, { task, current: allowed })
    return task
  }, [api, remove, storage, permits, markConfirmed])

  const check = useCallback(async (account: string, isCurrent = alwaysPermitted, force = true) =>
    await checkStatus(account, isCurrent, force) === 'deleted', [checkStatus])

  // Restore known local deletion barriers regardless of network/mode. No
  // server sweep, acknowledgment, or query for an inactive UUID.
  const sweep = useCallback(async () => {
    const markers = await storage.readAccountDeletions()
    if (markers.length) setDeleted(previous => new Set([...previous, ...markers.map(row => row.accountId)]))
    await Promise.allSettled(markers.filter(marker => !marker.purged).map(row => remove(row.accountId)))
  }, [remove, storage])

  useEffect(() => {
    let active = true
    void sweep().catch(() => setCleanupError(true)).finally(() => {
      if (active) setBooting(false)
    })
    return () => { active = false }
  }, [sweep])

  useEffect(() => {
    // These are strictly local retries of already confirmed markers.
    const resume = () => { if (document.visibilityState === 'visible') void sweep().catch(() => setCleanupError(true)) }
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => { window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume) }
  }, [sweep])

  useEffect(() => {
    if (!api || typeof BroadcastChannel === 'undefined') return
    const connection = new BroadcastChannel('shopping-account-deletions')
    channel.current = connection
    connection.onmessage = event => {
      if (typeof event.data !== 'string') return
      const account = event.data
      void storage.isDeletedAccount(account).then(confirmed => {
        if (!confirmed) return
        setDeleted(previous => previous.has(account) ? previous : new Set([...previous, account]))
        setRevision(value => value + 1)
      }).catch(() => {})
    }
    return () => { channel.current = null; connection.close() }
  }, [api, storage])

  // Only the active foreground account gets a watcher. Joining a channel is
  // not a deletion signal. The 24h timer wakes the existing recovery owner,
  // rather than performing an independent network poll.
  const watch = useCallback((account: string, onDue: () => void) => {
    if (!client || !api || !permits()) return
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const allowed = () => !closed && permits()
    const schedule = async () => {
      const confirmed = await storage.readAccountDeletionConfirmation(account).catch(() => undefined)
      if (!allowed()) return
      const delay = deletionCheckDelay(confirmed, Date.now())
      timer = setTimeout(() => {
        if (!allowed()) return
        void storage.readAccountDeletionConfirmation(account).then(at => {
          if (allowed() && deletionCheckDelay(at, Date.now()) === 0 && navigator.onLine) onDue()
        }).catch(() => {}).finally(() => { if (allowed()) void schedule() })
      }, delay || 60_000)
    }
    void schedule()
    const subscription = client.channel('account-deletion:' + account, { config: { private: true } })
      .on('broadcast', { event: 'account_deleted' }, () => { if (allowed()) void check(account, allowed) })
      .subscribe()
    return () => { closed = true; clearTimeout(timer); void client.removeChannel(subscription) }
  }, [api, check, client, permits, storage])

  return { api, booting, deleted, revision, activeRemoved, clearActiveRemoved: () => setActiveRemoved(false), cleanupError,
    check, checkStatus, markConfirmed, remove, sweep, watch }
}
