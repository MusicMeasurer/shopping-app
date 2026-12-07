import { beginSync, traceSync } from './sync-diagnostics'
import type { SignOutGuard } from './signout-guard'
import { accountIdFromSessionCandidate, type SessionCandidate } from './auth-scope'
import { transitionAuthView, type AuthView } from './auth-view'
import { markAuthStage } from './auth-flow-diagnostics'
import { invalidSession, withSessionDeadline, withSessionBudget, SessionTimeout, SessionInterrupted, sessionTimeoutMs, type SessionError, type OnSessionTimeout, type VerifiedUser } from './verified-account'

const signOutTimeoutMs = 12_000
type Identity = string | VerifiedUser | null
const identityId = (value: Identity) => typeof value === 'string' ? value : value?.id ?? null
const snapshotSession = (session: SessionCandidate): SessionCandidate => ({
  user: {id: session.user.id}, access_token: session.access_token, expires_at: session.expires_at,
})
export type SessionProof = { current: () => boolean; matchesSession: () => Promise<boolean> }
export type PreparationIdentity = SessionProof & { user: VerifiedUser }
type InternalProof = SessionProof & { matchesCandidate: (session: SessionCandidate | null) => boolean; promote: () => boolean }
type InternalPreparationIdentity = PreparationIdentity & InternalProof
export interface AuthClient {
  getSession(isCurrent?: () => boolean): Promise<{ data: { session: SessionCandidate | null }; error: SessionError | null }>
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
export function createAuthController(client: AuthClient, onChange: (view: AuthView) => void, guard?: SignOutGuard, verifyIdentity?: (session: SessionCandidate, isCurrent?: () => boolean) => Promise<Identity>, restoreOffline?: (session: SessionCandidate) => Promise<string | null>, onInvalidSession?: () => void, options: { automatic?: boolean; initialView?: AuthView; savedAccount?: () => string | null; beforeInvalidation?: (account: string, isCurrent: () => boolean) => Promise<void> } = {}) {
  let active = true
  let generation = 0
  // Auth notifications may supersede candidates within a check; explicit
  // intent changes are different and may not be retried by an old check.
  let intent = 0
  let logoutIntent = 0
  let proofEpoch = 0
  let preparationIdentity: InternalPreparationIdentity | undefined
  let pendingSignOut: ReturnType<AuthClient['signOut']> | undefined
  let signingOut = false
  let intentionallySignedOut = false
  let pendingRead: { generation: number; task: ReturnType<AuthClient['getSession']>; current: () => boolean } | undefined
  let initialization: { generation: number; task: Promise<void> } | undefined
  function readSession(current: () => boolean = () => true) {
    if (pendingRead?.generation === generation && pendingRead.current()) return pendingRead.task
    const startedAt = generation
    let live = current
    const task = withSessionBudget(stageCurrent => {
      live = stageCurrent
      if (!live()) throw new SessionInterrupted()
      return traceSync('session-read', () => client.getSession(() => live() && generation === startedAt), {},
        result => !result.error && !!result.data.session)
    }, current).finally(() => {
      if (pendingRead?.task === task) pendingRead = undefined
    })
    pendingRead = { generation, task, current: live }
    return task
  }
  let view: AuthView = options.initialView ?? { status: 'checking' }
  let automatic = options.automatic !== false
  let subscription: { unsubscribe(): void } | undefined
  // Share only a currently pending verification of the exact candidate in
  // this controller generation. No positive/negative result cache. Each
  // caller still independently checks its generation, guard and deadline.
  let pendingIdentity: { generation: number; id: string; token: string; expiresAt?: number; task: Promise<Identity>; current: () => boolean } | undefined
  function verifyCurrent(session: SessionCandidate, startedAt: number, current: () => boolean = () => true): Promise<Identity> {
    const id = accountIdFromSessionCandidate(session)
    if (!id || !verifyIdentity || !active || signingOut || guard?.isPending() || generation !== startedAt)
      return Promise.resolve(null)
    if (pendingIdentity?.generation === startedAt && pendingIdentity.id === id &&
        pendingIdentity.token === session.access_token && pendingIdentity.expiresAt === session.expires_at && pendingIdentity.current()) {
      markAuthStage('identity_joined')
      return pendingIdentity.task
    }
    proofEpoch++
    let live = current
    const task = withSessionBudget(stageCurrent => {
      live = stageCurrent
      if (!live()) throw new SessionInterrupted()
      return verifyIdentity(session, () => live() && generation === startedAt)
    }, current).finally(() => {
      if (pendingIdentity?.task === task) pendingIdentity = undefined
    })
    pendingIdentity = { generation: startedAt, id, token: session.access_token, expiresAt: session.expires_at, task, current: live }
    return task
  }
  // This is a bounded handoff within an explicit cycle, not an Auth cache.
  // Local SDK session reads are equality guards, never evidence of identity.
  function makeProof(session: SessionCandidate, startedAt: number, isCurrent: () => boolean = () => true, explicitActivation = false): InternalProof {
    const epoch = proofEpoch, startedIntent = intent
    const account = accountIdFromSessionCandidate(session)
    const end = performance.now() + sessionTimeoutMs
    const token = session.access_token, expiresAt = session.expires_at
    const expiry = (expiresAt ?? 0) * 1000
    let closed = false
    // Only the exact intentional dormant→active transition may carry an
    // explicit confirmation across a controller generation change.
    let dormant = explicitActivation && !automatic
    let boundGeneration = startedAt
    const current = () => {
      if (!closed && (!active || (dormant ? automatic : !automatic) || signingOut || intentionallySignedOut || guard?.isPending() ||
          generation !== boundGeneration || intent !== startedIntent || epoch !== proofEpoch ||
          view.status !== 'account' || view.accountId !== account ||
          performance.now() >= end || Date.now() >= expiry || !isCurrent())) closed = true
      return !closed
    }
    const matchesCandidate = (candidate: SessionCandidate | null) =>
      accountIdFromSessionCandidate(candidate) === account && candidate?.access_token === token && candidate?.expires_at === expiresAt
    const matchesSession = async () => {
      if (!current()) return false
      try {
        const { data, error } = await readSession(current)
        const matches = current() && !error && matchesCandidate(data.session)
        if (!matches) closed = true
        return matches
      } catch { closed = true; return false }
    }
    const promote = () => {
      if (!dormant || !current()) return false
      dormant = false
      boundGeneration = generation + 1
      return true
    }
    return { current, matchesSession, matchesCandidate, promote }
  }
  function offerPreparationIdentity(session: SessionCandidate, startedAt: number, identity: Identity,
    scope: () => boolean = () => true, explicitActivation = false) {
    if (!identity || typeof identity !== 'object' || session.expires_at === undefined) return
    preparationIdentity = { ...makeProof(session, startedAt, scope, explicitActivation), user: Object.freeze({...identity}) }
    markAuthStage('startup_proof', {code: explicitActivation ? 'explicit_issued' : 'issued'})
  }
  const emit = (next: AuthView) => {
    if (!active) return
    view = next
    onChange(next)
  }
  function invalidateSession(isCurrent: () => boolean = () => true, onTimeout?: OnSessionTimeout) {
    const account = view.status === 'account' || view.status === 'offline-account' ? view.accountId : null
    const startedAt = generation
    const invalidatedView = view
    const valid = () => active && generation === startedAt && view === invalidatedView &&
      !signingOut && !intentionallySignedOut && !guard?.isPending()
    if (!isCurrent() || !valid()) return
    proofEpoch++
    preparationIdentity = undefined
    const finish = () => { if (valid()) emit(transitionAuthView(view, { type: 'SESSION_INVALIDATED' })) }
    onTimeout?.(finish)
    onInvalidSession?.()
    if (account && options.beforeInvalidation)
      return options.beforeInvalidation(account, () => isCurrent() && valid()).catch(() => {}).then(() => { if (isCurrent()) finish() })
    if (isCurrent()) finish()
  }
  async function restoreLocal(session: SessionCandidate, stillCurrent: () => boolean, unavailable: boolean) {
    const offlineId = restoreOffline ? await withSessionDeadline(restoreOffline(session)).catch(() => null) : null
    if (!stillCurrent()) return
    if (offlineId && offlineId === accountIdFromSessionCandidate(session))
      emit({ status: 'offline-account', accountId: offlineId })
    else if (unavailable && restoreOffline) emit({ status: 'unavailable' })
    else emit({ status: 'guest' })
  }
  async function resolveSession(session: SessionCandidate | null, startedAt: number, stillCurrent: () => boolean = () => true, onTimeout?: OnSessionTimeout,
    prepare = false, onIdentity?: (identity: VerifiedUser) => void): Promise<string | undefined> {
    markAuthStage('identity_check')
    const valid = () => active && !signingOut && !intentionallySignedOut && !guard?.isPending() &&
      generation === startedAt && stillCurrent()
    if (!valid()) return
    if (!session) {
      if (view.status === 'account' || view.status === 'offline-account') await invalidateSession(valid, onTimeout)
      else emit({ status: 'guest' })
      return
    }
    const candidate = accountIdFromSessionCandidate(session)
    if (candidate) session = snapshotSession(session)
    if (!verifyIdentity) {
      emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
      return candidate ?? undefined
    }
    const sameAccount = (view.status === 'account' || view.status === 'offline-account') && view.accountId === candidate
    const needsPreparation = prepare && automatic && (view.status !== 'account' || !sameAccount)
    if (!sameAccount && view.status !== 'unavailable') emit({ status: 'checking' })
    try {
      const identity = await verifyCurrent(session, startedAt, valid)
      const verifiedId = identityId(identity)
      if (!valid()) return
      if (verifiedId && verifiedId === candidate) {
        markAuthStage('identity_verified')
        if (needsPreparation) offerPreparationIdentity(session, startedAt, identity)
        emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
        if (identity && typeof identity === 'object') onIdentity?.(identity)
        return verifiedId
      }
      markAuthStage('identity_rejected')
      if (restoreOffline && typeof navigator !== 'undefined' && !navigator.onLine)
        await restoreLocal(session, valid, false)
      else await invalidateSession(valid, onTimeout)
    } catch (cause) {
      markAuthStage('identity_unavailable', cause)
      if (valid() && !sameAccount) await restoreLocal(session, valid, true)
      throw cause
    }
  }
  function subscribe(initialEcho?: InternalPreparationIdentity) {
    subscription = client.onAuthStateChange((event, session) => {
    markAuthStage(event === 'SIGNED_OUT' || event === 'USER_DELETED' ? 'auth_event_signed_out' : 'auth_event')
    if (!automatic || !active || signingOut || guard?.isPending() || intentionallySignedOut) return
    // The SDK emits INITIAL_SESSION when resubscribing. Ignore only the
    // first echo of the exact still-current server-confirmed activation.
    // Every different candidate or real Auth event still invalidates it.
    const echo = initialEcho
    initialEcho = undefined
    if (event === 'INITIAL_SESSION' && echo?.current() && echo.matchesCandidate(session)) {
      markAuthStage('startup_proof', {code:'initial_echo'})
      return
    }
    if (event === 'INITIAL_SESSION' && verifyIdentity && initialization) return
    generation++
    preparationIdentity = undefined
    if (event === 'SIGNED_OUT' || event === 'USER_DELETED') {
      const startedAt = generation
      if (view.status === 'account' || view.status === 'offline-account')
        void withSessionBudget(async (current, onTimeout) => { await invalidateSession(current, onTimeout) },
          () => active && automatic && generation === startedAt && !signingOut && !guard?.isPending()).catch(() => {})
      else emit(transitionAuthView(view, { type: 'SIGNED_OUT' }))
    } else {
      const startedAt = generation
      if (verifyIdentity) setTimeout(() => { if (automatic && active && generation === startedAt) void withSessionBudget((current, onTimeout) => resolveSession(session, startedAt, current, onTimeout, true),
        () => active && automatic && generation === startedAt && !signingOut && !guard?.isPending()).catch(() => {}) }, 0)
      else void resolveSession(session, startedAt)
    }
    }).data.subscription
  }
  if (automatic) subscribe()
  function setAutomatic(enabled: boolean) {
    if (!active || automatic === enabled) return
    const promoted = enabled && preparationIdentity?.promote() ? preparationIdentity : undefined
    automatic = enabled
    generation++
    if (!enabled) { intent++; preparationIdentity = undefined }
    else if (!promoted) preparationIdentity = undefined
    pendingIdentity = undefined
    if (enabled) subscribe(promoted)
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
    // A second initialization wake may arrive before React consumes the
    // initial result. The one-shot proof is still checked against the exact
    // current SDK session before profile preparation; don't revoke it merely
    // for a duplicate wake of the same startup.
    if (preparationIdentity?.current()) return Promise.resolve()
    proofEpoch++
    const startedAt = generation
    const valid = () => active && generation === startedAt && !signingOut && !guard?.isPending()
    const task = withSessionBudget(async (current, onTimeout) => {
      const { data, error } = await readSession(current)
      if (!current()) return
      if (error) {
        if (invalidSession(error)) { await invalidateSession(current, onTimeout); return }
        throw error
      }
      await resolveSession(data.session, startedAt, current, onTimeout, true)
    }, valid).catch(cause => {
      if (valid()) {
        markAuthStage('identity_unavailable', cause)
        if (view.status !== 'account' && view.status !== 'offline-account') emit({ status: 'unavailable' })
      }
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
  async function confirmSession(expectedAccountId?: string, isCurrent: () => boolean = () => true,
    preparationScope?: () => boolean): Promise<string> {
    markAuthStage('session_recheck')
    proofEpoch++
    preparationIdentity = undefined
    const startedIntent = intent
    const valid = () => active && intent === startedIntent && !signingOut && !guard?.isPending() && isCurrent()
    return withSessionBudget(async current => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!current())
        throw new Error('Вход прерван сменой сессии.')
      const startedAt = generation
      const result = await readSession(current).catch(cause => {
        if (current() && generation !== startedAt) return undefined
        throw cause
      })
      if (!current()) throw new SessionInterrupted()
      if (!result || generation !== startedAt) continue
      const { data, error } = result
      if (error) throw error
      const session = data.session && snapshotSession(data.session)
      const accountId = accountIdFromSessionCandidate(session)
      if (!session || !accountId || (expectedAccountId && accountId !== expectedAccountId)) {
        markAuthStage('session_interrupted')
        throw new Error('Не удалось подтвердить сессию после входа. Повторите вход.')
      }
      let identity: Identity
      try {
        if (generation !== startedAt) continue
        identity = verifyIdentity ? await verifyCurrent(session, startedAt, current) : accountId
      } catch (cause) {
        if (current() && generation !== startedAt) continue
        throw cause
      }
      if (!current())
        throw new Error('Вход прерван сменой сессии.')
      if (generation !== startedAt) {
        // Another Auth event superseded our candidate while checking it.
        // Never publish stale credentials; re-read the current session.
        continue
      }
      if (identityId(identity) !== accountId || accountIdFromSessionCandidate(session) !== accountId) {
        markAuthStage('identity_rejected')
        throw new Error('Не удалось проверить аккаунт на сервере. Повторите вход.')
      }
      markAuthStage('session_confirmed')
      intentionallySignedOut = false
      emit(transitionAuthView(view, { type: 'SESSION_RESOLVED', session }))
      if (preparationScope && !automatic && preparationScope())
        offerPreparationIdentity(session, startedAt, identity, preparationScope, true)
      return accountId
    }
    markAuthStage('session_interrupted')
    throw new Error('Сессия изменилась во время входа. Повторите вход.')
    }, valid).catch(cause => { markAuthStage('identity_unavailable', cause); throw cause })
  }

  // Unlike initialize(), a recovery caller needs proof that THIS attempt
  // verified the expected account. A retained workspace is not that proof.
  // Bound the whole check, including SDK storage-lock waits; late results
  // cannot publish a view or authorize queue processing.
  async function recheckSession(expectedAccountId: string, isCurrent: () => boolean = () => true,
    onProof?: (stillVerified: () => boolean, matchesSession: () => Promise<boolean>, user?: VerifiedUser) => void): Promise<boolean> {
    const finish = beginSync('session')
    let proof: SessionProof | undefined
    let proofUser: VerifiedUser | undefined
    proofEpoch++
    preparationIdentity = undefined
    const startedIntent = intent
    const scope = () => active && intent === startedIntent && !signingOut && !intentionallySignedOut && !guard?.isPending() && isCurrent()
    const verify = async (valid: () => boolean, onTimeout: OnSessionTimeout) => {
      for (let attempt = 0; attempt < 3 && valid(); attempt++) {
        const startedAt = generation
        const result = await readSession(valid).catch(cause => {
          if (valid() && generation !== startedAt) return undefined
          throw cause
        })
        if (!valid()) return false
        if (!result || generation !== startedAt) continue
        const { data, error } = result
        if (error) {
          if (invalidSession(error)) await invalidateSession(valid, onTimeout)
          else throw error
          return false
        }
        if (accountIdFromSessionCandidate(data.session) !== expectedAccountId) {
          // The old workspace must close, but its scope guard must not cancel
          // the normal verification of a genuinely different saved session.
          await invalidateSession(valid, onTimeout)
          if (valid() && accountIdFromSessionCandidate(data.session)) void initialize()
          return false
        }
        const candidateSession = data.session && snapshotSession(data.session)
        let identity: VerifiedUser | undefined
        const confirmed = await resolveSession(candidateSession, startedAt, valid, onTimeout, false,
          value => { identity = value }).catch(cause => {
          if (valid() && generation !== startedAt) return undefined
          throw cause
        })
        if (!valid()) return false
        if (generation !== startedAt) continue
        if (confirmed === expectedAccountId && verifyIdentity && candidateSession?.expires_at !== undefined) {
          // A short-lived admission proof, never a stored authorization cache.
          // It is bound to the exact observed session generation and caller scope.
          proof = makeProof(candidateSession, startedAt, isCurrent)
          proofUser = identity
        }
        return confirmed === expectedAccountId
      }
      return false
    }
    try {
      const result = await withSessionBudget(verify, scope)
      finish(result ? 'ok' : 'rejected')
      if (result && proof?.current()) onProof?.(proof.current, proof.matchesSession, proofUser)
      return result
    } catch (cause) {
      finish(cause instanceof SessionTimeout ? 'timeout' : cause instanceof SessionInterrupted ? 'cancelled' : 'error')
      return false
    }
  }

  function canActivateSavedCopy(account: string) {
    if (!active || automatic || signingOut || intentionallySignedOut || guard?.isPending()) return false
    const candidate = options.savedAccount?.()
    if (candidate) return candidate === account
    return (view.status === 'account' || view.status === 'offline-account') && view.accountId === account
  }
  return {
    initialize,
    takePreparationIdentity(account: string) {
      const identity = preparationIdentity
      preparationIdentity = undefined
        const usable = automatic && identity?.user.id === account && identity.current()
      markAuthStage('startup_proof', {code: usable ? 'taken' : identity ? 'invalid' : 'absent'})
      return usable ? identity : undefined
    },
    setAutomatic,
    // Restore UI intent without claiming a fresh server identity. A cold
    // dormant controller can use a matching persisted session hint as well.
    canActivateSavedCopy,
    activateSavedCopy(account: string) {
      if (!canActivateSavedCopy(account)) return false
      generation++; intent++; proofEpoch++
      preparationIdentity = undefined
      emit({status:'offline-account',accountId:account})
      return true
    },
    status: () => view.status,
    // Invalidation-only guard for an already admitted archive operation.
    // This does not establish server identity or replace a fresh check.
    captureSessionScope(account: string) {
      const startedGeneration = generation, startedIntent = intent
      return () => active && automatic && !signingOut && !intentionallySignedOut && !guard?.isPending() &&
        generation === startedGeneration && intent === startedIntent && view.status === 'account' && view.accountId === account
    },
    confirmSession,
    recheckSession,
    async signIn(email: string, password: string, isCurrent: () => boolean = () => true,
      preparationScope?: () => boolean) {
      const startedIntent = ++intent
      const valid = () => active && intent === startedIntent && !signingOut && !guard?.isPending() && isCurrent()
      if (!valid()) throw new SessionInterrupted()
      markAuthStage('credentials_requested')
      // Password transport remains independently bounded; SDK lock waits
      // cannot keep the explicit action blocked forever.
      await withSessionBudget(async current => {
        const { error } = await client.signInWithPassword({ email, password })
        if (!current()) throw new SessionInterrupted()
        if (error) { markAuthStage('credentials_rejected', error); throw error }
        markAuthStage('credentials_accepted')
        await confirmSession(undefined, current, preparationScope)
      }, valid)
    },
    async signOut(scope?: 'local', onSuccess?: () => void) {
      markAuthStage(scope === 'local' ? 'signout_local_requested' : 'signout_requested')
      // Hide account data before the remote sign-out request.
      if (signingOut) return
      signingOut = true
      preparationIdentity = undefined
        if (!intentionallySignedOut || !guard?.isPending()) logoutIntent++
      const startedLogout = logoutIntent
      intentionallySignedOut = true
      generation++
      intent++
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
            if (!result.error && active && intentionallySignedOut && logoutIntent === startedLogout) {
              // Only one successful completion of this logout intent may
              // clear the guard. An abandoned attempt cannot touch a later login.
              logoutIntent++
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
      intent++
      logoutIntent++
      pendingIdentity = undefined
      subscription?.unsubscribe()
    },
  }
}
