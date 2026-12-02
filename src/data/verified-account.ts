import { traceSync } from './sync-diagnostics'
import { isAuthSessionMissingError, type SupabaseClient } from '@supabase/supabase-js'
import { accountIdFromSessionCandidate, type SessionCandidate } from './auth-scope'

const sessionTimeoutMs = 15_000
const invalidSessionCodes = new Set(['session_not_found', 'refresh_token_not_found', 'refresh_token_already_used', 'bad_jwt', 'user_not_found'])
export type SessionError = { message: string; code?: string; status?: number }

export function invalidSession(error: SessionError) {
  return isAuthSessionMissingError(error) || error.status === 401 || invalidSessionCodes.has(error.code ?? '')
}

export function withSessionDeadline<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    task,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Session check timed out')), sessionTimeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

type Auth = SupabaseClient['auth']
const reads = new WeakMap<Auth, ReturnType<Auth['getSession']>>()
export function readCloudSession(auth: Auth) {
  const running = reads.get(auth)
  if (running) return running
  const task = withSessionDeadline(traceSync('session-read', () => auth.getSession(), {},
    result => !result.error && !!result.data.session)).finally(() => reads.delete(auth))
  reads.set(auth, task)
  return task
}

/**
 * A cached getSession() response is not proof of identity. Verify with Auth
 * server before allowing a persisted account to become the active UI scope.
 * This function intentionally fails closed when offline or when IDs differ.
 */
export async function verifiedAccountId(client: Pick<SupabaseClient, 'auth'>): Promise<string | null> {
  return checkVerifiedAccountId(client).catch(() => null)
}

/** Preserve transient failures for actions that can retry or explain them. */
export async function checkVerifiedAccountId(client: Pick<SupabaseClient, 'auth'>): Promise<string | null> {
  const { data: sessionData, error: sessionError } = await readCloudSession(client.auth)
  if (sessionError && !invalidSession(sessionError)) throw sessionError
  if (sessionError || !sessionData.session) return null
  return verifySessionIdentity(client, sessionData.session as SessionCandidate)
}

const identities = new WeakMap<Auth, Map<string, Promise<string | null>>>()

/** Share only in-progress proof for the same client and candidate token. */
export async function verifySessionIdentity(client: Pick<SupabaseClient, 'auth'>, session: SessionCandidate): Promise<string | null> {
  const candidate = accountIdFromSessionCandidate(session)
  if (!candidate) return null
  const auth = client.auth
  const token = session.access_token
  let pending = identities.get(auth)
  if (!pending) {
    pending = new Map()
    identities.set(auth, pending)
  }
  let task = pending.get(token)
  if (!task) {
    const requests = pending
    task = withSessionDeadline(traceSync('identity', () => auth.getUser(token), {}, result => !result.error))
      .then(({ data, error }) => {
        if (error && !invalidSession(error)) throw error
        return error ? null : data.user?.id.toLowerCase() ?? null
      }).finally(() => requests.delete(token))
    requests.set(token, task)
  }
  return await task === candidate ? candidate : null
}
