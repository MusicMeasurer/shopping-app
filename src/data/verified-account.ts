import { traceSync } from './sync-diagnostics'
import { isAuthSessionMissingError, type SupabaseClient } from '@supabase/supabase-js'
import { accountIdFromSessionCandidate, type SessionCandidate } from './auth-scope'

export const sessionTimeoutMs = 15_000
const invalidSessionCodes = new Set(['session_not_found', 'refresh_token_not_found', 'refresh_token_already_used', 'bad_jwt', 'user_not_found'])
export type SessionError = { message: string; code?: string; status?: number }

export function invalidSession(error: SessionError) {
  return isAuthSessionMissingError(error) || error.status === 401 || invalidSessionCodes.has(error.code ?? '')
}

/** One absolute deadline for the logical identity check, including SDK
 * storage-lock waits, status probes and retries. The guard is checked after
 * each await; expiration never implies revoked identity. */
export class SessionTimeout extends Error {
  constructor() { super('Session check timed out'); this.name = 'TimeoutError' }
}
export class SessionInterrupted extends Error {
  constructor() { super('Проверка сессии прервана. Повторите попытку.'); this.name = 'AbortError' }
}
export type OnSessionTimeout = (finish: () => void) => void
export function withSessionBudget<T>(run: (current: () => boolean, onTimeout: OnSessionTimeout) => Promise<T>,
  isCurrent: () => boolean = () => true): Promise<T> {
  const end = performance.now() + sessionTimeoutMs
  let closed = false
  let timeoutAction: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const current = () => !closed && performance.now() < end && isCurrent()
  function expire() {
    if (!closed) {
      closed = true
      // Only a definitive rejection already observed within this attempt
      // may finish at its deadline; a missing response never revokes access.
      if (isCurrent()) timeoutAction?.()
    }
    return new SessionTimeout()
  }
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expire()), sessionTimeoutMs)
  })
  return Promise.race([timeout, (async () => {
    const value = await run(current, finish => { if (current()) timeoutAction = finish })
    if (performance.now() >= end) throw expire()
    if (!current()) throw new SessionInterrupted()
    return value
  })()]).finally(() => { closed = true; clearTimeout(timer) })
}

export function withSessionDeadline<T>(task: Promise<T>): Promise<T> {
  return withSessionBudget(() => task)
}

type Auth = SupabaseClient['auth']
type Pending<T> = { task: Promise<T>; current: () => boolean }
const reads = new WeakMap<Auth, Pending<Awaited<ReturnType<Auth['getSession']>>>>()
export function readCloudSession(auth: Auth, isCurrent: () => boolean = () => true) {
  const running = reads.get(auth)
  if (running?.current()) return running.task
  let current = isCurrent
  const task = withSessionBudget(stageCurrent => {
    current = stageCurrent
    if (!current()) throw new SessionInterrupted()
    return traceSync('session-read', () => auth.getSession(), {}, result => !result.error && !!result.data.session)
  }, isCurrent).finally(() => { if (reads.get(auth)?.task === task) reads.delete(auth) })
  reads.set(auth, { task, current })
  return task
}

/**
 * A cached getSession() response is not proof of identity. Verify with Auth
 * server before allowing a persisted account to become the active UI scope.
 * This function intentionally fails closed when offline or when IDs differ.
 */
export async function verifiedAccountId(client: Pick<SupabaseClient, 'auth'>, isCurrent: () => boolean = () => true): Promise<string | null> {
  return checkVerifiedAccountId(client, isCurrent).catch(() => null)
}

/** Preserve transient failures for actions that can retry or explain them. */
export async function checkVerifiedAccountId(client: Pick<SupabaseClient, 'auth'>, isCurrent: () => boolean = () => true): Promise<string | null> {
  return withSessionBudget(async current => {
    const { data: sessionData, error: sessionError } = await readCloudSession(client.auth, current)
    if (!current()) throw new SessionInterrupted()
    if (sessionError && !invalidSession(sessionError)) throw sessionError
    if (sessionError || !sessionData.session) return null
    return verifySessionIdentity(client, sessionData.session as SessionCandidate, current)
  }, isCurrent)
}

/** An explicit operation may reuse its own admission while the exact session
 * remains current. A fresh barrier never transfers proof to a different token. */
export function createOperationAdmission(client: Pick<SupabaseClient, 'auth'>, account: string,
  candidate: SessionCandidate, isCurrent: () => boolean) {
  const exact = {user:{id:account},access_token:candidate.access_token,expires_at:candidate.expires_at}
  const token = exact.access_token
  const expiry = exact.expires_at
  let verifiedUntil = 0
  let closed = false
  return async (fresh = false): Promise<boolean> => {
    if (closed) return false
    try {
      return await withSessionBudget(async current => {
        const { data, error } = await readCloudSession(client.auth, current)
        const session = data.session
        if (!current() || error || accountIdFromSessionCandidate(session) !== account ||
          session?.access_token !== token || session?.expires_at !== expiry) { closed = true; return false }
        if (!fresh && performance.now() < verifiedUntil) return true
        const started = performance.now()
        verifiedUntil = 0
        const user = await verifySessionUser(client, exact, current)
        if (!current() || user?.id !== account) { closed = true; return false }
        const latest = await readCloudSession(client.auth, current)
        if (!current() || latest.error || accountIdFromSessionCandidate(latest.data.session) !== account ||
          latest.data.session?.access_token !== token || latest.data.session?.expires_at !== expiry) { closed = true; return false }
        verifiedUntil = started + sessionTimeoutMs
        return true
      }, isCurrent)
    } catch { closed = true; return false }
  }
}

export type VerifiedUser = Readonly<{ id: string; email?: string }>
const identities = new WeakMap<Auth, Map<string, Pending<VerifiedUser | null>>>()

/** Share only in-progress proof for the same client and candidate token. */
export async function verifySessionUser(client: Pick<SupabaseClient, 'auth'>, session: SessionCandidate, isCurrent: () => boolean = () => true): Promise<VerifiedUser | null> {
  const candidate = accountIdFromSessionCandidate(session)
  if (!candidate) return null
  const auth = client.auth
  const token = session.access_token
  let pending = identities.get(auth)
  if (!pending) {
    pending = new Map()
    identities.set(auth, pending)
  }
  let running = pending.get(token)
  if (!running?.current()) {
    const requests = pending
    let current = isCurrent
    const task = withSessionBudget(stageCurrent => {
      current = stageCurrent
      if (!current()) throw new SessionInterrupted()
      return traceSync('identity', () => auth.getUser(token), {}, result => !result.error)
    }, isCurrent).then(({ data, error }) => {
      if (error && !invalidSession(error)) throw error
      return error || !data.user ? null : Object.freeze({ id: data.user.id.toLowerCase(), email: data.user.email })
    }).finally(() => { if (requests.get(token)?.task === task) requests.delete(token) })
    running = {task, current}
    requests.set(token, running)
  }
  const result = await running.task
  if (!isCurrent()) throw new SessionInterrupted()
  return result?.id === candidate ? result : null
}

export async function verifySessionIdentity(client: Pick<SupabaseClient, 'auth'>, session: SessionCandidate, isCurrent: () => boolean = () => true): Promise<string | null> {
  return (await verifySessionUser(client, session, isCurrent))?.id ?? null
}
