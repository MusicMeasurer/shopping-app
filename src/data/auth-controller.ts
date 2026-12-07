import { beginSync, traceSync } from './sync-diagnostics'
import type { SignOutGuard } from './signout-guard'
import { accountIdFromSessionCandidate, type SessionCandidate } from './auth-scope'
import { transitionAuthView, type AuthView } from './auth-view'
import { markAuthStage } from './auth-flow-diagnostics'
import { invalidSession, withSessionDeadline, type SessionError } from './verified-account'

const signOutTimeoutMs = 12_000
const sessionTimeoutMs = 15_000
export interface AuthClient {
  getSession(): Promise<{ data: { session: SessionCandidate | null }; error: SessionError | null }>
  onAuthStateChange(callback: (event: string, session: SessionCandidate | null) => void): {
    data: { subscription: { unsubscribe(): void } }
  }
  signInWithPassword(credentials: { email: string; password: string }): Promise<{ error: { message: string } | null }>
  signOut(scope?: 'local'): Promise<{ error: { message: string } | null }>
}

/**
 * Adapter around Supabase Auth. No user ID may be supplied by the UI.
 * An auth event is only a local UI signal; Supabase RLS remains authoritative.
 */
export function createAuthController(client: AuthClient, onChange: (view: AuthView) => void, guard?: SignOutGuard, verifyIdentity?: (session: SessionCandidate) => Promise<string | null>, restoreOffline?: (session: SessionCandidate) => Promise<string | null>, onInvalidSession?: () => void, options: { automatic?: boolean; initialView?: AuthView; beforeInvalidation?: (account: string, isCurrent: () => boolean) => Promise<void> } = {}) {
  let active = true
  let generation = 0
  let pendingSignOut: ReturnType<AuthClient['signOut']> | undefined
  let signingOut = false
  let intentionallySignedOut = false
  let pendingRead: { generation: number; task: ReturnType<AuthClient['getSession']> } | undefined
  let initialization: { generation: number; task: Promise<void> } | undefined
  function readSession() {
    if (pendingRead?.generation === generation) return pendingRead.task
    const task = withSessionDeadline(traceSync('session-read', () => client.getSession(), {},
      result => !result.error && !!result.data.session)).finally(() => {
      if (pendingRead?.task === task) pendingRead = undefined
    })
    pendingRead = { generation, task }
    return task
  }
  let view: AuthView = options.initialView ?? { status: 'checking' }
  let automatic = options.automatic !== false
  let subscription: { unsubscribe(): void } | undefined
  // Share only a currently pending verification of the exact candidate in
  // this controller generation. No positive/negative result cache. Each
  // caller still independently checks its generation, guard and deadline.
  let pendingIdentity: { generation: number; id: string; token: string; expiresAt?: number; task: Promise<string | null> } | undefined
  function verifyCurrent(session: SessionCandidate, startedAt: number): Promise<string | null> {
    const id = accountIdFromSessionCandidate(session)
    if (!id || !verifyIdentity || !active || signingOut || guard?.isPending() || generation !== startedAt)
      return Promise.resolve(null)
    if (pendingIdentity?.generation === startedAt && pendingIdentity.id === id &&
        pendingIdentity.token === session.access_token && pendingIdentity.expiresAt === session.expires_at) {
      markAuthStage('identity_joined')
      return pendingIdentity.task
    }
    const task = withSessionDeadline(verifyIdentity(session)).finally(() => {
      if (pendingIdentity?.task === task) pendingIdentity = undefined
    })
    pendingIdentity = { generation: startedAt, id, token: session.access_token, expiresAt: session.expires_at, task }
    return task
  }
  const emit = (next: AuthView) => {
    if (!active) return
    view = next
    onChange(next)
  }
  function invalidateSession(isCurrent: () => boolean = () => true) {
    const account = view.status === 'account' || view.status === 'offline-account' ? view.accountId : null
    const startedAt = generation
    const invalidatedView = view
    const valid = () => active && generation === startedAt && view === invalidatedView &&
      !signingOut && !intentionallySignedOut && !guard?.isPending()
    onInvalidSession?.()
    const finish = () => { if (valid()) emit(transitionAuthView(view, { type: 'SESSION_INVALIDATED' })) }
    if (account && options.beforeInvalidation)
      return options.beforeInvalidation(account, () => isCurrent() && valid()).catch(() => {}).then(finish)
    finish()
  }
  async function restoreLocal(session: SessionCandidate, stillCurrent: () => boolean, unavailable: boolean) {
    const offlineId = restoreOffline ? await withSessionDeadline(restoreOffline(session)).catch(() => null) : null
    if (!stillCurrent()) return
    if (offlineId && offlineId === accountIdFromSessionCandidate(session))
      emit({ status: 'offline-account', accountId: offlineId })
    else if (unavailable && restoreOffline) emit({ status: 'unavailable' })
    else emit({ status: 'guest' })
  }
  async function resolveSession(session: SessionCandidate | null, startedAt: number, stillCurrent: () => boolean = () => true): Promise<string | undefined> {
    markAuthStage('identity_check')
    const valid = () => active && !signingOut && !intentionallySignedOut && !guard?.isPending() &&
      generation === startedAt && stillCurrent()
    if (!valid()) return
    if (!session) {
      if (view.status === 'account' || view.status === 'offline-account') await invalidateSession(valid)
      else emit({ status: 'guest' })
      return
    }
    const candidate = accountIdFromSessionCandidate(session)
    if (!verifyIdentity) {
      emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
      return candidate ?? undefined
    }
    const sameAccount = (view.status === 'account' || view.status === 'offline-account') && view.accountId === candidate
    if (!sameAccount && view.status !== 'unavailable') emit({ status: 'checking' })
    try {
      const verifiedId = await verifyCurrent(session, startedAt)
      if (!valid()) return
      if (verifiedId && verifiedId === candidate) {
        markAuthStage('identity_verified')
        emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
        return verifiedId
      }
      markAuthStage('identity_rejected')
      if (restoreOffline && typeof navigator !== 'undefined' && !navigator.onLine)
        await restoreLocal(session, valid, false)
      else await invalidateSession(valid)
    } catch (cause) {
      markAuthStage('identity_unavailable', cause)
      if (valid() && !sameAccount) await restoreLocal(session, valid, true)
    }
  }
  function subscribe() {
    subscription = client.onAuthStateChange((event, session) => {
    markAuthStage(event === 'SIGNED_OUT' || event === 'USER_DELETED' ? 'auth_event_signed_out' : 'auth_event')
    if (!automatic || !active || signingOut || guard?.isPending() || intentionallySignedOut) return
    if (event === 'INITIAL_SESSION' && verifyIdentity && initialization) return
    generation++
    if (event === 'SIGNED_OUT' || event === 'USER_DELETED') {
      const startedAt = generation
      if (view.status === 'account' || view.status === 'offline-account')
        void invalidateSession(() => active && generation === startedAt && !signingOut && !guard?.isPending())
      else emit(transitionAuthView(view, { type: 'SIGNED_OUT' }))
    } else {
      const startedAt = generation
      if (verifyIdentity) setTimeout(() => { if (automatic && active && generation === startedAt) void resolveSession(session, startedAt) }, 0)
      else void resolveSession(session, startedAt)
    }
    }).data.subscription
  }
  if (automatic) subscribe()
  function setAutomatic(enabled: boolean) {
    if (!active || automatic === enabled) return
    automatic = enabled
    generation++
    pendingIdentity = undefined
    if (enabled) subscribe()
    else { subscription?.unsubscribe(); subscription = undefined }
  }

  function initialize() {
    markAuthStage('initialize')
    if (guard?.isPending()) {
      emit({ status: 'checking' })
      return Promise.resolve()
    }
    if (!active || signingOut || intentionallySignedOut) return Promise.resolve()
    if (initialization?.generation === generation) return initialization.task
    const startedAt = generation
    let expired = false
    const valid = () => !expired && active && generation === startedAt && !signingOut && !guard?.isPending()
    const task = withSessionDeadline((async () => {
      const { data, error } = await readSession()
      if (!valid()) return
      if (error) {
        if (invalidSession(error)) { await invalidateSession(valid); return }
        throw error
      }
      await resolveSession(data.session, startedAt, valid)
    })()).catch(() => {
      if (valid() && view.status !== 'account' && view.status !== 'offline-account') emit({ status: 'unavailable' })
      expired = true
    }).finally(() => {
      if (initialization?.task === task) initialization = undefined
    })
    initialization = { generation: startedAt, task }
    return task
  }

  /**
   * A successful Auth response is not the same as a confirmed workspace.
   * Reconcile explicitly instead of relying on a later onAuthStateChange
   * callback: Safari may deliver INITIAL_SESSION/refresh events out of order.
   * Each retry verifies the actual saved session with the Auth server;
   * never display account data based solely on cached getSession().
   */
  async function confirmSession(expectedAccountId?: string): Promise<string> {
    markAuthStage('session_recheck')
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!active || signingOut || guard?.isPending())
        throw new Error('Вход прерван сменой сессии.')
      const startedAt = generation
      const { data, error } = await readSession()
      if (error) throw new Error(error.message)
      const session = data.session
      const accountId = accountIdFromSessionCandidate(session)
      if (!session || !accountId || (expectedAccountId && accountId !== expectedAccountId)) {
        markAuthStage('session_interrupted')
        throw new Error('Не удалось подтвердить сессию после входа. Повторите вход.')
      }
      let verifiedId: string | null
      try {
        if (generation !== startedAt) continue
        verifiedId = verifyIdentity ? await verifyCurrent(session, startedAt) : accountId
      } catch (cause) {
        markAuthStage('identity_unavailable', cause)
        throw cause
      }
      if (!active || signingOut || guard?.isPending())
        throw new Error('Вход прерван сменой сессии.')
      if (generation !== startedAt) {
        // Another Auth event superseded our candidate while checking it.
        // Never publish stale credentials; re-read the current session.
        continue
      }
      if (verifiedId !== accountId || accountIdFromSessionCandidate(session) !== accountId) {
        markAuthStage('identity_rejected')
        throw new Error('Не удалось проверить аккаунт на сервере. Повторите вход.')
      }
      markAuthStage('session_confirmed')
      intentionallySignedOut = false
      emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
      return accountId
    }
    markAuthStage('session_interrupted')
    throw new Error('Сессия изменилась во время входа. Повторите вход.')
  }

  // Unlike initialize(), a recovery caller needs proof that THIS attempt
  // verified the expected account. A retained workspace is not that proof.
  // Bound the whole check, including SDK storage-lock waits; late results
  // cannot publish a view or authorize queue processing.
  async function recheckSession(expectedAccountId: string, isCurrent: () => boolean = () => true,
    onProof?: (stillVerified: () => boolean) => void): Promise<boolean> {
    const finish = beginSync('session')
    let proof: (() => boolean) | undefined
    let expired = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const valid = () => !expired && active && !signingOut && !intentionallySignedOut && !guard?.isPending() && isCurrent()
    const verify = async () => {
      for (let attempt = 0; attempt < 3 && valid(); attempt++) {
        const startedAt = generation
        const { data, error } = await readSession()
        if (!valid()) return false
        if (generation !== startedAt) continue
        if (error) {
          if (invalidSession(error)) await invalidateSession(valid)
          return false
        }
        if (accountIdFromSessionCandidate(data.session) !== expectedAccountId) {
          // The old workspace must close, but its scope guard must not cancel
          // the normal verification of a genuinely different saved session.
          await invalidateSession(valid)
          if (valid() && accountIdFromSessionCandidate(data.session)) void initialize()
          return false
        }
        const confirmed = await resolveSession(data.session, startedAt, valid)
        if (!valid()) return false
        if (generation !== startedAt) continue
        if (confirmed === expectedAccountId && verifyIdentity && data.session?.expires_at !== undefined) {
          // A short-lived admission proof, never a stored authorization cache.
          // It is bound to the exact observed session generation and caller scope.
          const until = Math.min(data.session.expires_at * 1000, Date.now() + sessionTimeoutMs)
          proof = () => active && automatic && !signingOut && !intentionallySignedOut && !guard?.isPending() &&
            generation === startedAt && view.status === 'account' && view.accountId === expectedAccountId &&
            Date.now() < until && isCurrent()
        }
        return confirmed === expectedAccountId
      }
      return false
    }
    try {
      const result = await Promise.race([
        verify(),
        new Promise<boolean>(resolve => { timeout = setTimeout(() => {
          expired = true
          resolve(false)
        }, sessionTimeoutMs) }),
      ])
      finish(expired ? 'timeout' : result ? 'ok' : 'rejected')
      if (result && proof?.()) onProof?.(proof)
      return result
    } catch {
      finish('error')
      return false
    } finally {
      expired = true
      clearTimeout(timeout)
    }
  }

  return {
    initialize,
    setAutomatic,
    status: () => view.status,
    confirmSession,
    recheckSession,
    async signIn(email: string, password: string) {
      markAuthStage('credentials_requested')
      const { error } = await client.signInWithPassword({ email, password })
      if (error) {
        markAuthStage('credentials_rejected', error)
        throw error
      }
      markAuthStage('credentials_accepted')
      await confirmSession()
    },
    async signOut(scope?: 'local', onSuccess?: () => void) {
      markAuthStage(scope === 'local' ? 'signout_local_requested' : 'signout_requested')
      // Hide account data before the remote sign-out request.
      if (signingOut) return
      signingOut = true
      intentionallySignedOut = true
      generation++
      pendingIdentity = undefined
      emit({ status: 'checking' })
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        guard?.markPending()
        if (!pendingSignOut) {
          const attempt = (scope ? client.signOut(scope) : client.signOut()).then(result => {
            // A late success must still unlock the hidden workspace, even after
            // the UI deadline or while a second attempt is in flight.
            markAuthStage(result.error ? 'signout_sdk_error' : 'signout_sdk_success', result.error)
            if (!result.error && active) {
              guard?.clear()
              // Notify the UI even if its 12-second wait already timed out.
              // The original attempt can still complete after the caller rejected.
              onSuccess?.()
              emit({ status: 'guest' })
            }
            return result
          }).finally(() => {
            if (pendingSignOut === attempt) pendingSignOut = undefined
          })
          pendingSignOut = attempt
        }
        const attempt = pendingSignOut
        let timedOut = false
        try {
          const { error } = await Promise.race([
            attempt,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                timedOut = true
                markAuthStage('signout_timeout')
                reject(new Error('Sign-out timed out'))
              }, signOutTimeoutMs)
            }),
          ])
          if (error) throw new Error(error.message)
        } catch (error) {
          // A permanently stalled request must not block every future Retry.
          // The persisted guard stays set until some attempt succeeds.
          if (timedOut && pendingSignOut === attempt) pendingSignOut = undefined
          if (!timedOut) markAuthStage('signout_failed', error)
          throw error
        }
      } finally {
        clearTimeout(timeout)
        signingOut = false
      }
    },
    dispose() {
      active = false
      pendingIdentity = undefined
      subscription?.unsubscribe()
    },
  }
}
